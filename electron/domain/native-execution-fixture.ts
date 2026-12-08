// Fixed operations for synthetic conversations. No code, commands or paths cross the tool boundary.
export const NATIVE_EXECUTION_FIXTURE_OPERATIONS = ['read', 'write-workspace', 'write-external'] as const
export type NativeExecutionFixtureOperation = typeof NATIVE_EXECUTION_FIXTURE_OPERATIONS[number]

export type NativeExecutionFixtureRunner = (input: {
  taskId: string
  runId: string
  workspaceDir: string
  operation: NativeExecutionFixtureOperation
  externalTarget?: string
  access: 'read-only' | 'workspace' | 'approved-workspace' | 'approved-external' | 'full-local'
  signal: AbortSignal
}) => Promise<void>

export interface NativeExecutionFixtureHost {
  run: NativeExecutionFixtureRunner
  /** A fixed synthetic Windows file selected by the test harness, never by the model. */
  externalTarget: string
  /** Optional fixed file directly inside the synthetic chat workspace. */
  workspaceTarget?: string
}

export type NativeExecutionFixture = (input: unknown, signal?: AbortSignal) => Promise<void>
