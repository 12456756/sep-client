import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { compileFunction } from 'node:vm'
import ts from 'typescript'
import { FeedbackController } from '../shared/feedback-controller'
import { CAD_BUILD_TOOL_NAME, NATIVE_FIXTURE_EXTERNAL_WRITE, OFFICE_TOOL_NAME, removeResolvedBrowserHandoff, removeResolvedFileApproval, removeResolvedNativeFixtureApproval, toolApprovalTimeoutMs } from '../shared/tool-approval'
import { CREATE_SCHEDULED_TASK_TOOL } from '../shared/scheduled-creation'
import { DELETE_SCHEDULED_TASK_TOOL, UPDATE_SCHEDULED_TASK_TOOL } from '../shared/scheduled-management'
import { ORIGINAL_DOCUMENT_REPLACE_TOOL, RUN_PYTHON_TOOL } from '../shared/python-tool'
import type { TaskExecutionEvent, ToolAuthorizationRequest } from '../shared/types'
import { CONVERSATION_VIDEO_SUBMIT, CONVERSATION_VIDEO_UPLOAD } from '../shared/conversation-video-approval'
import { MEDIA_QUOTE_CONFIRMATION } from '../shared/media-quote-confirmation'
import type { ToolApprovalDialog } from './ToolApprovalDialog'

type Props = Parameters<typeof ToolApprovalDialog>[0]
const require = createRequire(import.meta.url)
const filename = new URL('./ToolApprovalDialog.tsx', import.meta.url)
const compiled = ts.transpileModule(readFileSync(filename, 'utf8'), { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
} }).outputText

function mount(toolName: string, input: unknown, expiresAt: number | null = Date.now() + toolApprovalTimeoutMs({ toolName, input }), timestamp?: number,
  details?: Pick<NonNullable<Props['request']>, 'registeredTool' | 'summary'>) {
  const feedback = new FeedbackController()
  const decisions: Array<boolean | 'revise_time'> = []
  const refs: unknown[] = []
  let cursor = 0
  let effect: () => void | (() => void) = () => undefined
  const module = { exports: {} }
  compileFunction(compiled, ['require', 'module', 'exports', 'window'], { filename: filename.pathname })(
    (id: string) => {
      if (id === 'react') return {
        useRef(initial: unknown) { const index = cursor++; return refs[index] ??= { current: initial } },
        useEffect(run: typeof effect) { effect = run },
      }
      if (id === './feedback/FeedbackProvider') return { useFeedback: () => feedback }
      return require(id)
    }, module, module.exports, { setTimeout, clearTimeout })
  const Component = (module.exports as { ToolApprovalDialog: typeof ToolApprovalDialog }).ToolApprovalDialog
  const props: Props = { request: { requestId: 'request', toolName, input, expiresAt: expiresAt ?? undefined, timestamp, ...details },
    onApprove: () => decisions.push(true), onDeny: () => decisions.push(false), onReviseScheduleTime: () => decisions.push('revise_time') }
  Component(props)
  let cleanup = effect()
  return { feedback, decisions, replay() { cleanup?.(); cleanup = effect() }, cleanup() { cleanup?.(); feedback.clear() } }
}

test('the host quote dialog shows the exact estimate and waits for confirmation', async () => {
  for (const kind of ['image', 'video'] as const) {
    const details = kind === 'image' ? { count: 2 } : { durationSeconds: 5, personalCny: '0.250000' }
    const input = { kind, ...details, amount: '1.250000', currency: 'CNY' }
    const ui = mount(MEDIA_QUOTE_CONFIRMATION, input, Date.now() + 60_000, undefined, { registeredTool: true })
    try {
      const dialog = ui.feedback.getSnapshot()!
      assert.equal(dialog.title, kind === 'image' ? '确认图片生成费用？' : '确认视频生成费用？')
      assert.equal(dialog.actionLabel, '确认并生成')
      assert.match(dialog.message, /预估报价：¥1\.250000/)
      if (kind === 'video') assert.match(dialog.message, /个人钱包预计承担：¥0\.250000/)
      assert.deepEqual(ui.decisions, [])
      if (kind === 'image') await ui.feedback.accept(dialog.id)
      else ui.feedback.dismiss(dialog.id)
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.deepEqual(ui.decisions, [kind === 'image'])
    } finally { ui.cleanup() }
  }
  const stale = mount(MEDIA_QUOTE_CONFIRMATION, { kind: 'video', amount: '1.250000', currency: 'CNY' }, Date.now() - 1, undefined, { registeredTool: true })
  try {
    assert.equal(stale.feedback.getSnapshot(), null)
    assert.deepEqual(stale.decisions, [])
  } finally { stale.cleanup() }
})

