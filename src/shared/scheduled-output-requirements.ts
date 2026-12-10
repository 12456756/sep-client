import { z } from 'zod'

const id = z.string().regex(/^[A-Za-z0-9_-]{1,160}$/)
const literal = z.string().trim().min(1).max(160).regex(/^[^\p{Cc}\p{Bidi_Control}]+$/u)
const target = { nodeId: id, deliverableId: id, value: literal }

export const scheduledOutputRequirementSchema = z.discriminatedUnion('kind', [
  z.object({ ...target, kind: z.literal('text-contains') }).strict(),
  z.object({ ...target, kind: z.literal('xlsx-sheet') }).strict(),
  z.object({ ...target, kind: z.literal('xlsx-header'), sheet: literal.max(31).optional() }).strict(),
])

export const MAX_SCHEDULED_OUTPUT_REQUIREMENTS = 12
export const scheduledOutputRequirementsSchema = z.array(scheduledOutputRequirementSchema).max(MAX_SCHEDULED_OUTPUT_REQUIREMENTS)
export type ScheduledOutputRequirement = z.infer<typeof scheduledOutputRequirementSchema>

export const scheduledFollowupSchema = z.object({ taskId: id, definitionId: id, occurrenceId: id }).strict()
export type ScheduledFollowup = z.infer<typeof scheduledFollowupSchema>

export const applyScheduledOutputRequirementsSchema = z.object({
  conversationTaskId: id,
  expectedRevision: z.number().int().positive(),
  expectedRequirementsRevision: z.number().int().nonnegative(),
  requirements: scheduledOutputRequirementsSchema,
}).strict()
export type ApplyScheduledOutputRequirements = z.infer<typeof applyScheduledOutputRequirementsSchema>

const textFormats = new Set(['md', 'txt', 'csv', 'json', 'html', 'tsv'])

export function supportsScheduledOutputRequirement(kind: ScheduledOutputRequirement['kind'], format: string): boolean {
  const normalized = format.toLowerCase()
  return kind === 'text-contains' ? textFormats.has(normalized) : normalized === 'xlsx'
}
