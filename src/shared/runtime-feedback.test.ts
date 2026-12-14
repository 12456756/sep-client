import { it } from 'node:test'
import * as assert from 'node:assert/strict'
import { FeedbackController } from './feedback-controller'
import { createRuntimeFailureListener, RUNTIME_FAILURE_EVENT } from './runtime-feedback'
import type { TaskExecutionEvent } from './types'

const owner = { memberId: 'member', enterpriseId: 'enterprise' }
function event(runId = 'run'): TaskExecutionEvent {
  return { taskId: 'task', runId, subscriptionId: 'employee', type: RUNTIME_FAILURE_EVENT, sequence: 0,
    occurredAt: Date.now(), data: { owner, code: 'MODEL_TIMEOUT' } }
}

it('only displays final failures and remembers a dismissed run across route changes', () => {
  const feedback = new FeedbackController()
  const listener = createRuntimeFailureListener(feedback, owner)
  for (const type of ['session_error', 'auto_retry_start', 'auto_retry_end', 'arrangement_node_failed', 'arrangement_state_changed']) {
    listener.receive({ ...event(), type })
    assert.equal(feedback.getSnapshot(), null)
  }
  listener.receive(event())
  assert.equal(feedback.getSnapshot()?.message, '模型请求超时，请稍后重试')
  feedback.dismiss(feedback.getSnapshot()!.id)
  listener.receive(event())
  assert.equal(feedback.getSnapshot(), null)
  listener.receive(event('new-run'))
  assert.equal(feedback.getSnapshot()?.tone, 'error')
})

it('displays the safe response interruption reason from a final failure notice', () => {
  const feedback = new FeedbackController()
  const listener = createRuntimeFailureListener(feedback, owner)
  listener.receive({ ...event(), data: { owner, code: 'MODEL_RESPONSE_INTERRUPTED' } })
  assert.equal(feedback.getSnapshot()?.message, '模型响应中断，请稍后重试')
  assert.equal(feedback.getSnapshot()?.tone, 'error')
})

it('distinguishes model request validation from a permission denial', () => {
  const feedback = new FeedbackController()
  const listener = createRuntimeFailureListener(feedback, owner)
  listener.receive({ ...event(), data: { owner, code: 'MODEL_INVALID_REQUEST' } })
  const invalidRequest = feedback.getSnapshot()!
  assert.equal(invalidRequest.message, '模型请求参数未通过校验，请联系平台管理员。')
  assert.equal(invalidRequest.tone, 'error')
  feedback.dismiss(invalidRequest.id)

  listener.receive({ ...event('denied-run'), data: { owner, code: 'REQUEST_DENIED' } })
  assert.match(feedback.getSnapshot()!.message, /请检查模型权限和工作设置/)
})

it('shows unconfirmed media submission without claiming a download failure', () => {
  const feedback = new FeedbackController()
  const listener = createRuntimeFailureListener(feedback, owner)
  listener.receive({ ...event(), data: { owner, code: 'MEDIA_SUBMISSION_UNKNOWN' } })
  assert.match(feedback.getSnapshot()!.message, /提交结果尚未确认.*勿重复生成/)
  assert.doesNotMatch(feedback.getSnapshot()!.message, /下载失败|已生成/)
})

it('rejects wrong owners, cleared sessions, disposed listeners and arbitrary error content', () => {
  const feedback = new FeedbackController()
  const listener = createRuntimeFailureListener(feedback, owner)
  listener.receive({ ...event(), data: { owner: { ...owner, memberId: 'other' }, code: 'MODEL_TIMEOUT' } })
  listener.receive({ ...event(), data: { owner: { ...owner, enterpriseId: 'other' }, code: 'MODEL_TIMEOUT' } })
  listener.receive({ ...event(), data: { owner, code: 'private upstream text' } })
  listener.receive({ ...event(), occurredAt: 1 })
  assert.equal(feedback.getSnapshot(), null)
  feedback.clear()
  listener.receive(event())
  assert.equal(feedback.getSnapshot(), null)
  const next = createRuntimeFailureListener(feedback, owner)
  next.dispose()
  next.receive(event())
  assert.equal(feedback.getSnapshot(), null)
})