test('Python asks for specific consent and shows its purpose without showing source', () => {
  const ui = mount(RUN_PYTHON_TOOL, { purpose: '汇总 CSV', code: 'PRIVATE_SOURCE' })
  try {
    const dialog = ui.feedback.getSnapshot()
    assert.equal(dialog?.tone, 'confirm')
    assert.match(dialog?.message ?? '', /文件访问仍遵循本次任务权限/)
    assert.match(dialog?.message ?? '', /汇总 CSV/)
    assert.doesNotMatch(dialog?.message ?? '', /PRIVATE_SOURCE/)
    assert.deepEqual(ui.decisions, [])
  } finally { ui.cleanup() }
})

test('managed text approval shows the exact target and contents, and can be refused', async () => {
  const path = 'C:/outside/report.txt'
  const ui = mount('file_edit_once', { path, before: 'old\ntext', after: 'new\ntext' })
  try {
    const dialog = ui.feedback.getSnapshot()!
    assert.equal(dialog.title, '允许修改文件？')
    assert.equal(dialog.cancelLabel, '拒绝')
    assert.equal(dialog.actionLabel, '仅允许本次')
    assert.deepEqual(dialog.review?.facts, [{ label: '目标文件', value: path }])
    assert.deepEqual(dialog.review?.sections.map(section => section.text), ['old\ntext', 'new\ntext'])
    ui.feedback.dismiss(dialog.id)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(ui.decisions, [false])
  } finally { ui.cleanup() }
})

test('managed creation, save as and original replacement each show their own scope', async () => {
  const path = 'C:/outside/report.txt'
  const backup = 'C:/outside/backup.txt'
  const cases = [
    { tool: 'file_edit_once', input: { path, before: null, after: '' }, title: '允许新建文件？', action: '仅允许本次', evidence: '文件尚不存在' },
    { tool: 'file_edit_once', input: { path, before: null, newFileBytes: 64 }, title: '允许新建文件？', action: '仅允许本次', evidence: '64' },
    { tool: 'file_save_as', input: { path }, title: '允许保存到指定位置？', action: '保存到此处', evidence: '仅允许本次保存' },
    { tool: ORIGINAL_DOCUMENT_REPLACE_TOOL, input: { path, backup, purpose: '修订标题', beforeBytes: 100, afterBytes: 120 },
      title: '允许替换本地原件？', action: '备份并替换', evidence: backup },
  ]
  for (const entry of cases) {
    const ui = mount(entry.tool, entry.input)
    try {
      const dialog = ui.feedback.getSnapshot()!
      assert.equal(dialog.title, entry.title)
      assert.equal(dialog.actionLabel, entry.action)
      const details = dialog.message + JSON.stringify(dialog.review ?? null)
      assert.ok(details.includes(path) && details.includes(entry.evidence))
      await ui.feedback.accept(dialog.id)
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.deepEqual(ui.decisions, [true])
    } finally { ui.cleanup() }
  }
})

test('invalid or expired write approval is denied without displaying a prompt', () => {
  const fixtures = [mount('file_edit_once', { path: 'file.txt', after: 'new' }),
    mount('file_save_as', { path: 'file.txt\nmisleading' }), mount(ORIGINAL_DOCUMENT_REPLACE_TOOL, { path: 'file.docx' }),
    mount('file_save_as', { path: 'file.txt' }, Date.now() - 1)]
  for (const ui of fixtures) {
    try { assert.equal(ui.feedback.getSnapshot(), null); assert.deepEqual(ui.decisions, [false]) }
    finally { ui.cleanup() }
  }
})

test('host cancellation closes only its file dialog and does not send another decision', async () => {
  const ui = mount('file_save_as', { path: 'file.txt' })
  const request: ToolAuthorizationRequest = { requestId: 'request', taskId: 'task', runId: 'run', subscriptionId: 'sub', toolName: 'file_save_as', input: {}, timestamp: 1 }
  const event: TaskExecutionEvent = { type: 'approval_resolved', taskId: 'task', runId: 'run', subscriptionId: 'sub', occurredAt: 2, sequence: 1,
    data: { requestId: 'request', approved: false, reason: 'run_cancelled' } }
  const adjacent = [{ ...request, taskId: 'other' }, { ...request, runId: 'other' }, { ...request, requestId: 'other' }]
  try {
    assert.deepEqual(removeResolvedFileApproval([request, ...adjacent], event), adjacent)
    assert.ok(ui.feedback.getSnapshot())
  } finally { ui.cleanup() }
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(ui.feedback.getSnapshot(), null)
  assert.deepEqual(ui.decisions, [])
})

