import * as assert from 'node:assert/strict'
import { test } from 'node:test'
import { DELETE_SCHEDULED_TASK_TOOL, UPDATE_SCHEDULED_TASK_TOOL } from '../../src/shared/scheduled-management'
import { OFFICE_TOOL_NAME } from '../../src/shared/tool-approval'
import { wechatToolApprovalMessage, type WechatToolApproval } from './wechat-approval-message'

const task = { id: 'private-id', title: '每日简报', timezone: 'Asia/Shanghai', enabled: true, nextRunAt: 1796352360000 }
const firstRunAt = Date.parse('2026-12-07T02:00:00Z')

test('schedule edits combine readable dates, recurrence, delivery, and the full replacement goal', () => {
  const message = wechatToolApprovalMessage({ toolName: UPDATE_SCHEDULED_TASK_TOOL, registeredTool: true,
    input: { ...task, newTitle: '工作简报', newGoal: '整理最新进展\n将摘要发送到绑定微信。', delivery: '发送到绑定微信：任务摘要或通知',
      newTime: { firstRunAt, recurrence: { frequency: 'cron', interval: 1, expression: '0 10 * * 1-5', preset: 'custom' } } } })
  assert.match(message!, /当前下次执行：2026年12月4日 10:46（北京时间）。/u)
  assert.match(message!, /更新后下次执行：2026年12月7日 10:00（北京时间）。\n重复规则：周一至周五 10:00。/u)
  assert.match(message!, /新名称：工作简报/u)
  assert.match(message!, /投递：发送到绑定微信：任务摘要或通知/u)
  assert.match(message!, /新工作目标：\n整理最新进展\n将摘要发送到绑定微信。$/u)
  assert.doesNotMatch(message!, /private-id|firstRunAt|Asia\/Shanghai|0 10 \* \*/u)
})

test('reviewable non-schedule approvals use plain text and do not disclose raw inputs', () => {
  const rawInput = { diagnostic: 'private-input' }
  assert.equal(wechatToolApprovalMessage({ toolName: 'dingtalk_execute', registeredTool: true, input: rawInput,
    summary: { kind: 'dingtalk-message', targetType: 'group', target: '项目组', body: '已完成。\r\nBearer private-token' } }),
  '发送钉钉消息？\n目标群：项目组\n\n正文：\n已完成。\nBearer [redacted]')
  assert.match(wechatToolApprovalMessage({ toolName: OFFICE_TOOL_NAME, registeredTool: true, input: rawInput,
    summary: { kind: 'office', operation: 'edit', files: ['简报.docx'], additionalFiles: false } })!, /修改 「简报.docx」/u)
  assert.equal(wechatToolApprovalMessage({ toolName: 'mcp__playwright__browser_navigate', registeredTool: true, input: rawInput,
    summary: { kind: 'browser-navigate', origin: 'https://example.test' } }), '允许打开网页？目标站点：https://example.test')
  assert.equal(wechatToolApprovalMessage({ toolName: 'file_edit_once', input: { path: 'notes.md', before: null, after: '' } }),
    '创建文件：notes.md\n新内容：\n（空）')
})

test('unknown, malformed or mismatched approval inputs never fall back to raw JSON', () => {
  const requests: WechatToolApproval[] = [
    { toolName: 'unknown', registeredTool: true, input: { label: '同意', message: '允许未知操作？', secret: 'private' } },
    { toolName: 'unknown', registeredTool: true, input: { label: '同意', message: '允许未知操作？' } },
    { toolName: UPDATE_SCHEDULED_TASK_TOOL, registeredTool: true, input: task },
    { toolName: DELETE_SCHEDULED_TASK_TOOL, registeredTool: true, input: { ...task, nextRunAt: Number.MAX_SAFE_INTEGER } },
    { toolName: DELETE_SCHEDULED_TASK_TOOL, input: task },
    { toolName: 'mcp__playwright__browser_navigate', registeredTool: true, input: {}, summary: { kind: 'browser-navigate' } },
    { toolName: 'mcp__playwright__browser_click', registeredTool: true, input: {}, summary: { kind: 'office', operation: 'edit', files: ['doc.txt'], additionalFiles: false } },
    { toolName: 'file_edit_once', input: { path: 'notes.md', before: 'local-only', after: {} } },
  ]
  for (const request of requests) assert.equal(wechatToolApprovalMessage(request), undefined)
})
