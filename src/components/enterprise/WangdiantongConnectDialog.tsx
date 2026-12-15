import * as Dialog from '@radix-ui/react-dialog'
import { LoaderCircle, Plug } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import wangdiantongLogo from '../../assets/wangdiantong-logo.png'
import { WANGDIANTONG_CREDENTIALS_INVALID, wangdiantongCredentialsSchema, type WangdiantongCredentials } from '../../shared/connectors'
import '../feedback/feedback.css'
import '../../styles/connectors.css'

const fields = [['sid', '卖家账号（SID）'], ['appKey', 'AppKey'], ['appSecret', 'AppSecret']] as const

export function WangdiantongConnectDialog({ busy, error, onConnect, onClose, restoreFocus }: {
  busy: boolean; error?: string
  onConnect(credentials: WangdiantongCredentials): Promise<boolean>; onClose(): void; restoreFocus(): void
}): React.JSX.Element {
  const [values, setValues] = useState<WangdiantongCredentials>({ environment: 'production', sid: '', appKey: '', appSecret: '' })
  const [validation, setValidation] = useState(false)
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (busy) return
    const parsed = wangdiantongCredentialsSchema.safeParse(values)
    setValidation(!parsed.success)
    if (parsed.success && await onConnect(parsed.data)) onClose()
  }
  return <Dialog.Root open onOpenChange={open => { if (!open && !busy) onClose() }}>
    <Dialog.Portal>
      <Dialog.Overlay className="feedback-overlay" />
      <Dialog.Content asChild onInteractOutside={event => event.preventDefault()} onEscapeKeyDown={event => { if (busy) event.preventDefault() }}
        onCloseAutoFocus={event => { event.preventDefault(); restoreFocus() }}>
        <form className="feedback-dialog" aria-busy={busy} onSubmit={event => { void submit(event) }}>
          <img src={wangdiantongLogo} alt="" width={24} height={24} />
          <div className="feedback-copy">
            <Dialog.Title className="feedback-title">连接旺店通旗舰版 ERP</Dialog.Title>
            <Dialog.Description className="feedback-description">{values.environment === 'test' ? '测试环境使用 HTTP，请勿填写正式环境凭据或处理真实业务数据。' : '填写旗舰版开放平台应用凭据。'}</Dialog.Description>
            <label className="feedback-field">接口环境<select disabled={busy} value={values.environment} onChange={event => setValues({ environment: event.target.value === 'test' ? 'test' : 'production', sid: '', appKey: '', appSecret: '' })}><option value="production">正式环境</option><option value="test">测试环境</option></select></label>
            {fields.map(([key, label]) => <label key={key} className="feedback-field">{label}
              <input type={key === 'appSecret' ? 'password' : 'text'} autoComplete="off" spellCheck={false} autoCapitalize="none" required
                maxLength={key === 'appSecret' ? 512 : 256} disabled={busy} value={values[key]} onChange={event => {
                  setValues({ ...values, [key]: event.target.value }); setValidation(false)
                }} />
            </label>)}
            {validation || error ? <p role="alert" className="feedback-validation">{validation ? WANGDIANTONG_CREDENTIALS_INVALID : error}</p> : null}
          </div>
          <div className="feedback-actions">
            <Dialog.Close asChild><button type="button" disabled={busy}>取消</button></Dialog.Close>
            <button type="submit" className="feedback-primary" disabled={busy}>{busy ? <LoaderCircle size={15} className="spin" aria-hidden /> : <Plug size={15} aria-hidden />}{busy ? '验证中' : '连接'}</button>
          </div>
        </form>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>
}