test('workspace-external replacement displays the full fixed target and grants only this call', async () => {
  const target = 'D:\\测试资料\\' + '长目录'.repeat(90) + '\\sample.bin'
  const ui = mount(NATIVE_FIXTURE_EXTERNAL_WRITE, { operation: 'replace-existing', target }, undefined, undefined, { registeredTool: true })
  try {
    const dialog = ui.feedback.getSnapshot()!
    assert.equal(dialog.title, '允许替换工作区外的文件？')
    assert.ok(dialog.message.includes(target))
    assert.match(dialog.message, /不扩大脚本的文件访问权限/)
    assert.equal(dialog.cancelLabel, '拒绝')
    assert.equal(dialog.actionLabel, '仅允许本次')
    assert.deepEqual(ui.decisions, [])
    await ui.feedback.accept(dialog.id)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(ui.decisions, [true])
  } finally { ui.cleanup() }
})

test('workspace-external replacement rejects unregistered, malformed and expired requests', () => {
  const valid = { operation: 'replace-existing', target: 'C:\\fixture\\sample.bin' }
  const fixtures = [mount(NATIVE_FIXTURE_EXTERNAL_WRITE, valid),
    mount(NATIVE_FIXTURE_EXTERNAL_WRITE, { ...valid, target: 'sample.bin' }, undefined, undefined, { registeredTool: true }),
    mount(NATIVE_FIXTURE_EXTERNAL_WRITE, { ...valid, target: valid.target + '\n偽装' }, undefined, undefined, { registeredTool: true }),
    mount(NATIVE_FIXTURE_EXTERNAL_WRITE, { ...valid, code: 'not allowed' }, undefined, undefined, { registeredTool: true }),
    mount(NATIVE_FIXTURE_EXTERNAL_WRITE, valid, Date.now() - 1, undefined, { registeredTool: true })]
  try {
    for (const ui of fixtures) {
      assert.equal(ui.feedback.getSnapshot(), null)
      assert.deepEqual(ui.decisions, [false])
    }
  } finally { for (const ui of fixtures) ui.cleanup() }
})

test('host settlement drops only the matching external replacement request', () => {
  const timestamp = Date.now()
  const request = { requestId: 'one', taskId: 'task', runId: 'run', subscriptionId: 'employee',
    toolName: NATIVE_FIXTURE_EXTERNAL_WRITE, input: {}, timestamp }
  const other = { ...request, requestId: 'two' }
  const event = { ...request, sequence: 2, occurredAt: timestamp, type: 'approval_resolved', data: { requestId: 'one', approved: false } }
  assert.deepEqual(removeResolvedNativeFixtureApproval([request, other], { ...event, runId: 'old' }), [request, other])
  assert.deepEqual(removeResolvedNativeFixtureApproval([request, other], event), [other])
})

test('CAD approval discloses native account permissions', () => {
  const ui = mount(CAD_BUILD_TOOL_NAME, {}, Date.now() + 60_000, undefined, { registeredTool: true })
  try {
    const dialog = ui.feedback.getSnapshot()
    assert.match(dialog?.message ?? '', /当前系统账号.*读取或修改.*访问网络/)
    assert.deepEqual(ui.decisions, [])
  } finally { ui.cleanup() }
})

test('schedule approvals show the exact time change or deletion consequences before committing', async () => {
  const target = { id: 'schedule-id', title: '每日验收', timezone: 'Asia/Shanghai', enabled: true, nextRunAt: Date.parse('2026-11-25T04:00:00Z') }
  const edit = mount(UPDATE_SCHEDULED_TASK_TOOL, { ...target, newTime: { firstRunAt: Date.parse('2026-11-25T07:40:00Z'),
    recurrence: { frequency: 'cron', interval: 1, preset: 'custom', expression: '40,43,45 15 * * *' } } })
  const remove = mount(DELETE_SCHEDULED_TASK_TOOL, target)
  try {
    const change = edit.feedback.getSnapshot()!
    const deletion = remove.feedback.getSnapshot()!
    assert.match(change.message, /修改定时任务「每日验收」/)
    assert.match(change.message, /12:00/)
    assert.match(change.message, /15:40/)
    assert.match(deletion.message, /保留历史执行记录和产出文件/)
    assert.equal(change.actionLabel, '保存修改')
    assert.equal(deletion.actionLabel, '删除')
    assert.deepEqual(edit.decisions, [])
    assert.deepEqual(remove.decisions, [])
    await edit.feedback.accept(change.id)
    remove.feedback.dismiss(deletion.id)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(edit.decisions, [true])
    assert.deepEqual(remove.decisions, [false])
  } finally { edit.cleanup(); remove.cleanup() }
})

