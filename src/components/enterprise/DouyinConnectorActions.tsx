import { Clapperboard, ExternalLink, Heart, LoaderCircle, ScanText, ScrollText } from 'lucide-react'
import { useId, useLayoutEffect, useRef, useState } from 'react'
import { douyinPrompts, douyinResearchPrompt } from '../../features/enterprise/douyin-workflow'
import { douyinShareResultSchema, douyinVideoUrl, parseDouyinShareInput } from '../../shared/douyin-links'

export function DouyinConnectorActions({ enabled, onStart }: { enabled: boolean; onStart?: (prompt: string) => Promise<boolean> }): React.JSX.Element {
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [resolving, setResolving] = useState(false)
  const [resolved, setResolved] = useState<{ shortUrl: string; id: string }>()
  const [error, setError] = useState<string>()
  const active = useRef<AbortController | null>(null)
  const statusId = useId()
  useLayoutEffect(() => () => {
    active.current?.abort()
    active.current = null
  }, [])
  useLayoutEffect(() => () => { active.current?.abort() }, [enabled])

  const target = parseDouyinShareInput(input)
  const id = target.kind === 'video' ? target.id : target.kind === 'short' && resolved?.shortUrl === target.url ? resolved.id : undefined
  const original = id ? douyinVideoUrl(id) : target.kind === 'short' ? target.url : undefined
  const resolveShare = window.electronAPI?.resolveDouyinShare
  const notice = target.kind === 'feed' ? '推荐页地址不能定位作品，请复制当前视频的分享文案。'
    : target.kind === 'ambiguous' ? '检测到多个作品链接，请一次粘贴一个作品的分享文案。'
    : target.kind === 'invalid' ? '没有识别到抖音作品，请粘贴完整分享文案或作品链接。' : undefined

  const start = async (prompt?: string): Promise<void> => {
    if (!onStart || !enabled || active.current) return
    const operation = new AbortController()
    active.current = operation
    setBusy(true)
    setError(undefined)
    try {
      if (!prompt) {
        let videoId = id
        if (!videoId && target.kind === 'short' && resolveShare) {
          setResolving(true)
          const result = await resolveShare(target.url)
          if (operation.signal.aborted) return
          const data = douyinShareResultSchema.safeParse(result.data)
          if (!result.success || !data.success) {
            setError(result.error?.message ?? '未能识别抖音作品，请稍后重试。')
            return
          }
          videoId = data.data.id
          setResolved({ shortUrl: target.url, id: videoId })
          setResolving(false)
        }
        if (!videoId) return
        prompt = douyinResearchPrompt(videoId)
      }
      if (!operation.signal.aborted) await onStart(prompt)
    } catch {
      if (!operation.signal.aborted) setError('操作未能完成，请稍后重试。')
    } finally {
      if (active.current === operation) {
        active.current = null
        setResolving(false)
        setBusy(false)
      }
    }
  }
  return <div className="douyin-actions">
    <label className="connectors-search"><textarea rows={2} aria-label="抖音分享文案、作品链接或 ID" aria-describedby={notice || error ? statusId : undefined} value={input} onChange={event => {
      if (resolving) {
        active.current?.abort()
        active.current = null
        setResolving(false)
        setBusy(false)
      }
      setInput(event.target.value)
      setResolved(undefined)
      setError(undefined)
    }} placeholder="粘贴抖音分享文案、作品链接或 ID" /></label>
    <div className="douyin-action-row">
      {original ? <a className="ent-btn ghost" href={original} target="_blank" rel="noreferrer"><ExternalLink size={15} aria-hidden />打开原页</a> : <button type="button" className="ent-btn ghost" disabled><ExternalLink size={15} aria-hidden />打开原页</button>}
      {onStart && <button type="button" className="ent-btn ghost" disabled={(!id && !(target.kind === 'short' && resolveShare)) || !enabled || busy} onClick={() => void start()}>{resolving ? <LoaderCircle size={15} className="spin" aria-hidden /> : <ScanText size={15} aria-hidden />}{resolving ? '识别作品中' : '研究作品'}</button>}
    </div>
    <p className="douyin-feedback" id={statusId} role="status">{error || notice || (resolving ? '正在识别作品链接。' : null)}</p>
    {onStart && enabled ? <div className="douyin-action-row">
      <button type="button" className="ent-btn ghost" disabled={busy} onClick={() => void start(douyinPrompts.works)}><Clapperboard size={15} aria-hidden />我的作品</button>
      <button type="button" className="ent-btn ghost" disabled={busy} onClick={() => void start(douyinPrompts.favorites)}><Heart size={15} aria-hidden />我的收藏</button>
      <button type="button" className="ent-btn ghost" disabled={busy} onClick={() => void start(douyinPrompts.package)}><ScrollText size={15} aria-hidden />制作发布包</button>
    </div> : null}
    <div className="douyin-action-row">
      <a className="ent-btn ghost" href="https://creator.douyin.com/" target="_blank" rel="noreferrer"><ExternalLink size={15} aria-hidden />在创作者中心管理评论</a>
    </div>
  </div>
}
