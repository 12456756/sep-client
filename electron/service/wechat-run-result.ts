import type { TaskRunStorePort } from '../data/task-run-store'
import type { ConversationContextStorePort } from '../domain/conversation-context'
import { redactText } from '../common/redact'
import type { WechatRunKey, WechatRunResult } from './wechat-inbox-service'

/** Read the same persisted assistant message used by the desktop, never a stream or a last-turn guess. */
export async function readWechatRunResult(runs: Pick<TaskRunStorePort, 'get'>,
  context: Pick<ConversationContextStorePort, 'listMessages'>, key: WechatRunKey, signal: AbortSignal): Promise<WechatRunResult> {
  signal.throwIfAborted()
  const run = await runs.get(key.owner, key.taskId, key.runId)
  signal.throwIfAborted()
  if (!run || run.outcome === 'running') return { state: 'pending' }
  if (run.outcome !== 'completed' || run.executionKind !== 'conversation' || run.id !== key.runId || run.taskId !== key.taskId ||
      run.owner.memberId !== key.owner.memberId || run.owner.enterpriseId !== key.owner.enterpriseId) return { state: 'failed' }
  const messages = await context.listMessages()
  signal.throwIfAborted()
  const matches = messages.filter(message => message.role === 'assistant' && message.runId === run.id && message.turnId === run.id &&
    message.id === `${run.id}-assistant` && message.taskId === run.taskId && message.subscriptionId === run.subscriptionId &&
    message.modelId === run.modelId && !message.attachmentRefs?.length)
  if (matches.length !== 1) return { state: 'failed' }
  const text = redactText(matches[0].content, Infinity)
  const end = text.charCodeAt(3939)
  return { state: 'completed', text: text.length <= 4000 ? text : `${text.slice(0, end >= 0xd800 && end <= 0xdbff ? 3939 : 3940)}\n…（完整回复请在 CSEP 会话查看。）` }
}
