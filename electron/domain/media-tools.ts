import type { MediaToolName as PlatformMediaToolName } from '../../src/shared/media'
import type { ToolAuthorizationRequest } from '../../src/shared/types'
import type { EmployeeRuntimeConfig, TaskToolPolicy } from '../runtime/run-types'

export type MediaToolName = PlatformMediaToolName | 'media_replace_images'

export interface MediaJobCreated {
  kind: 'image' | 'video'
  jobId: string
  operation: 'generate' | 'edit' | 'image-to-video' | 'text-to-video' | 'video-to-video'
  localAssetIds: readonly string[]
  /** Stop waiting on these older jobs after the user approves an independent new request; keep their durable state. */
  previousUnconfirmedJobIds?: readonly string[]
}

/** Trusted task-scoped facade; generation approval happens after quote validation. */
export interface MediaHostTools {
  names: readonly MediaToolName[]
  execute(name: MediaToolName, input: unknown, signal?: AbortSignal): Promise<unknown>
}

/** Host-only grant for an active scheduled general-assistant node. */
export interface ScheduledImageRunAuthorization {
  arrangementRunId: string
  authorize(): Promise<EmployeeRuntimeConfig | null>
}

export class ScheduledImageAuthorizationError extends Error {
  constructor(cause?: unknown) {
    super('本次生图请求未提交：定时运行的模型或生图授权已失效。', { cause })
    this.name = 'ScheduledImageAuthorizationError'
  }
}

export interface MediaRunPort {
  prepareRun(input: {
    taskId: string
    runId: string
    subscriptionId: string
    employee: EmployeeRuntimeConfig
    scheduledImageAuthorization?: ScheduledImageRunAuthorization
    toolPolicy?: TaskToolPolicy
    allowImageReplacement?: boolean
    interactiveQuote?: boolean
    requestApproval: (input: Omit<ToolAuthorizationRequest, 'requestId' | 'timestamp'>) => Promise<boolean>
    /** Persist the node association before the first generation submission. */
    onJobCreated?: (job: MediaJobCreated) => Promise<void>
    recoverJobIds?: readonly string[]
  }): Promise<MediaHostTools | undefined>
  waitForRun(taskId: string, runId: string, options?: { recoverOriginal?: boolean; allowIncomplete?: boolean; continueRecovery?: boolean; signal?: AbortSignal }): Promise<void>
  stopTask(taskId: string, options?: { preserveDeferredDownloads?: boolean }): Promise<void>
  resume?(taskId: string, jobId: string): Promise<void>
}
