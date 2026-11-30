import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { z } from 'zod'
import { WECHAT_MEDIA_MAX_BYTES, wechatMediaId, wechatMediaInfo, type WechatMediaInfo } from '../../src/shared/wechat-connector'
import { AppError } from '../errors/app-error'
import { writeJsonAtomic } from './atomic-file'
import { ScopePath, type TaskOwnerScope } from './scope-path'

const recordSchema = wechatMediaInfo.extend({ sha256: z.string().regex(/^[a-f0-9]{64}$/) })
type Record = z.infer<typeof recordSchema>
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const quota = 256 * 1024 * 1024

export class WechatMediaStore {
  private readonly paths: ScopePath
  private readonly configuredRoot: string
  constructor(root: string) { this.configuredRoot = resolve(root); this.paths = new ScopePath(this.configuredRoot) }

  async put(owner: TaskOwnerScope, taskId: string, info: WechatMediaInfo, bytes: Buffer, signal: AbortSignal): Promise<void> {
    const metadata = recordSchema.parse({ ...info, sha256: hash(bytes) })
    if (metadata.byteLength !== bytes.length || bytes.length > WECHAT_MEDIA_MAX_BYTES[info.kind]) throw new AppError('INVALID_ARGUMENT')
    const existing = await this.list(owner, taskId)
    if (existing.some(item => item.id === info.id)) return
    if (existing.length >= 200 || existing.reduce((sum, item) => sum + item.byteLength, bytes.length) > quota) {
      throw new AppError('INVALID_STATE', { message: '微信附件收件箱已满。' })
    }
    signal.throwIfAborted()
    const root = await this.directory(owner, taskId, true)
    const blob = join(root, `${info.id}.bin`)
    const temp = `${blob}.${randomUUID()}.tmp`
    // Publish metadata last so an interrupted write can be retried with the same ID.
    try {
      const handle = await open(temp, 'wx', 0o600)
      try { await handle.writeFile(bytes, { signal }); await handle.sync() } finally { await handle.close() }
      signal.throwIfAborted()
      await rename(temp, blob)
      signal.throwIfAborted()
      await writeJsonAtomic(join(root, `${info.id}.json`), metadata, { backup: false, durable: true })
    } catch (error) { await unlink(temp).catch(() => undefined); throw error }
  }

  async list(owner: TaskOwnerScope, taskId: string): Promise<WechatMediaInfo[]> {
    let root: string
    try { root = await this.directory(owner, taskId, false) }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error }
    const files = await readdir(root, { withFileTypes: true })
    const items: WechatMediaInfo[] = []
    for (const entry of files) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      const id = wechatMediaId.safeParse(entry.name.slice(0, -5))
      if (id.success) {
        const record = await this.metadata(root, id.data)
        if (record) items.push(wechatMediaInfo.parse({ id: record.id, kind: record.kind, name: record.name, mimeType: record.mimeType,
          byteLength: record.byteLength, receivedAt: record.receivedAt }))
      }
    }
    return items.sort((a, b) => b.receivedAt - a.receivedAt)
  }

  async read(owner: TaskOwnerScope, taskId: string, id: string, signal: AbortSignal): Promise<{ info: WechatMediaInfo; bytes: Buffer } | undefined> {
    let root: string
    try { root = await this.directory(owner, taskId, false) }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
    const record = await this.metadata(root, wechatMediaId.parse(id))
    if (!record) return undefined
    const { sha256, ...info } = record
    const bytes = await readWechatLocalFile(join(root, `${id}.bin`), info.byteLength, signal)
    if (bytes.length !== info.byteLength || hash(bytes) !== sha256) throw new AppError('INVALID_STATE')
    return { info, bytes }
  }

  private async metadata(root: string, id: string): Promise<Record | undefined> {
    try {
      const file = join(root, `${id}.json`)
      const stat = await lstat(file)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 8192) throw new AppError('INVALID_STATE')
      const record = recordSchema.parse(JSON.parse(await readFile(file, 'utf8')))
      if (record.id !== id || record.byteLength > WECHAT_MEDIA_MAX_BYTES[record.kind]) throw new AppError('INVALID_STATE')
      return record
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
  }

  private async directory(owner: TaskOwnerScope, taskId: string, create: boolean): Promise<string> {
    const task = relative(this.configuredRoot, this.paths.taskDir(owner, taskId))
    const root = join(await realpath(this.configuredRoot), task, 'wechat-media')
    if (create) await mkdir(root, { recursive: true, mode: 0o700 })
    const canonical = await realpath(root)
    if (relative(root, canonical) !== '') throw new AppError('INVALID_STATE')
    return root
  }
}

export async function readWechatLocalFile(file: string, limit: number, signal: AbortSignal): Promise<Buffer> {
  signal.throwIfAborted()
  const before = await lstat(file)
  if (!isAbsolute(file) || !before.isFile() || before.isSymbolicLink()) throw new AppError('INVALID_ARGUMENT', { message: '请选择普通文件。' })
  if (before.size <= 0 || before.size > limit) throw new AppError('INVALID_ARGUMENT', { message: '文件为空或超过微信连接器的大小上限。' })
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  const same = (stat: typeof before) => stat.isFile() && stat.dev === before.dev && stat.ino === before.ino && stat.size === before.size &&
    stat.mtimeMs === before.mtimeMs && stat.ctimeMs === before.ctimeMs
  try {
    if (!same(await handle.stat())) throw new AppError('INVALID_STATE')
    const bytes = Buffer.alloc(before.size)
    for (let offset = 0; offset < bytes.length;) {
      signal.throwIfAborted()
      const { bytesRead } = await handle.read(bytes, offset, Math.min(1024 * 1024, bytes.length - offset), offset)
      if (!bytesRead) throw new AppError('INVALID_STATE')
      offset += bytesRead
    }
    if (!same(await handle.stat())) throw new AppError('INVALID_STATE')
    signal.throwIfAborted()
    return bytes
  } finally { await handle.close() }
}

export async function saveWechatLocalFile(destination: string, bytes: Buffer, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  if (!isAbsolute(destination)) throw new AppError('INVALID_ARGUMENT')
  try { await writeFile(destination, bytes, { flag: 'wx', mode: 0o600 }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new AppError('INVALID_ARGUMENT', { message: '目标文件已存在，请选择其他名称。' })
    throw error
  }
}
