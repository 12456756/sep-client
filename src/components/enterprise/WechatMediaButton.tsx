import * as Dialog from '@radix-ui/react-dialog'
import { Download, File, FileImage, FileVideo, Paperclip } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { WechatMediaInfo, WechatMediaKind } from '../../shared/wechat-connector'
import '../../styles/connectors.css'

export function WechatMediaButton({ taskId, label = '附件' }: { taskId: string; label?: string }): React.JSX.Element | null {
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  if (typeof window.electronAPI?.listWechatMedia !== 'function') return null
  return <>
    <button ref={trigger} type="button" className="ent-btn ghost" aria-haspopup="dialog" onClick={() => setOpen(true)}><Paperclip size={15} aria-hidden />{label}</button>
    {open ? <WechatMediaDialog taskId={taskId} onClose={() => setOpen(false)} restoreFocus={() => trigger.current?.focus()} /> : null}
  </>
}

const mediaKinds = { image: { label: '图片', Icon: FileImage }, file: { label: '文件', Icon: File }, video: { label: '视频', Icon: FileVideo } } as const

function WechatMediaDialog({ taskId, onClose, restoreFocus }: { taskId: string; onClose(): void; restoreFocus(): void }): React.JSX.Element {
  const [items, setItems] = useState<WechatMediaInfo[]>()
  const [busy, setBusy] = useState<'save' | 'send'>()
  const [issue, setIssue] = useState<string>()
  const [notice, setNotice] = useState<string>()
  const [revision, setRevision] = useState(0)
  const alive = useRef(false)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  useEffect(() => {
    let current = true
    void window.electronAPI.listWechatMedia(taskId).then(result => {
      if (!current) return
      if (result.success && result.data) setItems(result.data)
      else setIssue(result.error?.message || '无法读取微信附件。')
    }).catch(() => { if (current) setIssue('无法读取微信附件。') })
    return () => { current = false }
  }, [revision, taskId])

  async function act(kind: 'save' | 'send', input: string): Promise<void> {
    if (busy) return
    setBusy(kind); setIssue(undefined); setNotice(undefined)
    try {
      const result = kind === 'save' ? await window.electronAPI.saveWechatMedia(taskId, input) : await window.electronAPI.sendWechatMedia(taskId, input as WechatMediaKind)
      if (!alive.current) return
      if (!result.success) setIssue(result.error?.message || '附件操作未完成。')
      else if (!result.cancelled) setNotice(kind === 'save' ? '附件已另存。' : '微信接口已受理，尚未确认送达。')
      else if (kind === 'send') setNotice('附件未发送。')
    } catch { if (alive.current) setIssue('附件操作未完成。') }
    finally { if (alive.current) setBusy(undefined) }
  }

  return <Dialog.Root open onOpenChange={open => { if (!open && !busy) onClose() }}>
    <Dialog.Portal><Dialog.Overlay className="feedback-overlay" /><Dialog.Content className="feedback-dialog wechat-media-dialog"
      onInteractOutside={event => event.preventDefault()} onCloseAutoFocus={event => { event.preventDefault(); restoreFocus() }}>
      <Paperclip size={24} aria-hidden />
      <div className="feedback-copy">
        <Dialog.Title className="feedback-title">微信附件</Dialog.Title>
        <Dialog.Description className="feedback-description">发送对象：当前绑定的微信账号</Dialog.Description>
        {busy && !notice ? <p role="status">{busy === 'send' ? '正在处理微信附件发送…' : '正在另存附件…'}</p> : null}
        <div className="wechat-media-actions">
          {(Object.keys(mediaKinds) as WechatMediaKind[]).map(kind => {
            const { Icon, label } = mediaKinds[kind]
            return <button key={kind} type="button" className="ent-btn ghost" disabled={!!busy} onClick={() => { void act('send', kind) }}><Icon size={15} aria-hidden />发{label}</button>
          })}
        </div>
        <div className="wechat-media-heading"><strong>已收到</strong><button type="button" className="ent-btn ghost" disabled={!!busy} onClick={() => { setIssue(undefined); setRevision(value => value + 1) }}>刷新</button></div>
        {items?.length ? <ul className="wechat-media-list">{items.map(item => {
          const { Icon, label } = mediaKinds[item.kind]
          return <li key={item.id}>
            <Icon size={17} aria-hidden /><div><span>{item.name}</span><small>{label} · {item.byteLength < 1024 * 1024 ? `${Math.ceil(item.byteLength / 1024)} KB` : `${(item.byteLength / (1024 * 1024)).toFixed(1)} MB`}</small></div>
            <button type="button" className="ent-btn ghost" disabled={!!busy} aria-label={`另存 ${item.name}`} title="另存" onClick={() => { void act('save', item.id) }}><Download size={16} aria-hidden /></button>
          </li>
        })}</ul> : <p role="status">{items ? '暂无附件' : issue ? '收件列表不可用' : '正在读取…'}</p>}
        {issue ? <p className="feedback-validation" role="alert">{issue}</p> : null}
        {notice ? <p role="status">{notice}</p> : null}
      </div>
      <div className="feedback-actions"><Dialog.Close asChild><button type="button" disabled={!!busy}>关闭</button></Dialog.Close></div>
    </Dialog.Content></Dialog.Portal>
  </Dialog.Root>
}
