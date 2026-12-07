import * as Dialog from '@radix-ui/react-dialog';
import { LoaderCircle, Mail } from 'lucide-react';
import { useState } from 'react';
import { MAIL_ASSISTANT_INVALID, mailAddressSchema, mailAssistantCredentialsSchema, mailServerPreset, type MailAssistantCredentials, type MailServers } from '../../shared/mail-assistant';
import '../feedback/feedback.css';
import '../../styles/connectors.css';

function ServerFields({ protocol, defaultPort, starttlsPort, busy }: {
  protocol: 'IMAP' | 'SMTP'; defaultPort: number; starttlsPort: number; busy: boolean;
}): React.JSX.Element {
  const name = protocol.toLowerCase();
  const [security, setSecurity] = useState<MailServers['imap']['security']>('tls');
  const [port, setPort] = useState(String(defaultPort));
  return <fieldset className="mail-assistant-server">
    <legend>{protocol} 服务器</legend>
    <label className="feedback-field">{protocol} 主机
      <input name={`${name}Host`} autoComplete="off" spellCheck={false} maxLength={253} placeholder={`${name}.example.com`} required disabled={busy} />
    </label>
    <div className="mail-assistant-server-options">
      <label className="feedback-field">{protocol} 加密
        <select name={`${name}Security`} value={security} disabled={busy} onChange={event => {
          const next = event.target.value === 'starttls' ? 'starttls' : 'tls';
          if (port === String(security === 'tls' ? defaultPort : starttlsPort)) setPort(String(next === 'tls' ? defaultPort : starttlsPort));
          setSecurity(next);
        }}><option value="tls">SSL/TLS</option><option value="starttls">STARTTLS</option></select>
      </label>
      <label className="feedback-field">{protocol} 端口
        <input name={`${name}Port`} type="number" min={1} max={65535} required disabled={busy} value={port} onChange={event => setPort(event.target.value)} />
      </label>
    </div>
  </fieldset>;
}

export function MailAssistantConnectDialog({ busy, error, account, onConnect, onClose, restoreFocus }: {
  busy: boolean; error?: string; account?: string;
  onConnect(credentials: MailAssistantCredentials): Promise<boolean>; onClose(): void; restoreFocus(): void;
}): React.JSX.Element {
  const [email, setEmail] = useState(account ?? '');
  const [invalid, setInvalid] = useState(false);
  const preset = mailServerPreset(email);
  const custom = !preset && mailAddressSchema.safeParse(email.trim()).success;
  const submit = async (event: React.FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (busy) return;
    const form = new FormData(event.currentTarget);
    const endpoint = (name: 'imap' | 'smtp') => ({
      host: form.get(`${name}Host`), port: Number(form.get(`${name}Port`)), security: form.get(`${name}Security`),
    });
    const parsed = mailAssistantCredentialsSchema.safeParse({
      email, authorizationCode: form.get('authorizationCode'),
      ...(custom ? { servers: { imap: endpoint('imap'), smtp: endpoint('smtp') } } : {}),
    });
    setInvalid(!parsed.success);
    if (parsed.success && await onConnect(parsed.data)) onClose();
  };

  return <Dialog.Root open onOpenChange={open => { if (!open && !busy) onClose(); }}>
    <Dialog.Portal>
      <Dialog.Overlay className="feedback-overlay" />
      <Dialog.Content asChild onInteractOutside={event => event.preventDefault()} onCloseAutoFocus={event => { event.preventDefault(); restoreFocus(); }} onEscapeKeyDown={event => { if (busy) event.preventDefault(); }}>
        <form className="feedback-dialog mail-assistant-dialog" aria-busy={busy} onChange={() => setInvalid(false)}
          onKeyDown={event => { if (event.key === 'Escape' || event.key === 'Tab') event.stopPropagation(); }}
          onSubmit={event => { void submit(event); }}>
          <Mail size={24} aria-hidden />
          <div className="feedback-copy">
            <Dialog.Title className="feedback-title">连接邮件助手</Dialog.Title>
            <Dialog.Description className="feedback-description">{preset ? `已匹配 ${preset.name} 的收发服务器。请使用邮箱签发的授权码或应用专用密码。` : '使用邮箱签发的授权码或应用专用密码连接。'}</Dialog.Description>
            <label className="feedback-field">邮箱地址
              <input name="email" type="email" autoComplete="username" required maxLength={254} disabled={busy} value={email} onChange={event => setEmail(event.target.value)} />
            </label>
            <label className="feedback-field">授权码或应用专用密码
              <input name="authorizationCode" type="password" autoComplete="off" required maxLength={256} spellCheck={false} disabled={busy} />
            </label>
            {custom ? <>
              <ServerFields protocol="IMAP" defaultPort={993} starttlsPort={143} busy={busy} />
              <ServerFields protocol="SMTP" defaultPort={465} starttlsPort={587} busy={busy} />
            </> : null}
            {invalid || error ? <p className="feedback-validation" role="alert">{invalid ? MAIL_ASSISTANT_INVALID : error}</p> : null}
            {busy ? <p className="mail-assistant-verifying" role="status"><LoaderCircle size={14} className="spin" aria-hidden />正在验证收件和发件服务</p> : null}
          </div>
          <div className="feedback-actions">
            <Dialog.Close asChild><button type="button" disabled={busy}>取消</button></Dialog.Close>
            <button type="submit" className="feedback-primary" disabled={busy}>{busy ? '验证中' : '连接'}</button>
          </div>
        </form>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
