import type { EmployeeRuntimeConfig, TaskToolPolicy } from '../runtime/run-types'
import type { MediaJobCreated } from './media-tools'
import type { ConversationVideoApproval } from '../../src/shared/conversation-video-approval'

/** V0 deliberately excludes cancellation until the video host supports it. */
export type VideoToolName = 'video_from_image' | 'video_from_video' | 'video_generate' | 'video_get_job'

export type VideoGenerationApproval = (input: ConversationVideoApproval, signal: AbortSignal) => Promise<boolean>

/** Trusted task-scoped facade; the host validates authorization and quotes. */
export interface VideoHostTools {
  names: readonly VideoToolName[]
  execute(name: VideoToolName, input: unknown, signal?: AbortSignal): Promise<unknown>
}

/** Run lifecycle stays host-owned, independent of Pi sessions and IPC. */
export interface VideoRunPort {
  prepareRun(input: {
    taskId: string
    runId: string
    subscriptionId: string
    employee: EmployeeRuntimeConfig
    toolPolicy?: TaskToolPolicy
    approveGeneration?: VideoGenerationApproval
    /** Persist the node association before the first generation submission. */
    onJobCreated?: (job: MediaJobCreated) => Promise<void>
    recoverJobIds?: readonly string[]
    /** Provider cooldowns pause the conversation's active wait budget. */
    onRecoveryWait?: (jobId: string, operation: string, retryAt?: number) => void
    /** Stop the current employee turn after an external media submission failure. */
    onTerminalFailure?: (error: unknown) => void | Promise<void>
  }): Promise<VideoHostTools | undefined>
  waitForRun(taskId: string, runId: string, options?: { recoverOriginal?: boolean; signal?: AbortSignal }): Promise<void>
  diagnosticJobIds?(taskId: string, runId: string): readonly string[]
  stopTask(taskId: string): Promise<void>
  stopRun?(taskId: string, runId: string): Promise<void>
  finishRun?(taskId: string, runId: string): Promise<void>
}
