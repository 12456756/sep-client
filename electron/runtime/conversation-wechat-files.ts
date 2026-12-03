import { createHash, randomBytes } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { basename, extname, resolve } from 'node:path'
import { evaluateToolCall, managedFilePath } from '../../pi-extension/guard'
import { WECHAT_MEDIA_MAX_BYTES, type WechatMediaKind } from '../../src/shared/wechat-connector'
import type { ScheduledOccurrence } from '../../src/shared/scheduled-tasks'
import type { DocumentPreviewStore } from '../data/document-preview-store'
import type { TaskOwnerScope } from '../data/scope-path'
import { readWechatLocalFile } from '../data/wechat-media-store'
import type { ResolvedAttachmentInput } from '../domain/attachment-input'
import { AppError } from '../errors/app-error'
import type { TaskToolPolicy } from './run-types'
import { inspectWechatMedia, type WechatMediaFile, WechatMediaError } from './wechat-ilink-media'

export interface ConversationWechatFiles {
  fullFileAccess?: true
  send(load: (signal: AbortSignal) => Promise<WechatMediaFile>, toolSignal?: AbortSignal): Promise<boolean>
}

export type WechatFileSource = { path: string } | { attachmentId: string } | { scheduledResultId: string }
export type SendWechatFile = (source: WechatFileSource, signal?: AbortSignal) => Promise<{ sent: boolean; name: string }>
export type ScheduledWechatResultStore = Pick<DocumentPreviewStore, 'scheduledDeliveries' | 'readScheduledDelivery'>

