import { KeyRound, Mail, RefreshCw, Save } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { accountEmailChangeInput, accountNameInput, accountPasswordInput, type AccountProfile } from '../../shared/account-settings-contracts'
import type { AccountSettingsResult } from '../../shared/ipc'

async function getData<T>(request: Promise<AccountSettingsResult<T>>, fallback: string): Promise<T> {
  const result = await request
  if (!result.success || result.data === undefined) throw new Error(result.error?.message || fallback)
  return result.data
}

type ReadState<T> = { data?: T; loading: boolean; error?: string }

function useAccountRead<T>(read: () => Promise<AccountSettingsResult<T>>) {
  const [state, setState] = useState<ReadState<T>>({ loading: true })
  const revision = useRef(0)
  const invalidate = useCallback(() => { revision.current++ }, [])
  const reload = useCallback(async (before?: () => Promise<unknown>) => {
    const request = ++revision.current
    setState(current => ({ ...current, error: undefined, loading: true }))
    try {
      if (before) await before()
      if (request !== revision.current) return
      const data = await getData(read(), '读取账号信息失败，请重试。')
      if (request === revision.current) setState({ data, loading: false })
    } catch (error) {
      if (request === revision.current) setState({ error: errorMessage(error), loading: false })
    }
  }, [read])
  useEffect(() => {
    void reload()
    return invalidate
  }, [invalidate, reload])
  const replace = (data: T) => { invalidate(); setState({ data, loading: false }) }
  return { ...state, reload, replace }
}

const errorMessage = (error: unknown) => error instanceof Error ? error.message : '操作未完成，请核对后重试。'
const readProfile = () => window.electronAPI.getAccountProfile()

function useAccountAction() {
  const [busy, setBusy] = useState<string | null>(null)
  const [notice, setNotice] = useState<{ type: 'error' | 'status'; message: string }>()
  const active = useRef(false)
  const locked = useRef(false)
  useEffect(() => { active.current = true; return () => { active.current = false } }, [])
  const run = async (key: string, work: () => Promise<string | { message: string; apply: () => void }>) => {
    if (locked.current) return
    locked.current = true
    setBusy(key)
    setNotice(undefined)
    try {
      const result = await work()
      if (!active.current) return
      if (typeof result !== 'string') result.apply()
      setNotice({ type: 'status', message: typeof result === 'string' ? result : result.message })
    } catch (error) {
      if (active.current) setNotice({ type: 'error', message: errorMessage(error) })
    } finally {
      locked.current = false
      if (active.current) setBusy(null)
    }
  }
  return { busy, run, notice }
}

function OperationNotice({ notice }: { notice: ReturnType<typeof useAccountAction>['notice'] }) {
  if (!notice) return null
  return <p className={notice.type === 'error' ? 'ent-profile-error' : 'ent-account-text'} role={notice.type === 'error' ? 'alert' : 'status'}>{notice.message}</p>
}

function ReloadRow({ label, read, disabled }: { label: string; read: Pick<ReturnType<typeof useAccountRead>, 'loading' | 'error' | 'reload'>; disabled?: boolean }) {
  return <div className="ent-account-actions">
    <button className="ent-btn" type="button" disabled={read.loading || disabled} onClick={() => void read.reload()}>
      <RefreshCw size={15} className={read.loading ? 'ent-spin' : undefined} aria-hidden />{read.loading ? '正在读取…' : read.error ? '重试' : label}
    </button>
    {read.error && <p role="alert" className="ent-profile-error">{read.error}</p>}
  </div>
}

