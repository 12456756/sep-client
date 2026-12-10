import { safeApiDiagnostic } from '../common/platform/api-diagnostic'
import type { ApiDiagnostic } from '../../src/shared/api-diagnostic'
import { RUNTIME_FAILURE_MESSAGES, type RuntimeFailureCode } from '../../src/shared/runtime-feedback'

function gatewaySpecificCode(diagnostic: ApiDiagnostic): RuntimeFailureCode | undefined {
  const code = typeof diagnostic.code === 'string' ? diagnostic.code.toUpperCase() : ''
  const reason = diagnostic.message ?? ''
  if (diagnostic.httpStatus === 409 && code === 'COMPUTE_BILL_OUTSTANDING') return 'COMPUTE_BILL_OUTSTANDING'
  if (code === 'UPSTREAM_INCOMPLETE_STREAM') return 'MODEL_RESPONSE_INTERRUPTED'
  if (code === 'UPSTREAM_INVALID_COMPLETION') return 'MODEL_INVALID_COMPLETION'
  if (diagnostic.source === 'upstream' || diagnostic.httpStatus === 200) {
    if (['INVALID_API_KEY', 'AUTHENTICATION_ERROR'].includes(code) || /\binvalid (?:provider )?api key\b/i.test(reason)) return 'MODEL_PROVIDER_AUTH_FAILED'
  }
  if (diagnostic.httpStatus === 429 || diagnostic.httpStatus === 402 || diagnostic.httpStatus === 200 || diagnostic.computeStatus === 429 || diagnostic.computeStatus === 402) {
    if (/(?:^|_)(?:INSUFFICIENT_FUNDS|INSUFFICIENT_BALANCE|BALANCE_INSUFFICIENT|BALANCE_EXHAUSTED|PAYMENT_REQUIRED)$/.test(code) || /\b(?:insufficient (?:funds|balance)|balance (?:is )?insufficient)\b|余额不足/.test(reason.toLowerCase())) return 'MODEL_INSUFFICIENT_FUNDS'
    if (/(?:^|_)(?:INSUFFICIENT_QUOTA|QUOTA_EXCEEDED|QUOTA_EXHAUSTED|QUOTA_INSUFFICIENT)$/.test(code) || /\b(?:insufficient quota|quota (?:has been )?(?:exceeded|exhausted))\b|额度不足/i.test(reason)) return 'MODEL_QUOTA_EXCEEDED'
    if (/CONCURRENC(?:Y|E).*LIMIT|TOO_MANY_CONCURRENT/.test(code) || /\b(?:concurrency limit|too many concurrent)\b|并发(?:数)?(?:已达|超出|上限)/i.test(reason)) return 'MODEL_CONCURRENCY_LIMIT'
  }
  return undefined
}

/** Recognize request rejection even when a proxy wraps the provider's 400 in 502/503. */
export function gatewayInvalidRequest(diagnostic: ApiDiagnostic): boolean {
  // Context overflow has its own SDK recovery: compact, then send a smaller request.
  if (diagnostic.code === 'context_length_exceeded'
    || /maximum context length|context[_ ](?:length|window)[_ ](?:exceeded|overflow)|prompt is too long/i.test(diagnostic.message ?? '')) return false
  const invalid = (value: unknown, depth = 0): boolean => {
    if (depth > 16) return false
    if (typeof value === 'string') {
      if (/\binvalid_request_error\b|\binvalid[_ ](?:json[_ ]|tool[_ ])?schema\b|\b(?:json|tool)[ _]schema[ _](?:validation[ _](?:failed|error)|(?:is[ _])?invalid)\b|模型请求参数无效：/i.test(value)) return true
      try { return invalid(JSON.parse(value), depth + 1) } catch { return false }
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false
    const item = value as Record<string, unknown>
    return ['type', 'code', 'message', 'error', 'body', 'response', 'cause', 'detail'].some(key => invalid(item[key], depth + 1))
  }
  return diagnostic.httpStatus === 400 || diagnostic.httpStatus === 422
    || diagnostic.computeStatus === 400 || diagnostic.computeStatus === 422
    || invalid(diagnostic.code) || invalid(diagnostic.message) || invalid(diagnostic.body)
}

export function gatewayInvalidRequestMessage(diagnostic: ApiDiagnostic): string {
  const reason = safeApiDiagnostic(diagnostic)?.message || '工具 JSON Schema 或请求参数校验失败'
  return reason.startsWith('模型请求参数无效：') ? reason : `模型请求参数无效：${reason}`
}

export function gatewayDisallowsRetry(diagnostic: ApiDiagnostic): boolean {
  const code = gatewaySpecificCode(diagnostic)
  return gatewayInvalidRequest(diagnostic) || diagnostic.retryable === false || diagnostic.code === 'GATEWAY_AUTH_RATE_LIMIT_EXCEEDED'
    || code === 'MODEL_QUOTA_EXCEEDED' || code === 'MODEL_INSUFFICIENT_FUNDS' || code === 'MODEL_PROVIDER_AUTH_FAILED'
}

export function gatewayFailureMessage(diagnostic: ApiDiagnostic): string {
  if (diagnostic.code === 'GATEWAY_AUTH_RATE_LIMIT_EXCEEDED') return '雇佣令牌认证失败次数过多，请恢复有效授权后再试。'
  const specific = gatewaySpecificCode(diagnostic)
  if (specific) return RUNTIME_FAILURE_MESSAGES[specific]
  if (gatewayInvalidRequest(diagnostic)) return gatewayInvalidRequestMessage(diagnostic)
  const status = diagnostic.httpStatus
  if (status === 401 && diagnostic.source !== 'upstream') return RUNTIME_FAILURE_MESSAGES.AUTH_REQUIRED
  if (status === 403) return RUNTIME_FAILURE_MESSAGES.REQUEST_DENIED
  if (status === 429 || diagnostic.computeStatus === 429) return RUNTIME_FAILURE_MESSAGES.RATE_LIMITED
  if (status === 408 || status === 504) return RUNTIME_FAILURE_MESSAGES.MODEL_TIMEOUT
  return RUNTIME_FAILURE_MESSAGES.SERVICE_UNAVAILABLE
}

/** The provider SDK needs its own error shape; retain raw evidence separately. */
export function gatewaySdkErrorBody(diagnostic: ApiDiagnostic): { error: { message: string } } {
  // Pi uses provider reasons to recognize context overflow and recover via compaction.
  // Known gateway failures use canonical copy that survives SDK formatting.
  const message = diagnostic.httpStatus === 401 || gatewaySpecificCode(diagnostic) || gatewayInvalidRequest(diagnostic)
    ? gatewayFailureMessage(diagnostic) : diagnostic.message || gatewayFailureMessage(diagnostic)
  return { error: { message } }
}
