import { z } from 'zod'
import { mediaQuotePreferenceAction } from '../../../src/shared/media-quote-confirmation'
import { INVOKE_CHANNELS } from '../channels'
import { route } from '../router'

export const multimediaRoutes = [
  route(INVOKE_CHANNELS.MULTIMEDIA_GET_SETTINGS, z.object({ subscriptionId: z.string().min(1).max(128) }).strict(), async (ctx, input) => ({
    success: true, data: await ctx.employees.describeMultimedia(input.subscriptionId),
  })),
  route(INVOKE_CHANNELS.MULTIMEDIA_QUOTE_PREFERENCE, mediaQuotePreferenceAction, async (ctx, input) => ({
    success: true, data: { enabled: await ctx.backend.mediaQuoteApproval.preference(input) },
  })),
]
