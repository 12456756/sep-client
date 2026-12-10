/** Observe work already owned by the connector. A waiting task does not own or cancel it. */
export class ConnectorRecovery {
  private readonly active = new Map<string, Promise<unknown>>()
  pending(key: string): Promise<unknown> | undefined { return this.active.get(key) }
  async track<T>(key: string, work: () => Promise<T>): Promise<T> {
    const attempt = work()
    this.active.set(key, attempt)
    try { return await attempt }
    finally { if (this.active.get(key) === attempt) this.active.delete(key) }
  }
}