export function AccountIdentitySettings({ onProfile, onRefresh }: { onProfile?: (profile: AccountProfile) => void; onRefresh: () => Promise<unknown> }) {
  const read = useAccountRead(readProfile)
  const action = useAccountAction()
  const profile = read.data
  const [name, setName] = useState<string | null>(null)
  const [newEmail, setNewEmail] = useState('')
  const [password, setPassword] = useState('')
  const nameValue = name ?? profile?.name ?? ''
  const parsedName = accountNameInput.safeParse({ name: nameValue })
  const admin = profile?.role === 'ADMIN'
  const parsedEmail = accountEmailChangeInput.safeParse({ newEmail, ...(admin ? { currentPassword: password } : {}) })
  useEffect(() => { if (profile) onProfile?.(profile) }, [onProfile, profile])

  function rename(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!profile || !parsedName.success || parsedName.data.name === profile.name) return
    void action.run('name', async () => {
      const saved = await getData(window.electronAPI.updateAccountName(parsedName.data), '姓名保存失败。')
      onProfile?.(saved)
      return { message: '姓名已保存并同步到平台。', apply: () => { read.replace(saved); setName(null) } }
    })
  }

  function changeEmail(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!profile || (!admin && !profile.emailVerifiedAt) || !parsedEmail.success || parsedEmail.data.newEmail === profile.email.toLowerCase()) return
    setPassword('')
    void action.run('email', async () => {
      const result = await getData(window.electronAPI.changeAccountEmail(parsedEmail.data), '发送确认邮件失败。')
      return { message: `${result.message}。确认新邮箱后，刷新账号资料即可同步。`, apply: () => setNewEmail('') }
    })
  }

  const disabled = Boolean(action.busy) || read.loading || !profile
  return <div className="ent-account-block">
    <form className="ent-account-form" onSubmit={rename}>
      <label>姓名<input className="ent-account-input" value={nameValue} maxLength={50} disabled={disabled} autoComplete="name" onChange={event => setName(event.target.value)} /></label>
      <button type="submit" className="ent-btn primary" disabled={disabled || !parsedName.success || parsedName.data.name === profile?.name}>
        <Save size={15} aria-hidden />{action.busy === 'name' ? '正在保存…' : '保存姓名'}
      </button>
    </form>
    {profile && <>
      <div className="ent-account-email">
        <strong>登录邮箱</strong><span>{profile.email}</span>
        <div className="ent-account-actions">
          <span className="ent-account-text">{profile.emailVerifiedAt ? '已验证' : '未验证'}</span>
          {!profile.emailVerifiedAt && <button type="button" className="ent-btn" disabled={disabled} onClick={() => void action.run('verify', async () =>
            (await getData(window.electronAPI.verifyAccountEmail(), '发送验证邮件失败。')).message)}>
            <Mail size={15} aria-hidden />{action.busy === 'verify' ? '正在发送…' : '发送验证邮件'}
          </button>}
        </div>
      </div>
      <form className="ent-account-form" onSubmit={changeEmail}>
        <label>新登录邮箱<input className="ent-account-input" type="email" value={newEmail} maxLength={254} autoComplete="email" disabled={disabled || (!admin && !profile.emailVerifiedAt)} onChange={event => setNewEmail(event.target.value)} /></label>
        {admin && <label>当前密码<input className="ent-account-input" type="password" value={password} autoComplete="current-password" disabled={disabled} onChange={event => setPassword(event.target.value)} /></label>}
        <p className="ent-account-text">{admin ? '需验证当前密码，确认新邮箱后生效。' : '需先验证当前邮箱，确认新邮箱后生效。'}</p>
        <button type="submit" className="ent-btn" disabled={disabled || (!admin && !profile.emailVerifiedAt) || !parsedEmail.success || parsedEmail.data.newEmail === profile.email.toLowerCase()}>
          <Mail size={15} aria-hidden />{action.busy === 'email' ? '正在发送…' : '发送确认邮件'}
        </button>
      </form>
    </>}
    <OperationNotice notice={action.notice} />
    <ReloadRow read={{ ...read, reload: () => read.reload(() => onRefresh().catch(() => undefined)) }} label="刷新资料" disabled={Boolean(action.busy)} />
  </div>
}

export function AccountPasswordSettings() {
  const action = useAccountAction()
  const [currentPassword, setCurrent] = useState('')
  const [newPassword, setNew] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const parsed = accountPasswordInput.safeParse({ currentPassword, newPassword })
  const mismatch = Boolean(confirmation && confirmation !== newPassword)
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!parsed.success || newPassword !== confirmation) return
    setCurrent('')
    setNew('')
    setConfirmation('')
    void action.run('password', async () => {
      const result = await getData(window.electronAPI.changeAccountPassword(parsed.data), '密码修改失败。')
      return result.computePasswordSync === 'PENDING'
        ? `${result.message}；算力平台密码仍在同步。` : result.message
    })
  }
  return <div className="ent-account-block">
    <form className="ent-account-form" onSubmit={submit}>
      <label>当前密码<input className="ent-account-input" type="password" autoComplete="current-password" value={currentPassword} disabled={Boolean(action.busy)} onChange={event => setCurrent(event.target.value)} /></label>
      <label>新密码<input className="ent-account-input" type="password" minLength={8} placeholder="至少 8 位" autoComplete="new-password" value={newPassword} disabled={Boolean(action.busy)} onChange={event => setNew(event.target.value)} /></label>
      <label>确认新密码<input className="ent-account-input" type="password" autoComplete="new-password" value={confirmation} disabled={Boolean(action.busy)} onChange={event => setConfirmation(event.target.value)} aria-invalid={mismatch} aria-describedby={mismatch ? 'ent-account-password-mismatch' : undefined} /></label>
      {mismatch && <p id="ent-account-password-mismatch" className="ent-profile-error" role="alert">两次输入的新密码不一致。</p>}
      <p className="ent-account-text">改密后保留当前登录，其他设备需要重新登录。</p>
      <div className="ent-account-actions">
        <button className="ent-btn primary" type="submit" disabled={Boolean(action.busy) || !parsed.success || confirmation !== newPassword}>
          <KeyRound size={15} aria-hidden />{action.busy === 'password' ? '正在修改…' : '修改密码'}
        </button>
        <button className="ent-btn" type="button" disabled={Boolean(action.busy)} onClick={() => void action.run('forgot', async () => {
          const result = await window.electronAPI.openForgotPassword()
          if (!result.success) throw new Error(result.error?.message || '无法打开找回密码页面。')
          return '已在浏览器打开找回密码页面。'
        })}>忘记密码</button>
      </div>
    </form>
    <OperationNotice notice={action.notice} />
  </div>
}
