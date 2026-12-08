import { NATIVE_EXECUTION_FIXTURE_OPERATIONS, type NativeExecutionFixture, type NativeExecutionFixtureRunner } from '../domain/native-execution-fixture'
import type { ToolPolicy } from '../../pi-extension/guard'

export function bindConversationNativeFixture(options: {
  runner: NativeExecutionFixtureRunner
  policy: ToolPolicy
  taskId: string
  runId: string
  workspaceDir: string
  externalTarget?: string
  workspaceTarget?: string
  signal: AbortSignal
  assertCurrent: () => void
  approveWrite: (location: 'workspace' | 'external', target: string, signal: AbortSignal) => Promise<boolean>
}): NativeExecutionFixture {
  const { policy } = options
  const readAllowed = policy.allowedTools.includes('read')
  const access = policy.preset === 'read-only' ? 'read-only' : policy.fileAccess === 'local' ? 'full-local' : 'workspace'
  const unsupported = !policy.fileAccess || policy.unattended || policy.allowedPaths.length > 0 || policy.deniedPaths.length > 0
  let pending = false
  return async (input, toolSignal) => {
    const operation = NATIVE_EXECUTION_FIXTURE_OPERATIONS.find(operation => operation === input)
    if (!operation) throw new Error('Invalid native execution fixture operation.')
    const signal = toolSignal ? AbortSignal.any([options.signal, toolSignal]) : options.signal
    const assertCurrent = () => {
      signal.throwIfAborted()
      options.assertCurrent()
    }
    assertCurrent()
    if (unsupported || (operation === 'read' && !readAllowed)) {
      throw new Error('Native execution fixture is denied by the current file policy.')
    }
    const externalTarget = operation === 'write-external' ? options.externalTarget : undefined
    if (operation === 'write-external' && !externalTarget) throw new Error('No fixed target for external write.')
    if (pending) throw new Error('A native execution fixture call is already pending.')
    pending = true
    try {
      let executionAccess: Parameters<NativeExecutionFixtureRunner>[0]['access'] = access
      if (operation !== 'read' && (access === 'read-only' || (externalTarget && access === 'workspace'))) {
        const location = operation === 'write-external' ? 'external' : 'workspace'
        const target = location === 'external' ? externalTarget : options.workspaceTarget
        if (!target) throw new Error('No fixed target for approved fixture write.')
        if (!await options.approveWrite(location, target, signal)) {
          assertCurrent()
          throw new Error('Fixture write was not approved for this call.')
        }
        executionAccess = location === 'external' ? 'approved-external' : 'approved-workspace'
      }
      assertCurrent()
      await options.runner({ taskId: options.taskId, runId: options.runId, workspaceDir: options.workspaceDir,
        operation, externalTarget, access: executionAccess, signal })
      assertCurrent()
    } finally {
      pending = false
    }
  }
}
