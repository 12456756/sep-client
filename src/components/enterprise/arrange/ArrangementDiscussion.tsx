import { ArrowUp, FileText, ListChecks, LoaderCircle, MessageCircle, RotateCcw } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { ArrangementDiscussionMessage, ArrangementDiscussionView } from '../../../shared/arrangement-discussion'
import type { WorkItem } from '../../../features/enterprise/types'
import type { EnterpriseWorkspace } from '../../../features/enterprise/useEnterpriseWorkspace'

interface Props { work: WorkItem; workspace: EnterpriseWorkspace }

const resultPrompt = { label: '总结成果', message: '总结本次编排的成果和交付物。', Icon: FileText }
const executionPrompt = { label: '查看执行过程', message: '梳理本次编排的执行过程。', Icon: ListChecks }
const failurePrompt = { label: '分析失败原因', message: '本次编排有哪些步骤失败了？分别是什么原因？', Icon: ListChecks }
const rerunPrompt = { label: '重新执行', message: '沿用原输入重新执行本次编排。', Icon: RotateCcw }
const scheduledRerunPrompt = { ...rerunPrompt, message: '重新执行本次定时工作。' }

export function ArrangementDiscussion({ work, workspace }: Props) {
  const [view, setView] = useState<ArrangementDiscussionView | null>(null)
  const [text, setText] = useState('')
  const [loading, setLoading] = useState(true)
  const [pendingMessage, setPendingMessage] = useState<ArrangementDiscussionMessage | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const messages = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const activeRequest = useRef<ArrangementDiscussionMessage | null>(null)
  const failedRequest = useRef<ArrangementDiscussionMessage | null>(null)
  useEffect(() => {
    let alive = true
    void window.electronAPI.getArrangementDiscussion(work.id).then(result => {
      if (!alive) return
      if (result.success && result.discussion) setView(result.discussion)
      else setLoadError(result.error?.message ?? '无法读取编排会话。')
    }).catch(() => { if (alive) setLoadError('无法读取编排会话。') }).finally(() => { if (alive) setLoading(false) })
    return () => { alive = false; activeRequest.current = null }
  }, [work.id, loadAttempt])
  useEffect(() => { if (messages.current) messages.current.scrollTop = messages.current.scrollHeight }, [view, pendingMessage])

  const canCompose = !loading && !loadError && !work.isActive
  const sending = pendingMessage !== null
  const savedMessages = view?.messages ?? []
  const displayedMessages = pendingMessage ? [...savedMessages, pendingMessage] : savedMessages
  const hasMessages = displayedMessages.length > 0
  const hasFailure = work.status === 'failed' || work.steps.some(step => step.state === 'failed')
  const prompts = [resultPrompt, hasFailure ? failurePrompt : executionPrompt, work.scheduledOrigin ? scheduledRerunPrompt : rerunPrompt]
  const hasCustomDraft = text.trim() !== '' && !prompts.some(prompt => prompt.message === text)

  const send = async () => {
    const message = text.trim()
    if (!message || !canCompose || activeRequest.current) return
    const draft = text
    const pending: ArrangementDiscussionMessage = failedRequest.current?.content === message ? failedRequest.current
      : { id: crypto.randomUUID(), role: 'user', content: message, createdAt: Date.now() }
    activeRequest.current = pending
    setPendingMessage(pending)
    setText('')
    setError(null)
    const restoreDraft = (detail: string) => {
      failedRequest.current = pending
      setText(draft)
      setError(detail)
    }
    try {
      const result = await window.electronAPI.sendArrangementDiscussion({ taskId: work.id, message, requestId: pending.id })
      if (activeRequest.current !== pending) return
      if (!result.success || !result.discussion) { restoreDraft(result.error?.message ?? '发送失败，请重试。'); return }
      failedRequest.current = null
      setView(result.discussion)
    } catch {
      if (activeRequest.current === pending) restoreDraft('发送失败，请重试。')
    } finally {
      if (activeRequest.current === pending) {
        activeRequest.current = null
        setPendingMessage(null)
      }
    }
  }

  const renderAction = (message: ArrangementDiscussionView['messages'][number]) => {
    const action = message.action
    if (!action || message.role !== 'assistant') return null
    const origin = work.scheduledOrigin
    if (action.kind === 'rerun') {
      const input = action.input
      if (input === 'unspecified' && origin) return (<div className="ent-arr-discussion-action">
        <button type="button" className="ent-btn sm" disabled={workspace.busy || work.isActive} onClick={() => void workspace.rerunWork(work.id, 'current')}>使用当前文件重跑</button>
        <button type="button" className="ent-btn sm" disabled={workspace.busy || work.isActive} onClick={() => void workspace.rerunWork(work.id, 'snapshot')}>沿用原输入重跑</button>
      </div>)
      return (<div className="ent-arr-discussion-action">
        <span>{input === 'current' && origin ? '将读取当前工作文件夹，不沿用原输入附件快照；未来定时安排不变。'
          : input === 'current' ? '识别到你希望使用更新后的文件，但普通编排目前只能复用已确认的输入快照，暂不能扫描原文件夹。'
            : input === 'snapshot' ? '将沿用原输入附件快照重新执行。' : '尚未确定使用当前输入还是原输入，请补充说明。'}</span>
        {(input === 'snapshot' || input === 'current' && origin) && <button type="button" className="ent-btn sm" disabled={workspace.busy || work.isActive} onClick={() => void workspace.rerunWork(work.id, input)}>{origin ? '重新执行…' : '确认重新执行'}</button>}
      </div>)
    }
    if (action.kind === 'retry-failed' && origin) return (<div className="ent-arr-discussion-action">
      <span>定时执行不支持单独重试节点。</span>
      <button type="button" className="ent-btn sm" onClick={() => workspace.navigate({ name: 'scheduled', taskId: origin.definitionId, runId: origin.occurrenceId, view: 'history' })}>查看定时执行记录</button>
    </div>)
    if (action.kind === 'retry-failed') return (<div className="ent-arr-discussion-action">
      <span>只重试失败节点，不会修改未来定时安排。</span>
      <button type="button" className="ent-btn sm" disabled={workspace.busy || work.isActive} onClick={() => void workspace.retryWork(work.id, action.nodeId)}>重试失败节点</button>
    </div>)
    return null
  }

  return (<section className="ent-arrangement-discussion" aria-label="编排会话">
    <div className="ent-arr-discussion-head ent-arr-discussion-width">
      <header><MessageCircle size={16} aria-hidden /><h2>编排会话</h2></header>
      <span className="ent-arr-discussion-status" role="status">
        {loading || sending ? <LoaderCircle className="ent-spin" size={13} aria-hidden /> : null}
        {loading ? '正在读取会话…' : sending ? '正在回复…' : work.isActive ? '编排执行中' : null}
      </span>
    </div>
    {hasMessages && <div className="ent-arr-discussion-messages ent-arr-discussion-width" ref={messages} role="log" aria-label="会话记录" tabIndex={0}>
      {displayedMessages.map(message => (<article className={`ent-arr-discussion-message ${message.role}`} key={message.id}>
        <span className="ent-arr-discussion-role">{message.role === 'user' ? '你' : '编排助手'}</span>
        <p>{message.content}</p>{renderAction(message)}
      </article>))}
    </div>}
    <div className="ent-arr-discussion-foot ent-arr-discussion-width">
      {canCompose && !hasMessages && <div className="ent-arr-discussion-prompts" aria-label="快捷问题" role="group">
        {prompts.map(({ label, message, Icon }) => <button key={label} type="button" disabled={sending || hasCustomDraft} title={`填入：${message}`} onClick={() => {
          setText(message)
          input.current?.focus()
        }}><Icon size={14} aria-hidden />{label}</button>)}
      </div>}
      {loadError && <div className="ent-arr-discussion-notice">
        <p className="ent-arr-discussion-error" role="alert">{loadError}</p>
        <button type="button" className="ent-btn sm" onClick={() => {
          setLoadError(null)
          setLoading(true)
          setLoadAttempt(attempt => attempt + 1)
        }}>重新读取</button>
      </div>}
      {error && <p className="ent-arr-discussion-error" role="alert">{error}</p>}
      <form className="ent-arr-discussion-compose" onSubmit={event => { event.preventDefault(); void send() }}>
        <textarea ref={input} aria-label="编排会话消息" value={text} onChange={event => setText(event.target.value)}
          placeholder={work.isActive ? '执行结束后可继续交流' : '输入问题或后续需求…'}
          maxLength={4000} rows={1} disabled={!canCompose} readOnly={sending} onKeyDown={event => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
              event.preventDefault()
              event.currentTarget.form?.requestSubmit()
            }
          }} />
        <button type="submit" className="ent-ask-send" aria-label="发送消息" title="发送消息" disabled={!text.trim() || !canCompose || sending}>
          <ArrowUp size={17} aria-hidden />
        </button>
      </form>
    </div>
  </section>)
}
