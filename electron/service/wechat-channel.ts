import { setTimeout } from 'node:timers/promises'
import type { WechatInboxService } from './wechat-inbox-service'

export type WechatChannelStatus = 'online' | 'retrying' | 'rebind' | 'capacity' | 'stopped'

interface Options {
  inbox: Pick<WechatInboxService, 'step' | 'stop' | 'disconnect'>
  stopConversation(): void | Promise<void>
  wait?: (delayMs: number, signal: AbortSignal) => Promise<void>
  jitter?: () => number
  onStatus?: (status: WechatChannelStatus) => void
}

/** Owns one binding generation. Recreate after a stop or a completed rebind. */
export class WechatChannel {
  private readonly controller = new AbortController()
  private loop?: Promise<void>
  private disconnecting?: Promise<void>
  private status: WechatChannelStatus = 'stopped'

  constructor(private readonly options: Options) {}

  start(): void {
    if (!this.controller.signal.aborted && !this.loop) this.loop = this.run()
  }

  async stop(): Promise<void> {
    this.controller.abort()
    this.options.inbox.stop()
    await Promise.all([this.options.stopConversation(), this.loop, this.disconnecting])
    this.setStatus('stopped')
  }

  disconnect(): Promise<void> {
    if (this.disconnecting) return this.disconnecting
    this.controller.abort()
    // disconnect() takes the old binding's write lock; do not stop the inbox first.
    const cleared = this.options.inbox.disconnect()
    this.disconnecting = Promise.all([cleared, this.loop, this.options.stopConversation()]).then(() => { this.setStatus('stopped') })
    return this.disconnecting
  }

  private setStatus(next: WechatChannelStatus): void {
    if (this.status === next) return
    this.status = next
    try { this.options.onStatus?.(next) } catch { /* An observer cannot stop delivery. */ }
  }

  private async run(): Promise<void> {
    const signal = this.controller.signal
    let failures = 0
    const wait = this.options.wait ?? ((ms: number, s: AbortSignal) => setTimeout(ms, undefined, { signal: s }))
    while (!signal.aborted) {
      let delay = 0
      try {
        const step = await this.options.inbox.step()
        if (signal.aborted) return
        if (step === 'inactive' || step === 'rebind' || step === 'capacity') {
          await this.options.stopConversation()
          this.setStatus(step === 'inactive' ? 'stopped' : step)
          return
        }
        failures = 0
        this.setStatus('online')
        // Avoid spinning on a queued model run or an immediately empty upstream response.
        delay = step === 'waiting' ? 500 : step === 'idle' ? 250 : 0
      } catch {
        if (signal.aborted) return
        this.setStatus('retrying')
        const jitter = Math.max(0, Math.min(1, this.options.jitter?.() ?? Math.random()))
        delay = Math.min(60_000, (1 + jitter / 4) * 1000 * 2 ** Math.min(failures++, 6))
      }
      if (delay) {
        try { await wait(delay, signal) } catch {
          if (!signal.aborted) {
            this.options.inbox.stop()
            await this.options.stopConversation()
            this.setStatus('stopped')
          }
          return
        }
      }
    }
  }
}
