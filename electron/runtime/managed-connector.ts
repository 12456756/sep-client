import type { ConnectorState, QQMailCredentials } from '../../src/shared/connectors'
import type { TaskOwnerScope } from '../data/scope-path'
import type { ConnectorDependencyPort, DependencyProgress } from '../domain/connector-dependencies'
import type { ConnectorBinding, ConnectorRuntimePort, LocalConnectorAuthorization } from '../domain/connectors'
import { ConnectorInputError } from '../domain/connectors'

const key = (scope: TaskOwnerScope): string => JSON.stringify([scope.enterpriseId, scope.memberId])
interface Attempt { controller: AbortController; done: Promise<void>; preparing: boolean; progress?: DependencyProgress; error?: string }
interface Preparation { consumers: number; progress?: DependencyProgress }

/** Account state and tool discovery never prepare executable dependencies. */
export class ManagedConnector implements ConnectorRuntimePort {
  private readonly attempts = new Map<string, Attempt>()
  private readonly preparations = new Map<string, Preparation>()
  private lifetime = new AbortController()
  private readonly leases = new Map<string, AbortController>()
  constructor(private readonly runtime: ConnectorRuntimePort, private readonly dependency: ConnectorDependencyPort,
    private readonly currentScope: () => TaskOwnerScope | null) {}
  private current(scope: TaskOwnerScope): boolean { const current = this.currentScope(); return !!current && key(current) === key(scope) }
  async state(scope: TaskOwnerScope): Promise<ConnectorState> {
    const state = await this.runtime.state(scope)
    const attempt = this.attempts.get(key(scope))
    if (!this.current(scope)) return state
    if (attempt?.error) return { ...state, status: state.status === 'connected' ? 'connected' : 'error', error: attempt.error }
    if (attempt?.preparing) return { ...state, status: 'preparing', dependency: attempt.progress }
    const preparation = this.preparations.get(key(scope))
    return preparation ? { ...state, dependency: preparation.progress } : state
  }
  async connect(scope: TaskOwnerScope, credentials?: QQMailCredentials): Promise<void> {
    if (!this.current(scope)) throw new Error('Connector account changed')
    const owner = key(scope)
    if (this.attempts.has(owner) && !this.attempts.get(owner)?.error) return
    const attempt: Attempt = { controller: new AbortController(), done: Promise.resolve(), preparing: true }
    this.attempts.set(owner, attempt)
    const valid = (): boolean => this.current(scope) && !attempt.controller.signal.aborted && this.attempts.get(owner) === attempt
    attempt.done = (async () => {
      await this.dependency.ensure(attempt.controller.signal, progress => { if (valid()) attempt.progress = progress })
      if (!valid()) return
      attempt.preparing = false
      attempt.progress = undefined
      await this.runtime.connect(scope, credentials)
      if (valid()) this.attempts.delete(owner)
    })().catch(error => {
      if (valid()) attempt.error = attempt.preparing ? '连接器组件下载或校验失败，请检查网络和磁盘空间后重试。'
        : error instanceof ConnectorInputError ? error.message : '无法启动连接器，请检查网络和系统安全存储后重试。'
    })
  }
  async disconnect(scope: TaskOwnerScope): Promise<void> {
    const owner = key(scope)
    this.leases.get(owner)?.abort()
    this.leases.delete(owner)
    const attempt = this.attempts.get(owner)
    if (attempt) {
      attempt.controller.abort()
      this.attempts.delete(owner)
      // Canceling preparation preserves a previously authorized account.
      if (attempt.preparing) { await attempt.done; return }
      await this.runtime.disconnect(scope)
      await attempt.done
      return
    }
    await this.runtime.disconnect(scope)
  }
  async binding(scope: TaskOwnerScope, preparation?: AbortSignal): Promise<ConnectorBinding | undefined> {
    const attempt = this.attempts.get(key(scope))
    if (attempt && !attempt.error) return undefined
    const binding = await this.runtime.binding(scope, preparation)
    if (!binding) return undefined
    const owner = key(scope)
    let lease = this.leases.get(owner)
    if (!lease) { lease = new AbortController(); this.leases.set(owner, lease) }
    const signal = AbortSignal.any([this.lifetime.signal, lease.signal])
    const ensure = async (source?: AbortSignal): Promise<void> => {
      const combined = source ? AbortSignal.any([signal, source]) : signal
      if (!this.current(scope)) throw new Error('Connector account changed')
      try { await this.ensureDependency(scope, combined) }
      catch { throw new ConnectorInputError('连接器组件尚未准备完成，请检查网络后重试。') }
      combined.throwIfAborted()
      if (!this.current(scope)) throw new Error('Connector account changed')
    }
    const commandSignal = (source?: AbortSignal) => source ? AbortSignal.any([signal, source]) : signal
    const ready = async (source?: AbortSignal): Promise<AbortSignal> => {
      if (!preparation) await ensure(source)
      const combined = commandSignal(source)
      combined.throwIfAborted()
      if (!this.current(scope)) throw new Error('Connector account changed')
      return combined
    }
    if (preparation && binding.commands?.length) await ensure(preparation)
    return { ...binding, commands: binding.commands?.map(command => ({ ...command,
      reference: async (path, source) => command.reference(path, await ready(source)),
      schema: async (path, source) => command.schema(path, await ready(source)),
      execute: async (args, workspace, source, scheduled, output, files) => command.execute(args, workspace, await ready(source), scheduled, output, files),
    })) }
  }
  private async ensureDependency(scope: TaskOwnerScope, signal: AbortSignal): Promise<void> {
    const owner = key(scope)
    let preparation = this.preparations.get(owner)
    if (!preparation) { preparation = { consumers: 0 }; this.preparations.set(owner, preparation) }
    preparation.consumers++
    try {
      await this.dependency.ensure(signal, progress => {
        if (this.current(scope) && this.preparations.get(owner) === preparation) preparation!.progress = progress
      })
    } finally {
      preparation.consumers--
      if (preparation.consumers === 0 && this.preparations.get(owner) === preparation) this.preparations.delete(owner)
    }
  }
  async localAuthorization(scope: TaskOwnerScope): Promise<LocalConnectorAuthorization | undefined> { return this.runtime.localAuthorization?.(scope) }
  pendingRecovery(scope: TaskOwnerScope, remote?: boolean): Promise<unknown> | undefined { return this.runtime.pendingRecovery?.(scope, remote) }
  authorizationInvalid(scope: TaskOwnerScope, revision: string, remote?: boolean): boolean {
    return this.runtime.authorizationInvalid?.(scope, revision, remote) === true
  }
  cancel(): void {
    this.lifetime.abort(); this.lifetime = new AbortController()
    this.leases.clear()
    this.preparations.clear()
    for (const attempt of this.attempts.values()) attempt.controller.abort()
    this.attempts.clear()
    this.runtime.cancel()
  }
}
