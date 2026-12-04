import { z } from 'zod'
import { scheduleManagementApprovalMessage } from '../../src/shared/schedule-approval-message'
import { toolApprovalSummaryMessage } from '../../src/shared/tool-approval'
import type { ToolAuthorizationRequest } from '../../src/shared/types'
import { redactModelTraceText } from '../common/redact'

export function wechatApprovalText(value: string): string {
  return redactModelTraceText(value.replace(/\r\n?/g, '\n'))
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, char => char === '\n' ? '\n' : `\\u{${char.codePointAt(0)!.toString(16)}}`)
}

export type WechatToolApproval = Pick<ToolAuthorizationRequest, 'toolName' | 'input' | 'registeredTool' | 'summary'>

const fileEditApproval = z.object({ path: z.string().min(1), before: z.string().nullable(), after: z.string() }).strict()

export function wechatToolApprovalMessage(request: WechatToolApproval): string | undefined {
  const { toolName, input, registeredTool } = request
  if (registeredTool) {
    const schedule = scheduleManagementApprovalMessage(toolName, input)
    if (schedule) return wechatApprovalText(schedule.message)
    const message = toolApprovalSummaryMessage(request)
    if (message) return wechatApprovalText(message)
  }
  if (toolName === 'file_edit_once') {
    const parsed = fileEditApproval.safeParse(input)
    if (!parsed.success) return undefined
    // Show the requested change, not existing local file content.
    const { path, before, after } = parsed.data
    return wechatApprovalText(`${before === null ? '创建文件' : '修改文件'}：${path}\n新内容：\n${after || '（空）'}`)
  }
  // Never ask for consent in WeChat without a reviewable description of the operation.
  return undefined
}