test('a content-only schedule change shows the full replacement before approval', async () => {
  const newGoal = `生成 Markdown 报告。\n${'完整要求。'.repeat(1800)}\n保留原来的数据来源。`
  const ui = mount(UPDATE_SCHEDULED_TASK_TOOL, { id: 'schedule-id', title: '每日验收', timezone: 'Asia/Shanghai', enabled: true, nextRunAt: null, newGoal })
  try {
    const dialog = ui.feedback.getSnapshot()!
    assert.match(dialog.message, /重新生成执行计划/)
    assert.ok(dialog.message.endsWith(newGoal))
    assert.equal(dialog.actionLabel, '保存修改')
    assert.deepEqual(ui.decisions, [])
    await ui.feedback.accept(dialog.id)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(ui.decisions, [true])
  } finally { ui.cleanup() }
})

test('schedule actions use the host summary and fail closed without it', async () => {
  const enabled = mount('enable_scheduled_task', { label: '启用任务', message: '启用「日报」？到达执行时间后会自动执行。' })
  const malformed = mount('pause_scheduled_task', { target: { id: 'task' } })
  try {
    const dialog = enabled.feedback.getSnapshot()!
    assert.equal(dialog.actionLabel, '启用任务')
    assert.match(dialog.message, /到达执行时间后会自动执行/)
    assert.equal(malformed.feedback.getSnapshot(), null)
    assert.deepEqual(malformed.decisions, [false])
    await enabled.feedback.accept(dialog.id)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(enabled.decisions, [true])
  } finally { enabled.cleanup(); malformed.cleanup() }
})

test('browser snapshots describe reading or saving without skipping approval', () => {
  for (const [input, message] of [
    [{}, '允许读取当前网页内容？'],
    [{ filename: 'page.yml' }, '允许读取当前网页内容并将快照保存为文件？'],
  ] as const) {
    const ui = mount('mcp__playwright__browser_snapshot', input)
    try {
      assert.equal(ui.feedback.getSnapshot()?.message, message)
      assert.equal(ui.feedback.getSnapshot()?.tone, 'confirm')
      assert.deepEqual(ui.decisions, [])
    } finally { ui.cleanup() }
  }
})

test('browser navigation approval shows only the target origin, not credentials or URL parameters', async () => {
  const ui = mount('mcp__playwright__browser_navigate', { url: 'https://user:secret@example.test:8443/private?token=secret#fragment' })
  try {
    const dialog = ui.feedback.getSnapshot()!
    assert.equal(dialog.message, '允许打开网页？目标站点：https://example.test:8443')
    assert.deepEqual(ui.decisions, [])
    ui.feedback.dismiss(dialog.id)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(ui.decisions, [false])
  } finally { ui.cleanup() }
})

test('general browser operations have specific approval copy without disguising unknown tools', () => {
  for (const name of ['browser_navigate', 'browser_navigate_back', 'browser_snapshot', 'browser_click',
    'browser_type', 'browser_fill_form', 'browser_select_option', 'browser_press_key', 'browser_tabs',
    'browser_wait_for', 'browser_handle_dialog', 'browser_close', 'browser_set_mode', 'browser_scroll',
    'browser_extract', 'browser_save_assets', 'browser_run_code']) {
    const ui = mount(`mcp__playwright__${name}`, {})
    try {
      const dialog = ui.feedback.getSnapshot()!
      assert.equal(dialog.tone, 'confirm', name)
      assert.equal(dialog.message.includes('未知工具'), name === 'browser_run_code', name)
      assert.deepEqual(ui.decisions, [])
    } finally { ui.cleanup() }
  }
})

test('registered Office edits show only the validated write targets and still require consent', async () => {
  const ui = mount(OFFICE_TOOL_NAME, { command: ['batch', 'private/source.xlsx', '--commands', 'PRIVATE_CELL_VALUE'] }, undefined, undefined,
    { registeredTool: true, summary: { kind: 'office', operation: 'batch', files: ['销售汇总-副本.xlsx'], additionalFiles: false } })
  try {
    const dialog = ui.feedback.getSnapshot()!
    assert.match(dialog.message, /批量修改.*销售汇总-副本\.xlsx.*写入/)
    assert.doesNotMatch(dialog.message, /未知工具|PRIVATE_CELL_VALUE|private|原附件不会修改/)
    assert.deepEqual(ui.decisions, [])
    await ui.feedback.accept(dialog.id)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(ui.decisions, [true])
  } finally { ui.cleanup() }
})

test('DingTalk sends have one approval showing the recipient and complete message', async () => {
  const body = '明天  9:00 开会。\n请带上材料。'
  const ui = mount('dingtalk_execute', {}, undefined, undefined, { registeredTool: true,
    summary: { kind: 'dingtalk-message', targetType: 'person', target: '张三', body } })
  try {
    const dialog = ui.feedback.getSnapshot()!
    assert.equal(dialog.message, `发送钉钉消息？\n收件人：张三\n\n正文：\n${body}`)
    assert.equal(dialog.actionLabel, '发送消息')
    assert.deepEqual(ui.decisions, [])
    await ui.feedback.accept(dialog.id)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(ui.decisions, [true])
    assert.equal(ui.feedback.getSnapshot(), null)
  } finally { ui.cleanup() }
})

