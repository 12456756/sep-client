import { z } from 'zod'

export const windowsWechatShareStatusSchema = z.object({
  status: z.enum(['enabled', 'disabled', 'unavailable', 'external', 'repair', 'update', 'busy', 'error', 'untrusted', 'conflict']),
  installed: z.boolean(),
  certificateAvailable: z.boolean(),
  localSigning: z.literal(true).optional(),
  message: z.string().min(1).max(240),
  packageVersion: z.string().max(32).optional(),
}).strict()
export type WindowsWechatShareStatus = z.infer<typeof windowsWechatShareStatusSchema>