// Only inspect the live user message, not injected attachment text or session history.
export function requestsWechatFileSend(prompt: string, fromWechat: boolean): boolean {
  const text = prompt.replace(/```[\s\S]*?(?:```|$)|^\s*>.*$|“[^”]*”|「[^」]*」|『[^』]*』|《[^》]*》/gm, ' ').trim()
  if (/(?:不要|不用|别|无需|不必|(?<!能)不能|(?<!可)不可以|禁止|先不).{0,18}(?:发|传)|\b(?:do not|don't|never)\s+(?:send|forward|upload)\b/iu.test(text)) return false
  if (/(?:怎么|如何|是否支持|是否具备).{0,24}(?:发|传)|\b(?:how (?:do|can|to)|can (?:CSEP|it)|does .* support)\b/iu.test(text)) return false
  const wechat = /微信|\bwechat\b/iu
  const send = /发送|转发|发给|发我|发到|发至|发(?:一条|个|条)?微信|传给|传我|传到|传至|上传|(?:给我|帮我|微信)[^。！？\n]{0,12}(?:发|传)|把[^。！？\n]{1,160}(?:发|传)(?:[。！？\s]|$)|\b(?:send|forward|upload)\b/iu
  const toMe = /(?:发|传)(?:给)?我|给我(?:发|传)|(?:发|传)一下|(?:发|传)(?:到|在)(?:这里|这儿)|\b(?:send|forward|upload)\b[^.!?\n]*\b(?:me|here)\b/iu
  return text.split(/[。！？!?；;\n]/u).some(clause =>
    !/(?:定时(?!任务|运行|执行|记录|成果|工作|计划)|每[天周月日](?![报刊讯]|简报|快报|资讯|要闻)|明天|后天|届时|到时候|稍后再|等.{0,48}(?:完成|跑完|结束)(?:后|再)).{0,100}(?:发|传)|\b(?:tomorrow|later|every day|schedule (?:a|an|the|to) (?:send|forward|upload|delivery))\b/iu.test(clause) &&
    send.test(clause) && (wechat.test(clause) || (fromWechat && toMe.test(clause) && !/(?:钉钉|企微|企业微信|邮箱|邮件|群聊|\bemail\b)/iu.test(clause))))
}

const unavailable = () => new AppError('INVALID_ARGUMENT', { message: '该文件不存在或不在本轮微信发送权限内。请指定可读取的文件或本会话中的附件。' })
const changed = () => new AppError('INVALID_STATE', { message: '该文件在读取时发生变化，未发送。' })

function canonicalPath(path: string): string | undefined {
  try { return realpathSync.native(path) } catch { return undefined }
}

export function bindScheduledWechatResults(store: ScheduledWechatResultStore, scope: TaskOwnerScope) {
  // The model may select only exact deliveries listed in this turn. No task path is accepted or exposed.
  const grants = new Map<string, { run: ScheduledOccurrence; nodeId: string; fileId: string; stamp: string; key: string }>()
  const { file: limit } = WECHAT_MEDIA_MAX_BYTES
  const stamp = ({ file, workspace }: Awaited<ReturnType<typeof store.scheduledDeliveries>>[number]) =>
    JSON.stringify([workspace, file.path, file.format, file.nodeRunId, file.sha256, file.size, file.snapshot])
  return {
    async list(run: ScheduledOccurrence) {
      const files = await store.scheduledDeliveries(scope, run)
      return files.map(delivery => {
        const { nodeId, file } = delivery
        const scheduledResultId = randomBytes(32).toString('hex')
        const key = JSON.stringify([run.id, run.revision, nodeId, file.id])
        grants.set(scheduledResultId, { run, nodeId, fileId: file.id, stamp: stamp(delivery), key })
        return { scheduledResultId, name: basename(file.path.replaceAll('\\', '/')), size: file.snapshot?.size ?? file.size }
      })
    },
    async read(id: string, signal: AbortSignal) {
      signal.throwIfAborted()
      const grant = grants.get(id)
      if (!grant) throw new AppError('NOT_FOUND', { message: '请先查询指定定时任务的运行详情，再选择该次运行已登记的成果。' })
      const files = await store.scheduledDeliveries(scope, grant.run)
      signal.throwIfAborted()
      const delivery = files.find(item => item.nodeId === grant.nodeId && item.file.id === grant.fileId && stamp(item) === grant.stamp)
      if (!delivery) throw new AppError('NOT_FOUND', { message: '这次运行的成果未登记或已变更，请重新查询运行详情。' })
      const { file } = delivery
      const size = file.snapshot?.size ?? file.size
      if (!size || size > limit) throw new AppError('INVALID_ARGUMENT', { message: '成果为空或超过微信附件大小上限。' })
      try {
        const { bytes } = await store.readScheduledDelivery(scope, grant.run.taskId, delivery, signal, limit)
        signal.throwIfAborted()
        return { bytes, name: basename(file.path.replaceAll('\\', '/')), key: `scheduled:${grant.key}` }
      } catch {
        signal.throwIfAborted()
        throw new AppError('NOT_FOUND', { message: '该成果文件已被移动、修改或无法读取，未发送。请在定时任务执行记录中查看。' })
      }
    },
  }
}

export function bindConversationWechatFiles(options: {
  port: ConversationWechatFiles
  policy: TaskToolPolicy
  attachments: readonly ResolvedAttachmentInput[]
  scheduledResults?: ReturnType<typeof bindScheduledWechatResults>
  assertActive(signal?: AbortSignal): void
}): SendWechatFile {
  const { port, policy, attachments, assertActive } = options
  // Protect application state even with full-local access. Attachment snapshots have their own exact, hash-checked grant.
  const pathPolicy = { ...policy, unattended: true, fileAccess: policy.fileAccess === 'local' && port.fullFileAccess ? 'local' as const : 'workspace' as const }
  const attempted = new Set<string>()
  const assertNotSent = (key: string) => {
    if (attempted.has(key)) throw new AppError('INVALID_STATE', { message: '本轮已经尝试发送该文件，请勿重复发送；可在微信查看结果。' })
  }
  return async (source, toolSignal) => {
    assertActive(toolSignal)
    const attachment = 'attachmentId' in source ? attachments.find(item => item.attachmentId === source.attachmentId) : undefined
    const checkPath = () => {
      if ('path' in source) {
        const candidate = process.platform === 'win32' ? source.path.replace(/^\/(?=[a-z]:[\\/])/i, '') : source.path
        const path = managedFilePath(candidate, pathPolicy)
        if (!path) return null
        if (process.platform !== 'win32') return path
        // Windows short names can alias the same protected file. Check both spellings.
        const canonical = canonicalPath(path), workspace = canonicalPath(policy.workspaceDir)
        const appData = policy.applicationDataRoot && canonicalPath(policy.applicationDataRoot)
        const resolveRule = (rule: string) => {
          const absolute = resolve(policy.workspaceDir, rule)
          return canonicalPath(absolute) ?? resolve(workspace ?? policy.workspaceDir, rule)
        }
        return canonical && workspace && (!policy.applicationDataRoot || appData) && managedFilePath(canonical, {
          ...pathPolicy, workspaceDir: workspace, applicationDataRoot: appData || undefined,
          allowedPaths: pathPolicy.allowedPaths.map(resolveRule), deniedPaths: pathPolicy.deniedPaths.map(resolveRule),
        }) === canonical ? path : null
      }
      const path = attachment?.readPath
      try {
        return path && realpathSync(path) === path && evaluateToolCall('read', { path }, {
          ...policy, approvedSkillPaths: [], readableDeliveryPaths: [], readableAttachmentPaths: [path],
        }).allowed ? path : null
      } catch { return null }
    }
    let name = ''
    const sent = await port.send(async transferSignal => {
      const signal = toolSignal ? AbortSignal.any([transferSignal, toolSignal]) : transferSignal
      assertActive(signal)
      if ('scheduledResultId' in source) {
        const delivery = await options.scheduledResults?.read(source.scheduledResultId, signal)
        assertActive(signal)
        if (!delivery) throw unavailable()
        assertNotSent(delivery.key)
        name = delivery.name
        const file = inspectOutboundFile(delivery.bytes, name)
        attempted.add(delivery.key)
        return file
      }
      const path = checkPath()
      if (!path) throw unavailable()
      const canonical = canonicalPath(path)
      if (!canonical) throw unavailable()
      const key = process.platform === 'win32' ? canonical.toLowerCase() : canonical
      assertNotSent(key)
      const before = await lstat(path, { bigint: true }).catch(() => undefined)
      if (!before?.isFile() || before.nlink !== 1n || !before.ino) throw unavailable()
      assertActive(signal)
      if (checkPath() !== path || canonicalPath(path) !== canonical) throw changed()
      const bytes = await readWechatLocalFile(path, WECHAT_MEDIA_MAX_BYTES.file, signal)
      assertActive(signal)
      const after = await lstat(path, { bigint: true }).catch(() => undefined)
      assertActive(signal)
      if (canonicalPath(path) !== canonical || !after?.isFile() || after.nlink !== 1n || before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
          before.birthtimeNs !== after.birthtimeNs || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs || checkPath() !== path) throw changed()
      if (attachment && createHash('sha256').update(bytes).digest('hex') !== attachment.sha256) throw changed()
      name = attachment?.displayName ?? basename(path)
      const file = inspectOutboundFile(bytes, name)
      attempted.add(key)
      return file
    }, toolSignal)
    return { sent, name }
  }
}

function inspectOutboundFile(bytes: Buffer, name: string): WechatMediaFile {
  const ext = extname(name).toLowerCase()
  const inline: WechatMediaKind | undefined = ['.jpg', '.jpeg', '.png', '.gif', '.webp'].includes(ext) ? 'image' : ext === '.mp4' ? 'video' : undefined
  if (inline) {
    try { return inspectWechatMedia(inline, bytes, name) }
    catch (error) { if (!(error instanceof WechatMediaError)) throw error }
  }
  return inspectWechatMedia('file', bytes, name)
}
