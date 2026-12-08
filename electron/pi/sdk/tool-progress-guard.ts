import { createHash } from 'node:crypto'

export const TOOL_RESULT_UNCERTAIN = '该操作可能已经执行，结果尚未确认。请先核实回执，不要自动重试。'

export function toolOperationKey(name: string, input: unknown): string {
  const normalized = JSON.stringify([name, input], (_key, value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
  })
  return createHash('sha256').update(normalized).digest('hex')
}

/** Only batches with no successful or potentially recoverable operation count. */
export class ToolProgressGuard {
  private previous?: string
  reset(): void { this.previous = undefined }
  observe(batch: readonly (string | undefined)[]): boolean {
    const key = batch.length && batch.every(Boolean) ? [...new Set(batch)].sort().join(':') : undefined
    const stalled = key !== undefined && this.previous === key
    this.previous = key
    return stalled
  }
}

/** A host-bound connector session; scheduled runs retain their own durable receipts. */
export class UncertainToolWrites {
  private readonly pending = new Set<string>()
  private readonly uncertain = new Set<string>()

  isBlocked(key: string): boolean { return this.pending.has(key) || this.uncertain.has(key) }

  async run<T>(key: string, blocked: () => T, invoke: () => Promise<T>, isUncertain: (result: T) => boolean): Promise<T> {
    if (this.isBlocked(key)) return blocked()
    this.pending.add(key)
    try {
      const result = await invoke()
      if (isUncertain(result)) this.uncertain.add(key)
      return result
    } catch (error) {
      this.uncertain.add(key)
      throw error
    } finally { this.pending.delete(key) }
  }
}
