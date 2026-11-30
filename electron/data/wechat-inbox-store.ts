import { wechatJournalSchema, type WechatJournal } from '../domain/wechat-inbox'
import { ConnectorStore, type ConnectorEncryption } from './connector-store'
import type { TaskOwnerScope } from './scope-path'

export class WechatInboxStore {
  private readonly secure: ConnectorStore

  constructor(userDataDir: string, encryption: ConnectorEncryption) {
    this.secure = new ConnectorStore(userDataDir, encryption, 'wechat-inbox')
  }

  async read(owner: TaskOwnerScope): Promise<WechatJournal | undefined> {
    const raw = await this.secure.read(owner)
    if (raw == null) return undefined
    const parsed = wechatJournalSchema.safeParse(raw)
    if (!parsed.success) throw new Error('Cannot read WeChat inbox state.')
    return parsed.data
  }

  async write(owner: TaskOwnerScope, journal: WechatJournal): Promise<void> {
    const parsed = wechatJournalSchema.safeParse(journal)
    if (!parsed.success) throw new Error('Invalid WeChat inbox state.')
    await this.secure.write(owner, parsed.data)
  }

  async clear(owner: TaskOwnerScope): Promise<void> {
    await this.secure.write(owner, null)
  }
}
