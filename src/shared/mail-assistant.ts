import { z } from 'zod'

export const MAIL_ASSISTANT_TOOL = 'mail_assistant_execute'
export const MAIL_ATTACHMENT_MAX_COUNT = 10
export const MAIL_ATTACHMENT_MAX_BYTES = 15 * 1024 * 1024
export const mailAttachmentNameSchema = z.string().min(1).max(255).regex(/^[^/\\:\p{Cc}\p{Bidi_Control}]+$/u)
export const mailAttachmentSchema = z.object({
  path: z.string().min(1).max(4096).regex(/^[^\p{Cc}\p{Bidi_Control}]+$/u),
  filename: mailAttachmentNameSchema,
  size: z.number().int().min(0).max(MAIL_ATTACHMENT_MAX_BYTES),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
}).strict()
export const mailAttachmentsSchema = z.array(mailAttachmentSchema).min(1).max(MAIL_ATTACHMENT_MAX_COUNT)
  .refine(files => files.reduce((total, file) => total + file.size, 0) <= MAIL_ATTACHMENT_MAX_BYTES)
export type MailAttachment = z.infer<typeof mailAttachmentSchema>
export const MAIL_ASSISTANT_INVALID = '请输入有效的邮箱地址、授权码及 IMAP/SMTP 服务器设置。'

export const mailAddressSchema = z.email().max(254)
const hostName = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const endpointSchema = z.object({
  host: z.string().trim().toLowerCase().max(253).regex(hostName),
  port: z.number().int().min(1).max(65535),
  security: z.enum(['tls', 'starttls']),
}).strict()
const serversSchema = z.object({ imap: endpointSchema, smtp: endpointSchema }).strict()
export type MailServers = z.infer<typeof serversSchema>

function preset(name: string, imap: string, smtp: string, starttls = false): { name: string; servers: MailServers } {
  return { name, servers: {
    imap: { host: imap, port: 993, security: 'tls' },
    smtp: { host: smtp, port: starttls ? 587 : 465, security: starttls ? 'starttls' : 'tls' },
  } }
}

const qq = preset('QQ 邮箱', 'imap.qq.com', 'smtp.qq.com')
const gmail = preset('Gmail', 'imap.gmail.com', 'smtp.gmail.com')
const icloud = preset('iCloud', 'imap.mail.me.com', 'smtp.mail.me.com', true)
const presets: ReadonlyMap<string, ReturnType<typeof preset>> = new Map([
  ['qq.com', qq], ['foxmail.com', qq],
  ['163.com', preset('网易 163', 'imap.163.com', 'smtp.163.com')],
  ['126.com', preset('网易 126', 'imap.126.com', 'smtp.126.com')],
  ['gmail.com', gmail], ['googlemail.com', gmail],
  ['icloud.com', icloud], ['me.com', icloud], ['mac.com', icloud],
])

function domain(email: string): string {
  return email.slice(email.lastIndexOf('@') + 1).toLowerCase()
}

export function mailServerPreset(email: string): ReturnType<typeof preset> | undefined {
  const address = email.trim()
  return address.includes('@') ? presets.get(domain(address)) : undefined
}

export const mailAssistantCredentialsSchema = z.object({
  email: z.string().trim().pipe(mailAddressSchema).transform(email => {
    const at = email.lastIndexOf('@')
    return `${email.slice(0, at)}@${domain(email)}`
  }),
  authorizationCode: z.string().trim().min(1).max(256).regex(/^[^\p{Cc}]+$/u),
  servers: serversSchema.optional(),
}).strict().refine(value => value.servers !== undefined || mailServerPreset(value.email) !== undefined, { path: ['servers'] })
  .transform(value => {
    const authorizationCode = mailServerPreset(value.email) === gmail ? value.authorizationCode.replaceAll(' ', '') : value.authorizationCode
    return { ...value, authorizationCode }
  })
export type MailAssistantCredentials = z.infer<typeof mailAssistantCredentialsSchema>
