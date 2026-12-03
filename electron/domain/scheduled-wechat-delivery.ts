import { createHash } from 'node:crypto'
import type { ScheduledWorkPlan } from '../../src/shared/scheduled-tasks'
import type { ScheduledWechatIntent } from '../../src/shared/scheduled-wechat-delivery'

export type ScheduledWechatItem = { kind: 'text'; body: string } | { kind: 'file'; nodeId: string; fileId: string }
type FileSelector = NonNullable<ScheduledWechatIntent['file']>

export function scheduledWechatItemKey(item: ScheduledWechatItem): string {
  return createHash('sha256').update(JSON.stringify(item.kind === 'text' ? ['text'] : ['file', item.nodeId, item.fileId])).digest('hex')
}

function matchingFiles(plan: ScheduledWorkPlan, selector: FileSelector): Array<Extract<ScheduledWechatItem, { kind: 'file' }>> {
  const nodes = plan.kind === 'arrangement' ? plan.nodes : [{ id: 'employee-work', deliverables: plan.deliverables }]
  return nodes.flatMap(node => (node.deliverables ?? []).filter(file => {
    const name = file.path.replaceAll('\\', '/').split('/').at(-1)!
    return (!selector.name || name.normalize('NFC').toLowerCase() === selector.name.normalize('NFC').toLowerCase()) &&
      (!selector.extensions?.length || selector.extensions.includes(file.format.toLowerCase()))
  }).map(file => ({ kind: 'file' as const, nodeId: node.id, fileId: file.id })))
}

export function scheduledWechatFileTargets(plan: ScheduledWorkPlan, selector: FileSelector): Array<Extract<ScheduledWechatItem, { kind: 'file' }>> {
  const matches = matchingFiles(plan, selector)
  return selector.single && matches.length !== 1 ? [] : matches
}

export function scheduledWechatFileMismatch(plan: ScheduledWorkPlan, selector: FileSelector): string | undefined {
  const matches = matchingFiles(plan, selector)
  if (!matches.length) return '工作计划中没有匹配微信发送要求的文件。请核对文件名或格式后重新生成计划。'
  if (selector.single && matches.length > 1) return '微信只获准发送一份文件，但工作计划中有多个匹配项。请明确要发送的文件名，或重新生成计划。'
}
