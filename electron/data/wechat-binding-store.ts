import { wechatBindingSchema, type WechatBinding } from '../domain/wechat-inbox'
import { ConnectorStore, type ConnectorEncryption } from './connector-store'
import type { TaskOwnerScope } from './scope-path'

export class WechatBindingStore {
  private readonly secure: ConnectorStore

  constructor(userDataDir: string, encryption: ConnectorEncryption) {
    this.secure = new ConnectorStore(userDataDir, encryption, 'wechat-binding')
  }

  async read(owner: TaskOwnerScope): Promise<WechatBinding | null | undefined> {
    const raw = await this.secure.read(owner)
    if (raw == null) return raw
    const parsed = wechatBindingSchema.safeParse(raw)
    if (!parsed.success) throw new Error('Cannot read WeChat binding.')
    return parsed.data
  }

  async write(owner: TaskOwnerScope, binding: WechatBinding | null): Promise<void> {
    const parsed = wechatBindingSchema.nullable().safeParse(binding)
    if (!parsed.success) throw new Error('Invalid WeChat binding.')
    await this.secure.write(owner, parsed.data)
  }
}
