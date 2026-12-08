import { createHash, randomUUID } from 'node:crypto'
import type { WechatShareOwner, WechatShareState } from '../../src/shared/attachment-contracts'
import { parseWechatTranscriptArchive, type ParsedWechatTranscript } from '../runtime/wechat-transcript-archive'

const lifetime = 120_000
const sameOwner = (a: WechatShareOwner, b: WechatShareOwner | null) => a.enterpriseId === b?.enterpriseId && a.memberId === b.memberId

/** A single, in-memory receipt. Only the first successful sign-in can claim a cold start. */
export class WechatShareInbox {
  private entry?: { state: WechatShareState; owner: WechatShareOwner | null; parsed: ParsedWechatTranscript }
  private timer?: ReturnType<typeof setTimeout>
  private generation = 0
  private firstLogin = true
  private transitioning = false
  private receiving = false
  private last?: { hash: string; expiresAt: number }
  constructor(private readonly scope: () => WechatShareOwner | null) {}

  changingWorkspace(forLogin: boolean): void {
    const keepCold = forLogin && this.firstLogin && !this.scope() && this.entry?.owner === null
    this.firstLogin = false
    this.transitioning = true
    this.generation++
    if (!keepCold) { this.clear(); this.last = undefined }
  }

  workspaceReady(): void {
    this.firstLogin = false
    this.transitioning = false
    const owner = this.scope()
    if (this.entry?.owner === null && owner) this.entry.owner = { ...owner }
  }

  async receive(cold: boolean, transfer: (consume: (bytes: Buffer, signal: AbortSignal) => Promise<boolean>) => Promise<boolean>): Promise<boolean> {
    const owner = this.scope()
    if (this.receiving || this.transitioning || (!owner && !(cold && this.firstLogin))) return false
    this.receiving = true
    const generation = this.generation
    try {
      return await transfer(async (bytes, signal) => {
        const hash = createHash('sha256').update(bytes).digest('hex')
        const parsed = await parseWechatTranscriptArchive(bytes, '微信聊天记录.txt', signal)
        const current = this.scope()
        if (signal.aborted || generation !== this.generation || (owner ? !sameOwner(owner, current) : current !== null)) return false
        const now = Date.now()
        if (this.last?.hash === hash && this.last.expiresAt > now) return true
        if (this.entry) return false
        const state = { shareId: randomUUID(), requiresOpen: !owner, expiresAt: now + lifetime }
        this.entry = { state, parsed, owner: owner ? { ...owner } : null }
        this.last = { hash, expiresAt: now + 15_000 }
        this.timer = setTimeout(() => this.clear(), lifetime)
        this.timer.unref()
        return true
      })
    } catch { return false }
    finally { this.receiving = false }
  }

  state(owner: WechatShareOwner): WechatShareState | undefined {
    if (this.entry && this.entry.state.expiresAt <= Date.now()) this.clear()
    return !this.transitioning && this.entry?.owner && sameOwner(owner, this.scope()) && sameOwner(owner, this.entry.owner) ? this.entry.state : undefined
  }

  take(owner: WechatShareOwner, shareId: string): ParsedWechatTranscript | undefined {
    if (this.state(owner)?.shareId !== shareId) return undefined
    const parsed = this.entry?.parsed
    this.clear()
    return parsed
  }

  clear(): void {
    this.generation++
    clearTimeout(this.timer)
    this.timer = undefined
    this.entry = undefined
  }
}
