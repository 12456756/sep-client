import type { ScheduledAssessmentItem, ScheduledOccurrence } from './scheduled-tasks'
import { scheduledAssessmentItemsSchema, scheduledContentEvidenceSchema } from './scheduled-tasks'
import type { ArrangementExecutionSnapshot, ArrangementFinalFileSnapshot, TaskExecutionEvent } from './types'
import { terminalScheduledRuns } from './scheduled-task-state'
import { localDateTime } from './zoned-time'
import { previewScheduledWechatIntent, scheduledWechatTarget } from './scheduled-wechat-delivery'
import { WECHAT_SEND_TOOL } from './wechat-connector'

type EvidenceSnapshot = Pick<ArrangementExecutionSnapshot, 'nodes'>
export interface ScheduledAttachmentEvidence {
  tool: string
  action: string
  target: string
  nodeRunId: string
  path: string
  size: number
  sha256?: string
}

export const scheduledVerifiedWithWarnings = 'SCHEDULED_OUTCOMES_VERIFIED_WITH_WARNINGS'
export const scheduledFilePublicationTool = 'scheduled_file_publish'

interface AssessmentRow {
  title: string
  label: '已核验' | '文件已验收' | '平台已确认发送' | '待核验' | '未达成'
  detail: string
  confirmed?: true
  operationKey?: string
}

function assessedReport(run: ScheduledOccurrence, item: Extract<ScheduledAssessmentItem, { kind: 'external' }>, execution?: EvidenceSnapshot | null) {
  const files = (run.plan.assessmentItems ?? []).filter(item => item.kind === 'file')
  const attachment = item.attachment
  const matches = attachment ? files.filter(file => (file.nodeId ?? 'employee-work') === (attachment.nodeId ?? 'employee-work') &&
    file.deliverableId === attachment.deliverableId) : files
  const plannedCount = run.plan.kind === 'arrangement'
    ? run.plan.nodes.reduce((total, node) => total + (node.deliverables?.length ?? 0), 0) : (run.plan.deliverables?.length ?? 0)
  // Without an explicit mapping, never guess among multiple planned or assessed files.
  if (matches.length !== 1 || (!attachment && plannedCount > 1)) return
  const [file] = matches
  return execution?.nodes.find(node => node.nodeId === (file.nodeId ?? 'employee-work'))?.finalFiles.find(result => result.id === file.deliverableId)
}

function acceptedFiles(execution?: EvidenceSnapshot | null): ArrangementFinalFileSnapshot[] {
  return execution?.nodes.flatMap(node => node.finalFiles) ?? []
}

function plannedDeliveryNodes(plan: ScheduledOccurrence['plan']) {
  return plan.kind === 'arrangement' ? plan.nodes : [{ id: 'employee-work', deliverables: plan.deliverables }]
}

