import {
  accountEmailChangeInput, accountNameInput, accountPasswordInput,
  type AccountProfile,
} from '../../../src/shared/account-settings-contracts'
import { logger } from '../../common/logger'
import { AuthenticationRequiredError } from '../../common/platform/authentication-required-error'
import { forgetRememberedAccount } from '../../common/platform/credential-vault'
import {
  AuthApiError, changeAccountPassword, getAccountProfile,
  requestAccountEmailChange, requestAccountEmailVerification, updateAccountName,
} from '../../common/platform/platform-api'
import { appError } from '../../errors/app-error'
import { INVOKE_CHANNELS } from '../channels'
import type { RequestContext } from '../request-context'
import { NO_INPUT, route } from '../router'

const trusted = { trustedMainFrame: true } as const
const log = logger.child('account-settings')

function forgetOldLogin(email: string): boolean {
  try {
    forgetRememberedAccount(email)
    return true
  } catch {
    log.warn('failed to clear obsolete remembered login')
    return false
  }
}

function syncProfile(ctx: RequestContext, profile: AccountProfile): void {
  const session = ctx.backend.authSession
  const meta = session.getMeta()
  if (!meta || meta.memberId !== profile.id) throw new AuthenticationRequiredError()
  if (meta.email && meta.email.toLowerCase() !== profile.email.toLowerCase() && !forgetOldLogin(meta.email)) return
  try { session.updateProfileMeta(profile) }
  catch { log.warn('failed to save updated account metadata') }
}

function withAccountAuth<T, R>(
  request: (input: T, token: string) => Promise<R>,
  after?: (ctx: RequestContext, data: R) => unknown,
): (ctx: RequestContext, input: T) => Promise<{ success: true; data: R }> {
  return async (ctx, input) => {
    const session = ctx.backend.authSession
    const revision = session.getSessionRevision()
    const assertSameSession = () => {
      if (revision !== session.getSessionRevision()) throw new AuthenticationRequiredError()
    }
    try {
      const token = await session.getValidAccessToken()
      assertSameSession()
      const data = await request(input, token)
      assertSameSession()
      after?.(ctx, data)
      return { success: true, data }
    } catch (error) {
      if (revision === session.getSessionRevision() && (error instanceof AuthenticationRequiredError ||
          error instanceof AuthApiError && error.isUnauthorized)) ctx.backend.invalidateAuthentication()
      throw error
    }
  }
}

async function checkCurrentPassword<T>(request: () => Promise<T>, token: string): Promise<T> {
  try { return await request() }
  catch (error) {
    if (!(error instanceof AuthApiError && error.isUnauthorized)) throw error
    // The same 401 is used for a wrong current password and an invalid session.
    // Probe with a read that doesn't validate a password; never replay the write.
    await getAccountProfile(token)
    throw appError('INVALID_CREDENTIALS', { message: '当前密码不正确' })
  }
}

export const accountSettingsRoutes = [
  route(INVOKE_CHANNELS.ACCOUNT_GET, NO_INPUT, withAccountAuth((_input, token) => getAccountProfile(token), syncProfile), trusted),
  route(INVOKE_CHANNELS.ACCOUNT_UPDATE_NAME, accountNameInput, withAccountAuth(updateAccountName, syncProfile),
    { ...trusted, invalidMessage: '请输入 1 至 50 个字符的姓名。' }),
  route(INVOKE_CHANNELS.ACCOUNT_VERIFY_EMAIL, NO_INPUT, withAccountAuth((_input, token) => requestAccountEmailVerification(token)), trusted),
  route(INVOKE_CHANNELS.ACCOUNT_CHANGE_EMAIL, accountEmailChangeInput, withAccountAuth((input, token) =>
    checkCurrentPassword(() => requestAccountEmailChange(input, token), token)), { ...trusted, invalidMessage: '请输入有效的新邮箱。' }),
  route(INVOKE_CHANNELS.ACCOUNT_CHANGE_PASSWORD, accountPasswordInput, withAccountAuth((input, token) =>
    checkCurrentPassword(() => changeAccountPassword(input, token), token), (ctx, data) => {
    const email = ctx.backend.authSession.getMeta()?.email
    if (email && !forgetOldLogin(email)) data.message += '；未能清除本机保存的旧密码，请在登录页移除该账号。'
  }), { ...trusted, invalidMessage: '请输入当前密码，新密码至少 8 位。' }),
]
