import { z } from 'zod'
import { mailAddressSchema, mailAttachmentsSchema } from '../../src/shared/mail-assistant'
import { ConnectorInputError } from '../domain/connectors'

const safeLine = /^[^\p{Cc}\p{Bidi_Control}]+$/u
const folder = z.string().min(1).max(256).regex(safeLine).default('INBOX')
const uid = z.number().int().min(1).max(4294967295)
const validity = z.string().regex(/^[1-9][0-9]{0,19}$/)
const recipients = z.array(mailAddressSchema).min(1).max(20)
const body = z.string().min(1).max(64000)
const single = { folder, uid, uid_validity: validity }
const page = { folder, limit: z.number().int().min(1).max(50).default(20), before_uid: uid.optional(), uid_validity: validity.optional() }
const cursorValid = (v: { before_uid?: number; uid_validity?: string }): boolean => !!v.before_uid === !!v.uid_validity
export const mailCommands = {
  'attachment.inspect': z.object({ path: z.string().min(1).max(4096).regex(safeLine) }).strict(),
  'identity.whoami': z.object({}).strict(),
  'folder.list': z.object({}).strict(),
  'message.list': z.object(page).strict().refine(cursorValid),
  'message.search': z.object({ ...page, query: z.string().min(1).max(200).regex(safeLine).optional(), unread: z.boolean().optional() }).strict().refine(cursorValid),
  'message.get': z.object(single).strict(),
  'message.send': z.object({ to: recipients, cc: recipients.optional(), subject: z.string().min(1).max(300).regex(safeLine), text: body, attachments: mailAttachmentsSchema.optional() }).strict().refine(v => v.to.length + (v.cc?.length ?? 0) <= 20),
  'message.reply': z.object({ ...single, to: recipients.describe('Expected Reply-To, or From when no Reply-To exists'), text: body, attachments: mailAttachmentsSchema.optional() }).strict(),
  'message.forward': z.object({
    ...single, to: recipients.describe('Forward the original text and all attachments to these user-specified recipients'),
    text: body.optional().describe('Optional note above the forwarded message'),
  }).strict(),
} as const
export type MailRequest = { [K in keyof typeof mailCommands]: { method: K; data: z.infer<typeof mailCommands[K]> } }[keyof typeof mailCommands]

export function isMailWrite(request: MailRequest): request is Extract<MailRequest, { method: 'message.send' | 'message.reply' | 'message.forward' }> {
  return request.method === 'message.send' || request.method === 'message.reply' || request.method === 'message.forward'
}

function method(path: string): keyof typeof mailCommands {
  const value = path.replaceAll(' ', '.')
  if (!Object.hasOwn(mailCommands, value)) throw new ConnectorInputError('请通过 mail_assistant_schema 查询支持的邮件方法。')
  return value as keyof typeof mailCommands
}
export function mailSchema(path: string): string {
  if (['mail-assistant', 'identity', 'folder', 'message', 'attachment'].includes(path)) return JSON.stringify({ methods: Object.keys(mailCommands).filter(name => path === 'mail-assistant' || name.startsWith(`${path}.`)), usage: ['service', 'method', '--json', '{...}'] })
  const name = method(path)
  return JSON.stringify({ method: name, input: z.toJSONSchema(mailCommands[name]), note: 'Use UID and uid_validity from list results. Supply both before_uid and uid_validity for pagination. Sender and credentials are managed by the client.' })
}
export function mailRequest(args: string[]): MailRequest {
  if (!Array.isArray(args) || args.length !== 4 || args[2] !== '--json' || args.some(v => typeof v !== 'string' || v.length > 150000 || v.includes('\0'))) throw new ConnectorInputError('调用格式为 [服务, 方法, "--json", JSON对象]。')
  const name = method(`${args[0]}.${args[1]}`)
  let value: unknown
  try { value = JSON.parse(args[3]) } catch { throw new ConnectorInputError('请传入有效 JSON 对象。') }
  const result = mailCommands[name].safeParse(value)
  if (!result.success) throw new ConnectorInputError(`参数不符合 ${name} 契约，请先查看 mail_assistant_schema。`)
  return { method: name, data: result.data } as MailRequest
}
