import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { AttachmentImportSession, WechatShareOwner, WechatShareState, WechatTranscriptPreview } from '../../shared/attachment-contracts'

export function useWechatShareDraft(owner: WechatShareOwner | null, sessionId: string | undefined, composerId: string, blocked: boolean,
  onAttachment: (session: AttachmentImportSession) => void) {
  const api = window.electronAPI
  const [pending, setPending] = useState<WechatShareState>()
  const [preview, setPreview] = useState<WechatTranscriptPreview & { expiresAt: number }>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const operation = useRef(false)
  const cleanup = useRef<() => void>(() => undefined)
  const generation = useRef(0)
  useLayoutEffect(() => {
    const current = generation.current
    setPreview(undefined)
    setBusy(false)
    setError('')
    return () => { generation.current = current + 1; operation.current = false; cleanup.current(); cleanup.current = () => undefined }
  }, [owner, sessionId, composerId])

  useEffect(() => {
    if (!owner || !api?.getWechatShareState || !api.onWechatShareAvailable) return
    let current = true
    const refresh = () => { void api.getWechatShareState(owner).then(result => { if (current) setPending(result.data) }).catch(() => undefined) }
    const off = api.onWechatShareAvailable(refresh)
    refresh()
    return () => { current = false; off() }
  }, [api, owner])

  useEffect(() => {
    if (!pending) return
    const timer = window.setTimeout(() => setPending(undefined), Math.max(0, pending.expiresAt - Date.now()))
    return () => window.clearTimeout(timer)
  }, [pending])

  useEffect(() => {
    if (!preview) return
    const timer = window.setTimeout(() => {
      if (operation.current) return
      cleanup.current()
      cleanup.current = () => undefined
      setPreview(undefined)
      setError('微信聊天记录预览已失效，请从微信重新分享。')
    }, Math.max(0, preview.expiresAt - Date.now()))
    return () => window.clearTimeout(timer)
  }, [preview])

  const open = useCallback(async () => {
    if (!owner || !sessionId || !pending || operation.current || blocked || preview) return
    const current = generation.current
    operation.current = true
    setBusy(true)
    setError('')
    setPending(undefined)
    const input = { ...owner, sessionId, composerId }
    try {
      const result = await api.openWechatShare({ ...input, shareId: pending.shareId })
      if (!result.success || !result.data) { if (current === generation.current) setError(result.error?.message || '无法打开微信聊天记录，请从微信重新分享。'); return }
      const previewId = result.data.previewId
      const cancel = () => { void api.finishWechatShare({ ...input, previewId, add: false }).catch(() => undefined) }
      if (current !== generation.current) { cancel(); return }
      cleanup.current = cancel
      setPreview(result.data)
    } catch { if (current === generation.current) setError('无法打开微信聊天记录，请从微信重新分享。') }
    finally { if (current === generation.current) { operation.current = false; setBusy(false) } }
  }, [api, blocked, composerId, owner, pending, preview, sessionId])

  useEffect(() => { if (pending && !pending.requiresOpen) void open() }, [open, pending])

  const dismiss = () => {
    if (!owner || !pending) return
    setPending(undefined)
    void api.dismissWechatShare({ ...owner, shareId: pending.shareId }).catch(() => undefined)
  }
  const cancel = () => { cleanup.current(); cleanup.current = () => undefined; setPreview(undefined) }
  const add = async () => {
    if (!owner || !sessionId || !preview || blocked || operation.current) return false
    const current = generation.current
    operation.current = true
    setBusy(true)
    setError('')
    try {
      const result = await api.finishWechatShare({ ...owner, sessionId, composerId, previewId: preview.previewId, add: true })
      if (current !== generation.current) return false
      if (!result.success || !result.data) { setError(result.error?.message || '无法加入草稿，请从微信重新分享。'); return false }
      onAttachment(result.data)
      return true
    } catch { if (current === generation.current) setError('无法加入草稿，请从微信重新分享。'); return false }
    finally {
      if (current === generation.current) { operation.current = false; setBusy(false); cancel() }
    }
  }
  return { pending, preview, busy, error, open, dismiss, cancel, add }
}
