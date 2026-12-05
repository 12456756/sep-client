import { z } from 'zod'

export const accountNameInput = z.object({ name: z.string().trim().min(1).max(50) }).strict()
export const accountProfileSchema = z.object({
  id: z.string(),
  name: z.string().nullable(),
  email: z.string().email(),
  emailVerifiedAt: z.string().datetime().nullable(),
  role: z.string(),
})
export const accountEmailChangeInput = z.object({
  newEmail: z.string().trim().toLowerCase().email().max(254),
  currentPassword: z.string().min(1).optional(),
}).strict()
export const accountPasswordInput = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(8),
}).strict()
export const accountMessageSchema = z.object({ message: z.string() })
export const accountPasswordResultSchema = accountMessageSchema.extend({
  computePasswordSync: z.enum(['SYNCED', 'PENDING', 'NOT_REQUIRED']),
})

export type AccountProfile = z.infer<typeof accountProfileSchema>
export type AccountNameInput = z.infer<typeof accountNameInput>
export type AccountEmailChangeInput = z.infer<typeof accountEmailChangeInput>
export type AccountPasswordInput = z.infer<typeof accountPasswordInput>
export type AccountPasswordResult = z.infer<typeof accountPasswordResultSchema>
export type AccountMessage = z.infer<typeof accountMessageSchema>