function matchesAttachment(receipt: ScheduledAttachmentEvidence, file: ArrangementFinalFileSnapshot): boolean {
  return receipt.nodeRunId === file.nodeRunId && receipt.path === file.path.replaceAll('\\', '/').replace(/^\.\//, '') &&
    receipt.size === file.size && (!receipt.sha256 || receipt.sha256 === file.sha256)
}

function requiredFileReference(source: string): { path: string; digest?: string; recordCount?: number } | undefined {
  // Only an entire explicit file requirement can be proved by the file record alone.
  const match = /^(?:生成|创建)文件[ \t]*“([^”]+)”(?:[，,][ \t]*文件的?[ \t]*SHA-256[ \t]*必须为[ \t]*([a-f0-9]{64}))?$/iu.exec(source)
  if (match) return { path: match[1].replaceAll('\\', '/'), digest: match[2]?.toLowerCase() }
  const count = /^(?:生成|创建)文件[ \t]*“([^”]+\.json)”[，,][ \t]*(?:JSON[ \t]*)?记录数必须为[ \t]*(0|[1-9]\d{0,8})[ \t]*(?:条)?$/iu.exec(source)
  if (count) return { path: count[1].replaceAll('\\', '/'), recordCount: Number(count[2]) }
}

function exactFileRequirement(run: ScheduledOccurrence, item: Extract<ScheduledAssessmentItem, { kind: 'file' }>,
  execution?: EvidenceSnapshot | null) {
  const nodeId = item.nodeId ?? 'employee-work'
  const node = execution?.nodes.find(node => node.nodeId === nodeId)
  const file = node?.finalFiles.find(file => file.id === item.deliverableId)
  const reference = requiredFileReference(item.source)
  const planned = plannedDeliveryNodes(run.plan).find(node => node.id === nodeId)?.deliverables
  if (!file || !reference || node?.status !== 'completed' || !run.input.goal.includes(item.source) ||
      file.path.replaceAll('\\', '/') !== reference.path ||
      !planned?.some(entry => entry.id === item.deliverableId && entry.path.replaceAll('\\', '/') === reference.path) ||
      (file.snapshot && (file.snapshot.source !== 'confirmed' || file.snapshot.sha256 !== file.sha256 || file.snapshot.size !== file.size))) return
  if (item.contentCheck && (item.contentCheck !== item.source || (reference.digest === undefined && reference.recordCount === undefined))) return
  return { file, reference, nodeId }
}

export function scheduledContentChecks(run: ScheduledOccurrence, execution: EvidenceSnapshot) {
  const items = scheduledAssessmentItemsSchema.parse(run.plan.assessmentItems)
  if (!items || !coversGoal(run, items.map(item => item.source))) return []
  return items.flatMap(item => {
    if (item.kind !== 'file') return []
    const requirement = exactFileRequirement(run, item, execution)
    if (!requirement || requirement.reference.recordCount === undefined || requirement.file.format.toLowerCase() !== 'json') return []
    return [{ nodeId: requirement.nodeId, file: requirement.file }]
  })
}

export function scheduledDeliveryRunIds(run: ScheduledOccurrence, execution?: EvidenceSnapshot | null): string[] {
  if (!terminalScheduledRuns.has(run.status)) return []
  const items = scheduledAssessmentItemsSchema.parse(run.plan.assessmentItems)
  // Old operation records may omit the action. This only selects which timelines to read.
  if (!run.operations?.some(operation => operation.tool === 'dingtalk_execute' && operation.status === 'succeeded' &&
      (operation.dingTalkAction === 'chat +messages-send' || (!items && !operation.dingTalkAction)))) return []
  if (!items?.some(item => item.kind === 'external')) return [...new Set(acceptedFiles(execution).map(file => file.nodeRunId))]
  return [...new Set(items.flatMap(item => {
    if (item.kind !== 'external' || !item.includesFile) return []
    const nodeRunId = assessedReport(run, item, execution)?.nodeRunId
    return nodeRunId ? [nodeRunId] : []
  }))]
}

export function assessScheduledRun(run: ScheduledOccurrence, execution?: EvidenceSnapshot | null,
  evidence: readonly ScheduledAttachmentEvidence[] = [], loading = false): AssessmentRow[] {
  if (!terminalScheduledRuns.has(run.status)) return []
  const items = scheduledAssessmentItemsSchema.parse(run.plan.assessmentItems) ?? []
  const rows = assessOutcomes(run, execution, evidence, loading).flatMap(({ title, label, detail }, index) => {
    const item = items[index]
    // Display the saved WeChat requirement and its receipts instead of speculative planner fields.
    // This does not participate in authorizing an operation or changing the run status.
    if (run.wechatIntent && item?.kind === 'external' && (!item.tool || item.tool === WECHAT_SEND_TOOL) && run.input.goal.includes(item.source)) {
      const requested = previewScheduledWechatIntent(item.source)
      if ((requested.intent?.file && run.wechatIntent.file) || (requested.intent?.text && run.wechatIntent.text) || requested.ambiguous) return []
    }
    return [{ title, label, detail }]
  })
  rows.push(...observedFileRows(run, items, execution))
  if (!items.some(item => item.kind === 'external')) rows.push(...observedDingTalkRows(run, execution, evidence, loading))
  rows.push(...observedOperationRows(run, items, execution))
  if (run.wechatIntent) {
    const wechatOperations = run.operations?.filter(operation => operation.tool === WECHAT_SEND_TOOL) ?? []
    const uncertain = wechatOperations.some(operation => ['submitting', 'unknown'].includes(operation.status))
    const hasReceipt = wechatOperations.some(operation => operation.status === 'succeeded' && operation.delivery?.target === scheduledWechatTarget)
    if (uncertain || run.error?.code === 'SCHEDULED_WECHAT_NOT_DELIVERED' || !hasReceipt) {
      const pending = uncertain || wechatOperations.some(operation => operation.status === 'succeeded' && !operation.delivery)
      rows.push({ title: '微信投递结果', label: pending ? '待核验' : '未达成', detail: uncertain ? '发送结果不明，未自动重发。'
        : run.error?.code === 'SCHEDULED_WECHAT_NOT_DELIVERED' ? run.error.message : '本次没有可核验的微信发送回执。' })
    }
  }
  if (!items.length && rows.length) rows.push({ title: '任务内容要求', label: '待核验', detail: '本次没有逐项核验记录。以上仅列出系统能确认的成果和交付状态。' })
  return rows
}

function missingFileRow(title: string, status?: EvidenceSnapshot['nodes'][number]['status']): AssessmentRow {
  return status === 'failed' || status === 'blocked'
    ? { title, label: '未达成', detail: '此工作步骤未交付通过验收的文件。' }
    : { title, label: '待核验', detail: '本次未取得可确认文件生成的验收记录。' }
}

/** Present recorded outcomes even when the optional split was omitted or incomplete. */
function observedFileRows(run: ScheduledOccurrence, items: readonly ScheduledAssessmentItem[], execution?: EvidenceSnapshot | null): AssessmentRow[] {
  const assessed = (nodeId: string, fileId: string) => items.some(item => item.kind === 'file' &&
    (item.nodeId ?? 'employee-work') === nodeId && item.deliverableId === fileId)
  const rows: AssessmentRow[] = []
  for (const node of execution?.nodes ?? []) {
    for (const file of node.finalFiles) {
      if (!assessed(node.nodeId, file.id)) rows.push({ title: file.path, label: '文件已验收', detail: '本次生成的文件已通过交付验收。' })
    }
  }
  for (const plan of plannedDeliveryNodes(run.plan)) {
    const node = execution?.nodes.find(node => node.nodeId === plan.id)
    for (const file of plan.deliverables ?? []) {
      if (!assessed(plan.id, file.id) && !node?.finalFiles.some(result => result.id === file.id)) rows.push(missingFileRow(file.name, node?.status))
    }
  }
  return rows
}

function observedDingTalkRows(run: ScheduledOccurrence, execution: EvidenceSnapshot | null | undefined,
  evidence: readonly ScheduledAttachmentEvidence[], loading: boolean): AssessmentRow[] {
  const files = acceptedFiles(execution)
  const rows: AssessmentRow[] = []
  if (scheduledDeliveryRunIds(run, execution).length) {
    const deliveries = new Map<string, ScheduledAttachmentEvidence>()
    for (const receipt of evidence) {
      if (!files.some(file => matchesAttachment(receipt, file))) continue
      const key = JSON.stringify([receipt.tool, receipt.action, receipt.nodeRunId, receipt.path, receipt.target])
      if (!deliveries.get(key)?.sha256) deliveries.set(key, receipt)
    }
    for (const receipt of deliveries.values()) rows.push({ title: '文件发送', label: '平台已确认发送',
      detail: `${receipt.path} 已发送给${receipt.target}，不代表已读。${receipt.sha256 ? '' : '旧回执仅能核对文件路径和大小，未记录发送时的文件哈希。'}` })
    if (!deliveries.size) rows.push({ title: '文件发送', label: '待核验', detail: loading ? '正在读取本次发送回执。' : '未取得能匹配本次验收文件的发送回执。' })
  }
  return rows
}

function observedOperationRows(run: ScheduledOccurrence, items: readonly ScheduledAssessmentItem[], execution?: EvidenceSnapshot | null): AssessmentRow[] {
  const files = acceptedFiles(execution)
  return (run.operations ?? []).flatMap((operation): AssessmentRow[] => {
    if (operation.tool === scheduledFilePublicationTool) {
      const title = operation.target ? `${operation.target} · 产出目录` : '保存到产出目录'
      if (operation.status === 'succeeded') return [{ title, label: '已核验', detail: '本次成果已保存到指定产出目录。' }]
      if (operation.status === 'unknown' || operation.status === 'submitting') return [{ title, label: '待核验', detail: '保存结果尚未确认。' }]
      return [{ title, label: '未达成', detail: '未保存到指定产出目录。文件生成状态单独记录。' }]
    }
    const receipt = operation.delivery
    const wechat = operation.tool === WECHAT_SEND_TOOL && receipt?.target === scheduledWechatTarget
    if (operation.status !== 'succeeded' || !receipt || (!wechat && items.some(item => item.kind === 'external' &&
      item.tool === operation.tool && item.action === receipt.action && item.target === receipt.target))) return []
    const title = `外部交付 · ${wechat ? '绑定微信' : receipt.target}`
    // Historical WeChat receipts labeled API acceptance as confirmed; they never proved delivery.
    if (wechat) {
      const file = receipt.attachmentSha256 && files.find(file => file.sha256 === receipt.attachmentSha256)
      return [{ title, label: '待核验', detail: `微信接口已受理${file ? ` ${file.path} 的发送请求` : '发送请求'}，尚未确认微信会话收到。` }]
    }
    if (receipt.confirmation === 'submitted') return [{ title, label: '待核验', detail: '平台已受理，尚未确认最终交付。' }]
    if (receipt.attachmentSha256) {
      const matches = files.filter(file => file.sha256 === receipt.attachmentSha256 &&
        (!file.snapshot || file.snapshot.source === 'confirmed' && file.snapshot.sha256 === file.sha256 && file.snapshot.size === file.size))
      return matches.length === 1 ? [{ title, label: '已核验', detail: `平台已确认交付，附件与本次生成的 ${matches[0].path} 一致。` }]
        : [{ title, label: '待核验', detail: '平台已确认操作完成，但未能确认交付的是哪份成果。' }]
    }
    return [{ title, label: '已核验', detail: '平台已确认本次操作完成。' }]
  })
}

function assessOutcomes(run: ScheduledOccurrence, execution?: EvidenceSnapshot | null,
  evidence: readonly ScheduledAttachmentEvidence[] = [], loading = false): AssessmentRow[] {
  const items = scheduledAssessmentItemsSchema.parse(run.plan.assessmentItems)
  if (!items) return []
  const content = scheduledContentEvidenceSchema.parse(run.contentEvidence) ?? []
  return items.map(item => {
    const row = (label: AssessmentRow['label'], detail: string): AssessmentRow => ({ title: item.title, label, detail })
    if (item.kind === 'file') {
      const node = execution?.nodes.find(node => node.nodeId === (item.nodeId ?? 'employee-work'))
      const file = node?.finalFiles.find(file => file.id === item.deliverableId)
      const requirement = exactFileRequirement(run, item, execution)
      if (requirement) {
        const { file, reference, nodeId } = requirement
        if (reference.recordCount !== undefined) {
          const matches = content.filter(proof => proof.nodeId === nodeId && proof.deliverableId === file.id &&
            proof.nodeRunId === file.nodeRunId && proof.sha256 === file.sha256)
          if (file.format.toLowerCase() === 'json' && matches.length === 1) return matches[0].count === reference.recordCount
            ? { ...row('已核验', `${file.path} 的验收版本有 ${matches[0].count} 条记录，符合任务要求。`), confirmed: true }
            : row('文件已验收', `${file.path} 有 ${matches[0].count} 条记录，任务要求 ${reference.recordCount} 条。`)
        } else if (!reference.digest || file.sha256 === reference.digest) {
          return { ...row('已核验', reference.digest ? `${file.path} 的验收版本与任务指定的 SHA-256 一致。`
            : `已核对任务指定的文件 ${file.path}；此项仅要求生成文件。`), confirmed: true }
        }
      }
      if (file && requiredFileReference(item.source)?.digest) return row('文件已验收', `${file.path}；未能确认验收版本满足任务指定的文件指纹要求。`)
      if (file) return row('文件已验收', `${file.path}；内容要求未独立复核。`)
      return missingFileRow(item.title, node?.status)
    }
    if (item.attachment && !item.includesFile) return row('待核验', '附件要求与验收项不一致')
    // Command tools can perform several different operations. Match the command when known.
    const matches = item.tool ? (run.operations ?? []).filter(operation => operation.tool === item.tool &&
      (item.action ? (operation.delivery?.action ?? operation.dingTalkAction) === item.action : !operation.dingTalkAction && !operation.delivery)) : []
    const exact = item.target ? matches.filter(operation => (operation.delivery?.target ?? operation.target) === item.target) : []
    if (exact.some(operation => operation.status === 'unknown' || operation.status === 'submitting')) {
      return row('待核验', '提交结果尚未确认')
    }
    const report = item.includesFile ? assessedReport(run, item, execution) : undefined
    const receipts = exact.filter(operation => operation.status === 'succeeded' && operation.delivery)
    if (receipts.some(operation => operation.tool === WECHAT_SEND_TOOL)) return row('待核验', '微信接口已受理，尚未确认送达。')
    const confirmed = receipts.find(({ delivery }) => delivery?.confirmation === 'confirmed' &&
      (item.includesFile ? !!report && delivery.attachmentSha256 === report.sha256 : !delivery.attachmentSha256))
    if (confirmed) return { ...row('已核验', item.includesFile ? '回执与本次验收文件一致' : '本次有匹配操作的完成回执'),
      confirmed: true, operationKey: confirmed.key }
    if (item.includesFile && report && /发送|发给/.test(item.source)) {
      const matched = evidence.filter(receipt => (!item.tool || receipt.tool === item.tool) && (!item.action || receipt.action === item.action) &&
        (item.tool || item.source.includes('钉钉')) &&
        (item.target ? receipt.target === item.target : item.source.includes(`向${receipt.target}发送`) ||
          item.source.split(/[,，。；、\s]/u).some(phrase => phrase.endsWith(`发送给${receipt.target}`) || phrase.endsWith(`发给${receipt.target}`))) &&
        matchesAttachment(receipt, report))
      if (new Set(matched.map(receipt => receipt.target)).size === 1) {
        return row('平台已确认发送', `${report.path} 已发送给${matched[0].target}，不代表已读。尚未核验上传的文件版本。`)
      }
      if (loading) return row('待核验', '正在读取本次发送回执。')
    }
    const success = exact.find(operation => operation.status === 'succeeded' && operation.receipt?.trim() && operation.receipt !== 'browser-action-completed')
    if (success && !item.includesFile) return row('已核验', '本次有匹配操作的成功回执')
    if (receipts.some(operation => operation.delivery?.confirmation === 'submitted')) return row('待核验', '平台已受理，尚未确认最终交付')
    if (success || exact.some(operation => operation.status === 'succeeded')) {
      return row('待核验', item.includesFile ? '有成功操作记录，尚未核验交付的是本次文件' : '有成功操作记录，尚未取得可核验的回执')
    }
    if (exact.some(operation => operation.status === 'failed' || operation.status === 'not-executed')) {
      return row('待核验', '有失败或未执行记录，尚未核实目标最终结果')
    }
    if (matches.some(operation => operation.status === 'succeeded')) return row('待核验', '有同类成功操作，尚未核实目标或文件')
    return row('待核验', '未取得能匹配该验收项的操作证据')
  })
}

/** Only use complete, conclusive assessments to correct an otherwise settled operation failure. */
export function scheduledOutcomeHasBlocker(event: Pick<TaskExecutionEvent, 'type' | 'data'>): boolean {
  return event.type === 'SIDE_EFFECT_UNKNOWN' || event.type === 'unknown_tool_blocked' || event.type === 'scheduled_operation_failed' ||
    (event.type === 'tool_call_blocked' && (!event.data || typeof event.data !== 'object' || !('reason' in event.data) ||
      event.data.reason !== 'browser-redirect-unverified'))
}

export function scheduledOutcomesVerified(run: ScheduledOccurrence, execution: EvidenceSnapshot): boolean {
  if (run.stopReason || run.error?.outcomeUncertain || run.input.localWorkspaceIdentity || run.actionResults?.length) return false
  const operations = run.operations ?? []
  const unsuccessful = operations.filter(operation => operation.status !== 'succeeded')
  if (!unsuccessful.length || unsuccessful.some(operation => operation.status !== 'not-executed' ||
      !(operation.impact === 'auxiliary' || operation.reason === 'read-diagnostic-rejected' ||
        (operation.tool === 'mcp__playwright__browser_navigate' && operation.reason === 'browser-redirect-unverified')))) return false
  const items = scheduledAssessmentItemsSchema.parse(run.plan.assessmentItems)
  if (!items || !coversGoal(run, items.map(item => item.source))) return false
  const planned = plannedDeliveryNodes(run.plan)
  if (planned.some(node => node.deliverables?.some(file => !items.some(item => item.kind === 'file' &&
      (item.nodeId ?? 'employee-work') === node.id && item.deliverableId === file.id)))) return false
  const rows = assessOutcomes(run, execution)
  const operationKeys = rows.flatMap(row => row.operationKey ? [row.operationKey] : [])
  return rows.every(row => row.confirmed === true) && new Set(operationKeys).size === operationKeys.length
}

function coversGoal(run: ScheduledOccurrence, sources: readonly string[]): boolean {
  return coversOutcomeText(run.input.goal, sources) || coversOutcomeText(withoutRedundantSchedulePrefix(run), sources)
}

function coversOutcomeText(goal: string, sources: readonly string[]): boolean {
  const remaining = [...sources].sort((a, b) => b.length - a.length)
  let rest = goal
  for (let first = true; remaining.length; first = false) {
    let index = remaining.findIndex(source => rest.startsWith(source))
    if (index < 0) {
      rest = rest.replace(/^[\s\p{P}]*/u, '')
      index = remaining.findIndex(source => rest.startsWith(source))
    }
    if (index < 0 && !first) {
      // Only allow a connector between two covered clauses, never at the start or end.
      rest = rest.replace(/^(?:然后|并且|以及|并|和|再|(?:and then|and|then)\s+)\s*/u, '')
      index = remaining.findIndex(source => rest.startsWith(source))
    }
    if (index < 0) return false
    const [source] = remaining.splice(index, 1)
    rest = rest.slice(source.length)
  }
  return /^[\s\p{P}]*$/u.test(rest)
}

function withoutRedundantSchedulePrefix(run: ScheduledOccurrence): string {
  const { goal, recurrence, scheduledAt, timezone } = run.input
  // Only standalone, exact schedule metadata may be dropped, never a business date or range.
  const daily = /^每天[ \t]*(\d{1,2})[:：]([0-5]\d)[ \t]*[，,：:]\s*/u.exec(goal)
  if (!daily || recurrence?.frequency !== 'daily' || recurrence.interval !== 1 || Number(daily[1]) > 23) return goal
  const clock = `${daily[1].padStart(2, '0')}:${daily[2]}`
  if (![scheduledAt, run.scheduledAt].every(at => at % 60000 === 0 && localDateTime(at, timezone).endsWith(`T${clock}`))) return goal
  return goal.slice(daily[0].length)
}
