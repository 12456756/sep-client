import * as assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { compileFunction } from 'node:vm'
import * as ts from 'typescript'
import { z } from 'zod'
import * as contracts from '../../src/shared/account-settings-contracts'
import { appError } from '../errors/app-error'
import { AuthenticationRequiredError } from '../common/platform/authentication-required-error'
import * as platform from '../common/platform/platform-api'
import { INVOKE_CHANNELS as C } from './channels'

const source = readFileSync(new URL('./routes/account-settings.ts', import.meta.url), 'utf8')
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText

interface TestRoute {
  schema: z.ZodType
  options: { trustedMainFrame: boolean }
  handle(ctx: unknown, input: unknown): Promise<{ success: true; data: unknown }>
}

const profile = { id: 'user-1', email: 'new@example.test', emailVerifiedAt: null, name: '测试用户', role: 'USER' }
const message = { message: '已发送' }
const passwordInput = { currentPassword: 'old-password', newPassword: 'new-password' }

function setup() {
  const routes = new Map<string, TestRoute>()
  const forgotten: string[] = []
  const stored: contracts.AccountProfile[] = []
  let revision = 1
  let invalidations = 0
  const module = { exports: {} }
  const dependencies: Record<string, unknown> = {
    '../../../src/shared/account-settings-contracts': contracts,
    '../../common/logger': { logger: { child: () => ({ warn() {} }) } },
    '../../common/platform/authentication-required-error': { AuthenticationRequiredError },
    '../../common/platform/credential-vault': { forgetRememberedAccount: (email: string) => forgotten.push(email) },
    '../../common/platform/platform-api': platform,
    '../../errors/app-error': { appError },
    '../channels': { INVOKE_CHANNELS: C },
    '../router': { NO_INPUT: z.undefined(), route: (channel: string, schema: z.ZodType, handle: TestRoute['handle'], options: TestRoute['options']) => routes.set(channel, { schema, handle, options }) },
  }
  compileFunction(compiled, ['require', 'exports', 'module'])((id: string) => {
    assert.ok(Object.hasOwn(dependencies, id), id)
    return dependencies[id]
  }, module.exports, module)
  const ctx = { backend: { authSession: {
    getSessionRevision: () => revision,
    getValidAccessToken: async () => 'fixture-access-token',
    getMeta: () => ({ memberId: 'user-1', email: 'old@example.test' }),
    updateProfileMeta: (data: contracts.AccountProfile) => stored.push(data),
  }, invalidateAuthentication: () => { invalidations++ } } }
  return { routes, forgotten, stored, switchSession: () => { revision++ }, invalidations: () => invalidations,
    invoke: (channel: string, input?: unknown) => {
      const route = routes.get(channel)
      assert.ok(route?.options.trustedMainFrame)
      return route.handle(ctx, route.schema.parse(input))
    },
  }
}

test('account IPC uses SEP self-service endpoints; sends only allowed fields and reads the authoritative result', async t => {
  const app = setup()
  const cases = [
    [C.ACCOUNT_GET, undefined, 'GET', '/users/me', undefined, profile],
    [C.ACCOUNT_UPDATE_NAME, { name: ' 测试用户 ' }, 'PATCH', '/users/me', { name: '测试用户' }, profile],
    [C.ACCOUNT_VERIFY_EMAIL, undefined, 'POST', '/auth/email/verification/request', {}, message],
    [C.ACCOUNT_CHANGE_EMAIL, { newEmail: ' New@Example.Test ' }, 'POST', '/auth/email/change/request', { newEmail: 'new@example.test' }, message],
    [C.ACCOUNT_CHANGE_PASSWORD, passwordInput, 'POST', '/auth/password/change', passwordInput, { ...message, computePasswordSync: 'PENDING' }],
  ] as const
  const mock = t.mock.method(globalThis, 'fetch', async () => new Response(null))
  for (const [channel, input, method, path, body, result] of cases) {
    mock.mock.mockImplementationOnce((url, init) => {
      assert.equal(typeof url, 'string')
      assert.ok(typeof url === 'string' && init)
      assert.ok(new URL(url).pathname.endsWith(`/api${path}`), url)
      assert.equal(init.method ?? 'GET', method)
      assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer fixture-access-token')
      assert.equal(init.body, body === undefined ? undefined : JSON.stringify(body))
      if (method !== 'GET') assert.equal(init.redirect, 'error')
      return Promise.resolve(Response.json(result))
    })
    assert.deepEqual(await app.invoke(channel, input), { success: true, data: result })
    if (channel === C.ACCOUNT_CHANGE_EMAIL) assert.equal(app.stored.length, 2, 'requesting email change does not update profile')
  }
  assert.equal(mock.mock.callCount(), cases.length)
  assert.equal(app.stored[0].email, profile.email)
  assert.ok(app.forgotten.includes('old@example.test'))
})

test('wrong password keeps an active session; a revoked login still triggers cleanup', async t => {
  const app = setup()
  const deny = (message: string) => Response.json({ message }, { status: 401 })
  const fetch = t.mock.method(globalThis, 'fetch', async () => deny('Unauthorized'))
  fetch.mock.mockImplementationOnce(async () => deny('当前密码不正确'))
  fetch.mock.mockImplementationOnce(async () => Response.json(profile), 1)
  await assert.rejects(app.invoke(C.ACCOUNT_CHANGE_PASSWORD, passwordInput), { code: 'INVALID_CREDENTIALS' })
  assert.equal(app.invalidations(), 0)
  await assert.rejects(app.invoke(C.ACCOUNT_CHANGE_PASSWORD, passwordInput), platform.AuthApiError)
  assert.equal(app.invalidations(), 1)
  assert.equal(fetch.mock.callCount(), 4, 'one write and one auth probe per attempt')
  assert.deepEqual(app.forgotten, [])
})

test('reject invalid inputs, invalid platform receipts, and in-flight responses from a prior login', async t => {
  const app = setup()
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ ...profile, emailVerifiedAt: true }))
  assert.throws(() => app.invoke(C.ACCOUNT_UPDATE_NAME, { name: '   ' }), z.ZodError)
  assert.throws(() => app.invoke(C.ACCOUNT_UPDATE_NAME, { name: '好', role: 'ADMIN' }), z.ZodError)
  assert.equal(fetch.mock.callCount(), 0)
  await assert.rejects(app.invoke(C.ACCOUNT_GET), z.ZodError)
  fetch.mock.mockImplementationOnce(async () => { app.switchSession(); return Response.json(profile) }, 1)
  await assert.rejects(app.invoke(C.ACCOUNT_UPDATE_NAME, { name: '测试用户' }), AuthenticationRequiredError)
  assert.equal(app.invalidations(), 0)
  assert.deepEqual(app.stored, [])
  assert.deepEqual(app.forgotten, [])
})

test('mutating account requests are not retried after a platform rate limit', async t => {
  const app = setup()
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ message: 'Too many requests' }, { status: 429, headers: { 'Retry-After': '1' } }))
  await assert.rejects(app.invoke(C.ACCOUNT_VERIFY_EMAIL), { statusCode: 429 })
  assert.equal(fetch.mock.callCount(), 1)
})
