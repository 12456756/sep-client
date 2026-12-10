import { it } from 'node:test'
import * as assert from 'node:assert/strict'
import { readApiDiagnostic } from '../common/platform/api-diagnostic'
import { gatewayDisallowsRetry, gatewayFailureMessage, gatewaySdkErrorBody } from './gateway-response-error'
import { runtimeFeedback } from './runtime-feedback'

for (const status of [400, 422, 502, 503]) {
  for (const serialized of [false, true]) it(`rejects wrapped request errors without retry: ${status}, serialized=${serialized}`, async () => {
    const error = { type: 'invalid_request_error', message: 'Invalid JSON schema: regex lookaround is not supported.' }
    const nested = { error }
    const diagnostic = await readApiDiagnostic(new Response(JSON.stringify({ error: { code: 'UPSTREAM_ERROR',
      message: 'Upstream failed', body: serialized ? JSON.stringify(nested) : nested } }), { status }))
    assert.equal(gatewayDisallowsRetry(diagnostic), true)
  })
}

it('shows the sanitized provider reason through SDK and renderer feedback', () => {
  const diagnostic = { httpStatus: 503, message: 'Invalid JSON schema: regex lookaround is not supported. https://private.example token=private-secret' }
  const message = gatewayFailureMessage(diagnostic)
  assert.match(message, /Invalid JSON schema: regex lookaround is not supported/)
  assert.doesNotMatch(message, /private-secret|private\.example/)
  assert.equal(gatewaySdkErrorBody(diagnostic).error.message, message)
  assert.deepEqual(runtimeFeedback(new Error(`503 ${JSON.stringify({ message })}`)), { code: 'REQUEST_DENIED', message })
})

it('recognizes schema validation failures and retains transient error retries', () => {
  for (const message of ['JSON Schema validation failed', 'invalid_json_schema', 'Invalid schema for function']) {
    assert.equal(gatewayDisallowsRetry({ httpStatus: 502, message }), true)
  }
  for (const httpStatus of [408, 429, 502, 503, 504]) {
    assert.equal(gatewayDisallowsRetry({ httpStatus, message: 'Temporarily unavailable' }), false)
  }
})

it('preserves context overflow reasons for SDK compaction recovery', () => {
  const diagnostic = { httpStatus: 400, code: 'context_length_exceeded', message: 'maximum context length exceeded' }
  assert.equal(gatewayDisallowsRetry(diagnostic), false)
  assert.equal(gatewaySdkErrorBody(diagnostic).error.message, diagnostic.message)
})