test('registered tools with no usable summary keep an ordinary confirmation', async () => {
  const cases: Array<[string, string, NonNullable<Props['request']>['summary']]> = [
    [OFFICE_TOOL_NAME, '允许本次使用 OfficeCLI？', undefined],
    [OFFICE_TOOL_NAME, '允许本次使用 OfficeCLI？', { kind: 'office', operation: 'edit', files: ['C:\\private\\test.xlsx'], additionalFiles: false }],
    ['mcp__erp__sync', '允许本次使用 mcp__erp__sync？', { kind: 'browser-save-assets' }],
    ['mcp__playwright__browser_snapshot', '允许读取当前网页内容？', undefined],
  ]
  for (const [name, message, summary] of cases) {
    const ui = mount(name, {}, undefined, undefined, { registeredTool: true, summary })
    try {
      const dialog = ui.feedback.getSnapshot()!
      assert.equal(dialog.message, message)
      assert.deepEqual(ui.decisions, [])
      ui.feedback.dismiss(dialog.id)
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.deepEqual(ui.decisions, [false])
    } finally { ui.cleanup() }
  }
})

test('a browser summary is bound to the tool and contains only an origin', () => {
  const name = 'mcp__playwright__browser_navigate'
  for (const [origin, message] of [
    ['https://example.test:8443', '允许打开网页？目标站点：https://example.test:8443'],
    ['https://user:secret@example.test/path?key=secret', '允许打开指定网页？'],
  ]) {
    const ui = mount(name, {}, undefined, undefined, { registeredTool: true, summary: { kind: 'browser-navigate', origin } })
    try { assert.equal(ui.feedback.getSnapshot()?.message, message) }
    finally { ui.cleanup() }
  }
})

test('schedule confirmation separates generated and reference-edited image counts', () => {
  const ui = mount(CREATE_SCHEDULED_TASK_TOOL, { title: '公众号日报', goal: '准备正文与配图', timezone: 'Asia/Shanghai',
    firstRunAt: Date.parse('2026-11-24T00:00:00Z'), recurrence: '0 8 * * *', clientImages: { generate: 3, edit: 1 } })
  try {
    assert.deepEqual(ui.feedback.getSnapshot()?.review?.facts.find(fact => fact.label === '客户端图片交付'),
      { label: '客户端图片交付', value: '生图 3 张，参考图编辑 1 张' })
    assert.deepEqual(ui.decisions, [])
  } finally { ui.cleanup() }
})

test('schedule confirmation displays the WeChat delivery on the existing review', () => {
  const delivery = '发送到绑定微信：日报.pdf'
  const ui = mount(CREATE_SCHEDULED_TASK_TOOL, { title: '日报', goal: '生成日报并发送', timezone: 'Asia/Shanghai',
    firstRunAt: Date.parse('2026-11-24T00:00:00Z'), recurrence: '0 8 * * *', delivery })
  try {
    assert.deepEqual(ui.feedback.getSnapshot()?.review?.facts.find(fact => fact.label === '投递'), { label: '投递', value: delivery })
    assert.deepEqual(ui.decisions, [])
  } finally { ui.cleanup() }
})

test('schedule confirmation shows data dates separately from the trigger', () => {
  const ui = mount(CREATE_SCHEDULED_TASK_TOOL, { title: '开奖报告', goal: '调研前一天的开奖', timezone: 'Asia/Shanghai',
    firstRunAt: Date.parse('2026-12-06T01:00:00Z'), recurrence: null,
    dataRange: { kind: 'calendar', unit: 'day', offset: -1, basis: 'reference' } })
  try {
    const facts = ui.feedback.getSnapshot()?.review?.facts
    assert.deepEqual(facts?.find(fact => fact.label === '计划执行时间'), { label: '计划执行时间', value: '2026年12月6日 09:00' })
    assert.deepEqual(facts?.find(fact => fact.label === '数据范围'), { label: '数据范围', value: '本轮日期基准的上一自然日' })
    assert.deepEqual(ui.decisions, [])
  } finally { ui.cleanup() }
})

