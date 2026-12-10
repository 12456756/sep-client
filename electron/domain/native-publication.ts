import { createHash } from 'node:crypto'
import { z } from 'zod'

// Host-controlled journal protocol. These values neither authorize file I/O nor authenticate the publisher.
const workspacePath = z.string().refine(path => !path.split('/').some(part =>
  !part || part === '.' || part === '..' || /[\\:]/u.test(part) || part.includes('\0')))
const identity = z.object({ enterpriseId: z.string().min(1), memberId: z.string().min(1), taskId: z.string().min(1),
  runId: z.string().min(1), callId: z.string().min(1), batchId: z.string().uuid() }).strict()
export const nativePlanSchema = identity.extend({ paths: z.array(workspacePath).refine(paths => new Set(paths).size === paths.length) })
export type NativePublicationPlan = z.infer<typeof nativePlanSchema>
export const nativeOutcomesSchema = z.array(z.enum([
  'installed', 'conflict', 'restored', 'original', 'not-started',
]))
export const nativeReceiptSchema = z.object({ plan: nativePlanSchema, outcomes: nativeOutcomesSchema }).strict()
  .refine(receipt => receipt.outcomes.length === receipt.plan.paths.length)
export type NativePublicationReceipt = z.infer<typeof nativeReceiptSchema>

export const nativeJournalProofSchema = z.object({
  planDigest: z.string().regex(/^[a-f0-9]{64}$/u),
  outcomes: nativeOutcomesSchema,
}).strict()

export interface NativePublicationBinding {
  plan: NativePublicationPlan
  workspace: string
  planDigest: string
}

/** A trusted host adapter. Verify the bound native control records, never tool output or workspace contents. */
export interface NativePublicationJournal {
  readTerminal(binding: NativePublicationBinding, signal: AbortSignal): Promise<unknown>
}

export function nativePlanDigest(plan: NativePublicationPlan, workspace: string): string {
  return digest(['csep-native-plan-v1', plan.enterpriseId, plan.memberId, plan.taskId, plan.runId, plan.callId, plan.batchId, workspace, plan.paths])
}
export function nativeReceiptDigest(planDigest: string, outcomes: readonly string[]): string {
  return digest(['csep-native-receipt-v1', planDigest, outcomes])
}
function digest(value: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}
