import { z } from 'zod'

export const windowsWechatShareStatusSchema = z.object({
  status: z.enum(['enabled', 'disabled', 'unavailable', 'repair', 'update', 'busy', 'error', 'untrusted', 'conflict']),
  installed: z.boolean(),
  certificateAvailable: z.boolean(),
  message: z.string().min(1).max(240),
  packageVersion: z.string().max(32).optional(),
}).strict()
export type WindowsWechatShareStatus = z.infer<typeof windowsWechatShareStatusSchema>