test('scheduled tasks require explicit confirmation showing the task and first execution time', async () => {
  const goal = '汇总昨天的销售数据\n\n发送统计文档给指定收件人。'
  const deliverables = '- 销售统计文档\n- 钉钉发送结果'
  const ui = mount(CREATE_SCHEDULED_TASK_TOOL, { title: '日报', goal: `${goal}\n\nDeliverables:\n${deliverables}`, timezone: 'Asia/Shanghai',
    firstRunAt: Date.parse('2026-11-24T00:00:00Z'), recurrence: '0 8 * * *', executor: '多员工编排', fullFileAccess: true })
  try {
    const dialog = ui.feedback.getSnapshot()
    assert.ok(dialog)
    assert.equal(dialog.title, '创建并启用定时任务？')
    assert.equal(dialog.message, '日报')
    assert.equal(dialog.actionLabel, '创建并启用')
    assert.deepEqual(dialog.review?.facts, [
      { label: '预计首次执行', value: '2026年11月24日 08:00' },
      { label: '重复规则', value: '每天 08:00' },
      { label: '时区', value: '北京时间（UTC+8）' },
      { label: '执行方式', value: '多员工编排' },
      { label: '文件权限', value: '完全访问（每次运行均可读写工作区外受支持的本机文件）' },
    ])
    assert.deepEqual(dialog.review?.sections, [
      { title: '任务要求', text: goal },
      { title: '交付成果', text: deliverables },
    ])
    assert.deepEqual(ui.decisions, [])
    await ui.feedback.accept(dialog.id)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(ui.decisions, [true])
  } finally { ui.cleanup() }
})

test('a one-time schedule shows the exact non-default timezone and preserves the full request', async () => {
  const goal = `核对数据。\n${'完整要求。'.repeat(1600)}\n收件人须在发送前核实。`
  const ui = mount(CREATE_SCHEDULED_TASK_TOOL, { title: '一次性报告', goal, timezone: 'Asia/Tokyo',
    firstRunAt: Date.parse('2026-11-24T15:00:00Z'), recurrence: null })
  try {
    const dialog = ui.feedback.getSnapshot()!
    assert.deepEqual(dialog.review?.facts, [
      { label: '计划执行时间', value: '2026年11月25日 00:00' },
      { label: '重复规则', value: '仅执行一次' },
      { label: '时区', value: 'Asia/Tokyo' },
    ])
    assert.deepEqual(dialog.review?.sections, [{ title: '任务要求', text: goal }])
    ui.feedback.dismiss(dialog.id)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(ui.decisions, [false])
  } finally { ui.cleanup() }
})

test('requesting a different schedule time uses only the alternate action', async () => {
  const input = { title: '日报', goal: '生成金价日报', timezone: 'Asia/Shanghai',
    firstRunAt: Date.parse('2026-11-25T01:00:00Z'), recurrence: '0 9 * * *' }
  const ui = mount(CREATE_SCHEDULED_TASK_TOOL, input)
  const expired = mount(CREATE_SCHEDULED_TASK_TOOL, input, Date.now() - 1)
  try {
    const dialog = ui.feedback.getSnapshot()!
    assert.equal(dialog.alternateLabel, '修改时间')
    await ui.feedback.accept(dialog.id, 'alternate')
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(ui.decisions, ['revise_time'])
    assert.equal(expired.feedback.getSnapshot(), null)
    assert.deepEqual(expired.decisions, [false])
  } finally { ui.cleanup(); expired.cleanup() }
})

test('the schedule approval describes an all-wildcard cron as every minute', () => {
  const ui = mount(CREATE_SCHEDULED_TASK_TOOL, { title: '简报', goal: '生成简报', timezone: 'Asia/Shanghai',
    firstRunAt: Date.parse('2026-11-23T05:27:00Z'), recurrence: '* * * * *' })
  try {
    const dialog = ui.feedback.getSnapshot()
    assert.ok(dialog)
    assert.deepEqual(dialog.review?.facts.find(fact => fact.label === '重复规则'), { label: '重复规则', value: '每分钟' })
    assert.deepEqual(ui.decisions, [])
  } finally { ui.cleanup() }
})

test('stale generation approvals cannot authorize a request or open a dialog', () => {
  for (const toolName of ['media_generate_image', 'video_generate', 'video_from_image', 'video_from_video']) {
    for (const input of [
      { quote: { amount: '1.250000', currency: 'CNY' }, mock: false },
      { operation: 'upload-references', referenceCount: 1 },
      { operation: 'confirm-new-generation', unconfirmedJobCount: 1 },
    ]) {
      const ui = mount(toolName, input)
      try {
        assert.equal(ui.feedback.getSnapshot(), null)
        assert.deepEqual(ui.decisions, [false])
        ui.replay()
        assert.deepEqual(ui.decisions, [false])
      } finally { ui.cleanup() }
    }
  }
})

test('legacy video upload and generation requests do not open an approval dialog', () => {
  const shared = { operation: 'image-to-video', durationSeconds: 5, referenceCount: 1 }
  const upload = mount(CONVERSATION_VIDEO_UPLOAD, { ...shared, stage: 'upload' })
  const submit = mount(CONVERSATION_VIDEO_SUBMIT, { ...shared, stage: 'submit', amountCny: '1.250000' })
  try {
    for (const ui of [upload, submit]) {
      assert.equal(ui.feedback.getSnapshot(), null)
      assert.deepEqual(ui.decisions, [false])
    }
  } finally { upload.cleanup(); submit.cleanup() }
})

