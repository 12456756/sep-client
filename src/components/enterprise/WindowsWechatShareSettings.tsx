import { FileKey, MessageSquareShare, RefreshCw, ShieldCheck, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { WindowsWechatShareStatus } from '../../shared/windows-wechat-share-contracts'
import { useFeedback } from '../feedback/FeedbackProvider'
import { useOperationFeedback } from '../feedback/use-operation-feedback'
import '../../styles/windows-wechat-share-settings.css'

function statusLabel(status: WindowsWechatShareStatus['status']): string {
  return { enabled: '已启用', disabled: '未启用', unavailable: '当前版本未包含', repair: '需要修复', update: '有可用更新', busy: '处理中', error: '需要重试', untrusted: '需要确认证书', conflict: '存在注册冲突' }[status]
}

export function WindowsWechatShareSettings() {
  const feedback = useFeedback()
  const { capture } = useOperationFeedback()
  const confirmation = useRef<AbortController | null>(null)
  const [state, setState] = useState<WindowsWechatShareStatus | null>(null)
  const [operation, setOperation] = useState<'loading' | 'enabling' | 'disabling' | 'certificate' | null>('loading')
  const [error, setError] = useState<string | null>(null)
  const load = useCallback(async () => {
    const scope = capture()
    setOperation('loading')
    setError(null)
    try {
      const result = await window.electronAPI?.getWindowsWechatShareStatus?.()
      if (!scope.isCurrent()) return
      if (result?.success && result.data) setState(result.data)
      else setError(result?.error?.message || '无法读取微信分享入口状态，请重试。')
    } catch {
      if (scope.isCurrent()) setError('无法读取微信分享入口状态，请重试。')
    } finally {
      if (scope.isCurrent()) setOperation(null)
    }
  }, [capture])
  useEffect(() => {
    void load()
    return () => confirmation.current?.abort()
  }, [load])
  const change = async (enabled: boolean) => {
    if (operation || confirmation.current) return
    const scope = capture()
    if (enabled) {
      const pending = new AbortController()
      confirmation.current = pending
      const accepted = await feedback.ask({
        key: 'enable-windows-wechat-share',
        title: state?.status === 'update' ? '更新微信分享' : '启用微信分享',
        message: '继续后，Windows 将尝试安装微信分享组件并注册分享入口。内测组件可能需要管理员确认证书。取消或跳过均不影响元机AI的正常使用。',
        actionLabel: '安装分享组件',
        signal: pending.signal,
      })
      confirmation.current = null
      if (!accepted || !scope.isCurrent()) return
    }
    setOperation(enabled ? 'enabling' : 'disabling')
    setError(null)
    try {
      const result = enabled ? await window.electronAPI.enableWindowsWechatShare() : await window.electronAPI.disableWindowsWechatShare()
      if (!scope.isCurrent()) return
      if (result.success && result.data) setState(result.data)
      else setError(result.error?.message || '微信分享入口操作失败，请重试。')
    } catch {
      if (scope.isCurrent()) setError('微信分享入口操作失败，请重试。')
    } finally {
      if (scope.isCurrent()) setOperation(null)
    }
  }
  const busy = operation !== null
  const openCertificate = async () => {
    if (busy || confirmation.current || state?.status !== 'untrusted' || !state.certificateAvailable) return
    const scope = capture()
    setError(null)
    setOperation('certificate')
    try {
      const result = await window.electronAPI.openWindowsWechatShareCertificate()
      if (scope.isCurrent() && (!result.success || !result.data)) setError('无法打开内测证书，请联系管理员。')
    } catch {
      if (scope.isCurrent()) setError('无法打开内测证书，请联系管理员。')
    } finally {
      if (scope.isCurrent()) setOperation(null)
    }
  }
  return <section className="windows-wechat-share-settings" aria-label="微信分享入口设置">
    <div className="windows-wechat-share-heading"><MessageSquareShare size={19} aria-hidden /><strong>微信分享组件</strong></div>
    <div className="windows-wechat-share-status" role="status"><span className={`windows-wechat-share-dot ${busy ? 'busy' : state?.status ?? 'error'}`} aria-hidden />{operation === 'loading' ? '正在读取状态' : busy ? '处理中' : state ? statusLabel(state.status) : '状态未知'}{state?.packageVersion ? ` · ${state.packageVersion}` : ''}</div>
    <p className="windows-wechat-share-message" aria-live="polite">{error || state?.message || (busy ? '正在读取微信分享入口状态。' : '')}</p>
    <div className="windows-wechat-share-actions">
      {state?.status !== 'enabled' && <button type="button" className="ent-btn" disabled={busy || !state || ['unavailable', 'busy', 'conflict'].includes(state.status)} onClick={() => { void change(true) }}><ShieldCheck size={15} aria-hidden />{operation === 'enabling' ? '处理中…' : state?.status === 'update' ? '更新微信分享' : '启用微信分享'}</button>}
      {state?.installed && <button type="button" className="ent-btn" disabled={busy} onClick={() => { void change(false) }}><X size={15} aria-hidden />{operation === 'disabling' ? '正在关闭…' : '关闭入口'}</button>}
      {state?.status === 'untrusted' && state.certificateAvailable && <button type="button" className="ent-btn" disabled={busy} onClick={() => { void openCertificate() }}><FileKey size={15} aria-hidden />查看内测证书</button>}
      <button type="button" className="ent-settings-icon" disabled={busy} onClick={() => { void load() }} aria-label="刷新微信分享入口状态" title="刷新状态"><RefreshCw size={15} aria-hidden /></button>
    </div>
  </section>
}