test('local commands and other tools retain explicit approval', async () => {
  for (const [toolName, input] of [
    ['bash', { command: 'example' }],
    ['media_cancel_job', { quote: { amount: '1', currency: 'CNY' } }],
    ['unknown', {}],
  ] as const) {
    const ui = mount(toolName, input)
    try {
      assert.deepEqual(ui.decisions, [])
      const dialog = ui.feedback.getSnapshot()
      assert.equal(dialog?.tone, 'confirm')
      await ui.feedback.accept(dialog!.id)
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.deepEqual(ui.decisions, [true])
    } finally { ui.cleanup() }
  }
})

test('local composition asks before saving and shows the resolved plan in order', async () => {
  const ui = mount('local_media_process', { operation: 'compose', files: ['第一张.jpg', '原视频.mp4', '第二张.png'], plan: {
    aspect: '9:16', resolution: 1080, durationSeconds: 7.5, fadeIn: 0, fadeOut: 0.5, transitions: [0.5, 0],
    music: { name: '音乐.wav', volume: 0.2 }, clips: [
      { name: '第一张.jpg', durationSeconds: 2, crops: true, motion: 'zoom-in' },
      { name: '原视频.mp4', durationSeconds: 3, crops: false, start: 5, end: 8, volume: 0.5 },
      { name: '第二张.png', durationSeconds: 3, crops: false },
    ],
  } })
  try {
    const dialog = ui.feedback.getSnapshot()!
    assert.match(dialog.message, /MP4.*9:16.*1080p.*7\.5 秒.*原素材不会被覆盖/)
    assert.match(dialog.message, /第一张\.jpg.*推近.*裁切.*交叉淡化 0\.5 秒\n.*原视频\.mp4.*5–8 秒.*原声 50%）\n.*第二张\.png/)
    assert.match(dialog.message, /配乐：音乐\.wav（音量 20%）/)
    assert.deepEqual(ui.decisions, [])
    ui.feedback.dismiss(dialog.id)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(ui.decisions, [false])
  } finally { ui.cleanup() }
})

test('unknown or retired local media approvals are denied without opening a dialog', () => {
  for (const operation of ['motion_confirm_preview', 'motion_render_variants', 'brand_motion', 'unknown']) {
    const ui = mount('local_media_process', { operation, files: ['原片.mp4'] })
    try {
      assert.equal(ui.feedback.getSnapshot(), null)
      assert.deepEqual(ui.decisions, [false])
    } finally { ui.cleanup() }
  }
})

test('local batch approval names the files and displays the individual byte limit', () => {
  const ui = mount('local_media_process', { operation: 'batch_transcode', files: ['甲.mp4', '乙.mp4'], maxBytes: 250_000 })
  try {
    assert.match(ui.feedback.getSnapshot()!.message, /批量转码.*甲\.mp4、乙\.mp4.*每个成品上限 250,000 字节.*原素材不会被覆盖/)
    assert.deepEqual(ui.decisions, [])
  } finally { ui.cleanup() }
})

test('local enhanced composition approval shows timing, overlays and audio processing', () => {
  const ui = mount('local_media_process', { operation: 'compose', plan: {
    aspect: '16:9', resolution: 720, durationSeconds: 3.5, transitions: [0, 0], fadeIn: 0, fadeOut: 0,
    clips: [{ name: '片头.png', role: 'intro', crops: false, durationSeconds: 0.5 },
      { name: '正文.mp4', crops: false, start: 0, end: 4, speed: 2, freeze: 0.5, durationSeconds: 2.5 },
      { name: '片尾.png', role: 'outro', crops: false, durationSeconds: 0.5 }],
    music: { name: '配乐.wav', volume: 0.4 }, narration: { name: '讲解.wav', atMs: 1200, durationSeconds: 1, volume: 0.5 },
    watermark: { name: '标志.png', position: 'top-left', size: 0.2, opacity: 0.8 },
    pip: { name: '小窗.mp4', position: 'bottom-right', size: 0.3, at: 0.8, start: 0, end: 0.5 },
    audio: { denoise: true, normalize: true, duckMusic: true },
  } })
  try {
    const message = ui.feedback.getSnapshot()!.message
    assert.match(message, /片头：片头\.png[\s\S]*2 倍速，静音定格 0\.5 秒[\s\S]*片尾：片尾\.png/)
    assert.match(message, /水印：标志\.png（左上，尺寸上限 20%，不透明度 80%）/)
    assert.match(message, /画中画：小窗\.mp4.*成片第 0\.8 秒开始.*无原声/)
    assert.match(message, /旁白：讲解\.wav（成片第 1\.2 秒开始，时长 1 秒，音量 50%）/)
    assert.match(message, /原声降噪、响度统一.*自动压低配乐/)
    assert.deepEqual(ui.decisions, [])
  } finally { ui.cleanup() }
})

test('local subtitle approval names the source, the SRT and the local-only processing', () => {
  const ui = mount('local_media_process', { operation: 'subtitle', files: ['录音.mp4'] })
  try {
    assert.match(ui.feedback.getSnapshot()!.message, /在本机识别.*录音\.mp4.*保存 SRT 字幕.*不会上传素材或改动原文件/)
    assert.deepEqual(ui.decisions, [])
  } finally { ui.cleanup() }
})

test('missing deadlines retain three minutes for browser handoff and one minute for ordinary approvals', () => {
  const timestamp = Date.now() - 90_000
  const handoff = mount('mcp__playwright__browser_set_mode', { operation: 'manual-handoff' }, null, timestamp)
  const ordinary = mount('bash', {}, null, timestamp)
  const expired = mount('mcp__playwright__browser_set_mode', { operation: 'manual-handoff' }, null, Date.now() - 180_001)
  try {
    assert.deepEqual(handoff.decisions, [])
    assert.equal(handoff.feedback.getSnapshot()?.actionLabel, '已完成，继续')
    assert.deepEqual(ordinary.decisions, [false])
    assert.equal(ordinary.feedback.getSnapshot(), null)
    assert.deepEqual(expired.decisions, [false])
    assert.equal(expired.feedback.getSnapshot(), null)
  } finally { handoff.cleanup(); ordinary.cleanup(); expired.cleanup() }
})

test('manual browser handoff waits for completion and uses the existing expiry and cancellation', async () => {
  for (const accepted of [true, false]) {
    const ui = mount('mcp__playwright__browser_set_mode', { operation: 'manual-handoff' })
    try {
      const dialog = ui.feedback.getSnapshot()
      assert.match(dialog!.message, /3 分钟/)
      assert.equal(dialog!.actionLabel, '已完成，继续')
      assert.deepEqual(ui.decisions, [])
      if (accepted) await ui.feedback.accept(dialog!.id)
      else ui.feedback.dismiss(dialog!.id)
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.deepEqual(ui.decisions, [accepted])
    } finally { ui.cleanup() }
  }
  const expired = mount('mcp__playwright__browser_set_mode', {}, Date.now() - 1)
  try {
    assert.deepEqual(expired.decisions, [false])
    assert.equal(expired.feedback.getSnapshot(), null)
  } finally { expired.cleanup() }
})

test('browser media saving explains its scope and an old workflow receives no special approval', async () => {
  for (const [name, input, message, action, approved] of [
    ['mcp__playwright__browser_save_assets', { folder: '主图', count: 1 }, /当前网页已加载的素材.*本对话的成果目录/, '允许', true],
    ['mcp__playwright__browser_run_workflow', { workflow: 'competitor-collection' }, /未知工具.*建议拒绝/, '允许', false],
  ] as const) {
    const ui = mount(name, input)
    try {
      const dialog = ui.feedback.getSnapshot()!
      assert.match(dialog.message, message)
      assert.equal(dialog.actionLabel, action)
      assert.deepEqual(ui.decisions, [])
      if (approved) await ui.feedback.accept(dialog.id)
      else ui.feedback.dismiss(dialog.id)
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.deepEqual(ui.decisions, [approved])
    } finally { ui.cleanup() }
  }
})

test('host-detected browser handoff removes only its own dialog and sends no duplicate decision', async () => {
  const input = { operation: 'manual-handoff', autoDetect: true }
  const toolName = 'mcp__playwright__browser_set_mode'
  const request = { taskId: 'task', runId: 'run', subscriptionId: 'employee', requestId: 'request', toolName, input, timestamp: Date.now() }
  const unrelated = { ...request, requestId: 'other' }
  const requests = [request, unrelated]
  const event = { ...request, sequence: 2, occurredAt: Date.now(), type: 'approval_resolved', data: { requestId: request.requestId, approved: true } }
  const ui = mount(toolName, input)
  try {
    assert.match(ui.feedback.getSnapshot()!.message, /检测到完成后会自动继续/)
    assert.match(ui.feedback.getSnapshot()!.message, /同一站点的网页快照无需再确认，不包括保存文件或提交操作/)
    assert.equal(ui.feedback.getSnapshot()!.actionLabel, '已完成，继续')
    assert.equal(removeResolvedBrowserHandoff(requests, { ...event, runId: 'old' }), requests)
    assert.deepEqual(removeResolvedBrowserHandoff(requests, event), [unrelated])
    ui.cleanup()
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(ui.feedback.getSnapshot(), null)
    assert.deepEqual(ui.decisions, [])
  } finally { ui.cleanup() }
})
