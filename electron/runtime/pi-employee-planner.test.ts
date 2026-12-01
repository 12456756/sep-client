import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import type { EmployeeWorkPlan, ScheduleInput } from '../../src/shared/scheduled-tasks'
import { PiEmployeePlanner } from './pi-employee-planner'
import type { ScheduleInterpretation, ScheduledCreationInterpreterInput } from '../../src/shared/scheduled-creation'

const input: ScheduleInput = { name: 'Report', goal: 'Produce report', subscriptionId: 'sub', modelId: 'model', workDir: 'D:/reports', scheduledAt: 2000,
  timezone: 'Asia/Shanghai', permissions: { preset: 'workspace-edit', approvalMode: 'confirm-each' } }
const plan: EmployeeWorkPlan = { status: 'ready', objective: 'Report', instruction: 'Produce report', expectedOutput: 'File',
  deliverables: [{ id: 'file', name: 'Report', format: 'md', path: 'report.md', contentOutline: ['Summary'], acceptanceCriteria: ['Sources'] }] }

test('employee planning disables tools, rejects invalid contracts and returns a settled file plan', async () => {
  let disposed = 0
  const planner = new PiEmployeePlanner({ gatewayUrl: 'http://invalid', workspaceRoot: 'planning', getRefreshToken: () => 'test', onAuthenticationRequired() {},
    createWorker: options => ({
      async run() {
        assert.equal(options.context.disableTools, true)
        assert.equal(await options.onApprovalRequest({} as never), false)
        assert.match(options.context.fixedSystemPrompt ?? '', /SKILL.md/)
        const correction = await options.onResponseSettled?.({ text: 'invalid' })
        assert.match(correction?.continueWith ?? '', /JSON 解析未通过/)
        assert.match(correction?.continueWith ?? '', /字段.*尚未执行/)
        assert.match(correction?.continueWith ?? '', /不要执行工作/)
        await options.onResponseSettled?.({ text: JSON.stringify(plan), stopReason: 'stop' })
      }, async abort() {}, async dispose() { disposed++ },
    }),
  })
  assert.deepEqual(await planner.plan(input, { name: 'Researcher' }, new AbortController().signal), plan)
  assert.equal(disposed, 1)
})

test('employee planning follows corrections beyond two turns until a valid plan arrives', async () => {
  let calls = 0
  const planner = new PiEmployeePlanner({ gatewayUrl: 'http://invalid', workspaceRoot: 'planning', getRefreshToken: () => 'test', onAuthenticationRequired() {},
    createWorker: options => ({
      async run() {
        for (let i = 0; i < 5; i++) { calls++; assert.ok((await options.onResponseSettled?.({ text: '{}' }))?.continueWith) }
        calls++; await options.onResponseSettled?.({ text: JSON.stringify(plan), stopReason: 'stop' })
      },
      async abort() {}, async dispose() {},
    }),
  })
  assert.deepEqual(await planner.plan(input, {}, new AbortController().signal), plan)
  assert.equal(calls, 6)
})

test('general image planning corrects a plain PNG or an incomplete media contract before accepting the plan', async () => {
  const deliverable = { ...plan.deliverables[0]!, id: 'body-image', format: 'png', path: 'body.png' }
  const plain: EmployeeWorkPlan = { ...plan, deliverables: [deliverable] }
  const missingRequirement: EmployeeWorkPlan = { ...plain, deliverables: [{ ...deliverable,
    artifact: { kind: 'image', source: 'media-output', operation: 'generate' } }] }
  const valid: EmployeeWorkPlan = { ...missingRequirement, mediaRequirements: [{ id: deliverable.id,
    kind: 'image', operation: 'generate', specRevision: 1, requiredSpec: { outputFormat: 'image/png', count: 1, width: 1536, height: 864 } }] }
  const planner = new PiEmployeePlanner({ gatewayUrl: 'http://invalid', workspaceRoot: 'planning', getRefreshToken: () => 'test', onAuthenticationRequired() {},
    createWorker: options => ({
      async run() {
        for (const candidate of [plain, missingRequirement]) {
          const correction = await options.onResponseSettled?.({ text: JSON.stringify(candidate), stopReason: 'stop' })
          assert.match(correction?.continueWith ?? '', /不能作为普通 PNG 交付/)
          assert.match(correction?.continueWith ?? '', /artifact 和同 ID 的 mediaRequirements/)
        }
        assert.equal(await options.onResponseSettled?.({ text: JSON.stringify(valid), stopReason: 'stop' }), undefined)
      },
      async abort() {}, async dispose() {},
    }),
  })
  const { subscriptionId: _subscriptionId, ...base } = input
  assert.deepEqual(await planner.plan({ ...base, mode: 'general',
    goal: '每次定时运行实际调用客户端生图工具生成一张无参考图的 1536×864 横版公众号内文图。由客户端保存媒体资产，只交付一张 PNG。' },
  null, new AbortController().signal, 'sub'), valid)
})

test('mixed scheduled planning shows a valid six-output example and corrects only the relevant image fields', async () => {
  const goal = '调用客户端生图，编辑获准参考图制作封面，生成三张内文图；另交付两份带实际启动日期的 Markdown。'
  const { subscriptionId: _subscriptionId, ...base } = input
  let accepted: unknown
  const planner = new PiEmployeePlanner({ gatewayUrl: 'http://invalid', workspaceRoot: 'planning', getRefreshToken: () => 'test', onAuthenticationRequired() {},
    createWorker: options => ({
      async run() {
        const example = options.context.fixedSystemPrompt?.split('\n').find(line => line.startsWith('{"status":"ready"'))
        assert.ok(example)
        const valid: EmployeeWorkPlan = JSON.parse(example)
        assert.deepEqual(valid.deliverables.map(file => [file.id, file.scheduledFilenameTime, file.artifact?.operation]), [
          ['article', 'started', undefined], ['moments', 'started', undefined], ['cover', undefined, 'edit'],
          ['body-1', undefined, 'generate'], ['body-2', undefined, 'generate'], ['body-3', undefined, 'generate'],
        ])
        assert.deepEqual(valid.mediaRequirements?.map(item => [item.id, item.operation, item.requiredSpec?.count]), [
          ['cover', 'edit', 1], ['body-1', 'generate', 1], ['body-2', 'generate', 1], ['body-3', 'generate', 1],
        ])
        const baseRequirement = valid.mediaRequirements!
        for (const referencePolicy of ['use-bound-reference', 'require-authorized-reference']) {
          const malformed = { ...valid, scheduledFilenameTime: 'started', mediaRequirements: baseRequirement.map((requirement, index) => ({
            ...requirement, requiredSpec: { ...requirement.requiredSpec, quality: 'high', style: 'deep blue', ...(index === 0 ? { referencePolicy } : {}) },
          })) }
          const correction = await options.onResponseSettled?.({ text: JSON.stringify(malformed), stopReason: 'stop' })
          const prompt = correction?.continueWith ?? ''
          assert.match(prompt, /scheduledFilenameTime：不允许/)
          assert.match(prompt, /mediaRequirements\[0\]\.requiredSpec\.referencePolicy：不允许/)
          for (let index = 0; index < 4; index++) assert.ok(prompt.includes(`mediaRequirements[${index}].requiredSpec.style：不允许`))
          assert.doesNotMatch(prompt, /requiredSpec\.(?:outputFormat|quality|count)：|根对象：/)
        }
        accepted = { ...valid, mediaRequirements: baseRequirement.map(requirement => ({
          ...requirement, requiredSpec: { ...requirement.requiredSpec, quality: 'high' },
        })) }
        assert.equal(await options.onResponseSettled?.({ text: JSON.stringify(accepted), stopReason: 'stop' }), undefined)
      }, async abort() {}, async dispose() {},
    }),
  })
  assert.deepEqual(await planner.plan({ ...base, mode: 'general', goal }, null, new AbortController().signal, 'sub'), accepted)
})

test('aborting a hanging employee planner stops its worker and releases it', async () => {
  let aborted = 0
  let disposed = 0
  const controller = new AbortController()
  const planner = new PiEmployeePlanner({ gatewayUrl: 'http://invalid', workspaceRoot: 'planning', getRefreshToken: () => 'test', onAuthenticationRequired() {},
    createWorker: () => ({ run: () => new Promise<void>(() => {}), async abort() { aborted++ }, async dispose() { disposed++ } }),
  })
  const result = planner.plan(input, {}, controller.signal)
  controller.abort()
  await assert.rejects(result, { name: 'AbortError' })
  assert.equal(aborted, 1); assert.equal(disposed, 1)
})

test('custom time interpretation disables tools and accepts only a scheduling expression', async () => {
  const planner = new PiEmployeePlanner({ gatewayUrl: 'http://invalid', workspaceRoot: 'planning', getRefreshToken: () => 'test', onAuthenticationRequired() {},
    createWorker: options => ({
      async run() {
        assert.equal(options.context.disableTools, true)
        assert.match(options.context.fixedSystemPrompt ?? '', /五字段/)
        for (let i = 0; i < 5; i++) {
          const correction = await options.onResponseSettled?.({ text: '{"status":"ready","expression":"0 9 * * *","workDir":"C:/private"}' })
          assert.match(correction?.continueWith ?? '', /字段检查未通过/)
          assert.match(correction?.continueWith ?? '', /workDir/)
          assert.doesNotMatch(correction?.continueWith ?? '', /expected "blocked"/)
        }
        await options.onResponseSettled?.({ text: '{"status":"ready","expression":"30 9 1,15,30 * *"}', stopReason: 'stop' })
      }, async abort() {}, async dispose() {},
    }),
  })
  const result = await planner.interpretTime({ requestId: '00000000-0000-4000-8000-000000000000', description: '每个月 1、15、30 号早上九点半', subscriptionId: 'sub', modelId: 'model', timezone: 'Asia/Shanghai' }, new AbortController().signal)
  assert.deepEqual(result, { status: 'ready', expression: '30 9 1,15,30 * *' })
})

const creationInput: ScheduledCreationInterpreterInput = { subscriptionId: 'sub', modelId: 'model', referenceNow: Date.parse('2026-10-21T00:00:00Z'),
  timezone: 'Asia/Shanghai', employeeCatalog: [{ subscriptionId: 'sub', name: 'Analyst', position: 'Analyst', description: 'Reporting', functionalCategory: 'sales', allowedModels: ['model'] }],
  currentDraft: null, messages: [{ role: 'user', content: 'Report tomorrow at 9' }] }
const interpreted: ScheduleInterpretation = { status: 'ready', task: { title: 'Report', goal: 'Sales report', deliverables: ['report.md'],
  execution: { mode: 'employee', subscriptionId: 'sub' }, schedule: { kind: 'once', timezone: 'Asia/Shanghai', localDateTime: '2026-10-22T09:00', expression: null, description: null } }, questions: [], reasons: [] }

test('creation interpretation disables tools, uses fixed reference time and repairs using its own full contract', async () => {
  let disposed = 0
  const planner = new PiEmployeePlanner({ gatewayUrl: 'http://invalid', workspaceRoot: 'planning', getRefreshToken: () => 'test', onAuthenticationRequired() {},
    createWorker: options => ({
      async run() {
        assert.equal(options.context.disableTools, true)
        assert.equal(options.context.modelId, 'model')
        assert.equal(await options.onApprovalRequest({} as never), false)
        assert.match(options.context.fixedSystemPrompt ?? '', /2026-10-21T00:00:00.000Z/)
        const correction = await options.onResponseSettled?.({ text: '{"status":"blocked","reasons":["legacy"]}' })
        assert.match(correction?.continueWith ?? '', /task/)
        assert.match(correction?.continueWith ?? '', /questions/)
        assert.match(correction?.continueWith ?? '', /reasons/)
        assert.match(correction?.continueWith ?? '', /needs_input requires empty reasons/)
        assert.match(correction?.continueWith ?? '', /blocked requires empty questions/)
        assert.match(correction?.continueWith ?? '', /reasons\.0/)
        await options.onResponseSettled?.({ text: JSON.stringify(interpreted), stopReason: 'stop' })
      }, async abort() {}, async dispose() { disposed++ },
    }),
  })
  assert.deepEqual(await planner.interpretCreation(creationInput, new AbortController().signal), interpreted)
  assert.equal(disposed, 1)
})

test('creation interpretation accepts clarification or blocked contracts without turning them into ready plans', async () => {
  for (const response of [
    { ...interpreted, status: 'needs_input', questions: [{ field: 'schedule', question: 'Which exact time?' }] },
    { ...interpreted, status: 'blocked', reasons: [{ code: 'UNSUPPORTED_SCHEDULE', message: 'Business days require a holiday calendar' }] },
  ]) {
    const planner = new PiEmployeePlanner({ gatewayUrl: 'http://invalid', workspaceRoot: 'planning', getRefreshToken: () => 'test', onAuthenticationRequired() {},
      createWorker: options => ({ async run() { await options.onResponseSettled?.({ text: JSON.stringify(response) }) }, async abort() {}, async dispose() {} }),
    })
    assert.deepEqual(await planner.interpretCreation(creationInput, new AbortController().signal), response)
  }
})

test('creation corrections reject truncated and oversized JSON and continue beyond two turns', async () => {
  let calls = 0
  let disposed = 0
  const planner = new PiEmployeePlanner({ gatewayUrl: 'http://invalid', workspaceRoot: 'planning', getRefreshToken: () => 'test', onAuthenticationRequired() {},
    createWorker: options => ({
      async run() {
        calls++
        const truncated = await options.onResponseSettled?.({ text: JSON.stringify(interpreted), stopReason: 'length' })
        assert.match(truncated?.continueWith ?? '', /OUTPUT_TRUNCATED/)
        assert.match(truncated?.continueWith ?? '', /未完成.*不能/)
        calls++; assert.ok((await options.onResponseSettled?.({ text: ' '.repeat(128001) + JSON.stringify(interpreted) }))?.continueWith)
        calls++; assert.ok((await options.onResponseSettled?.({ text: '{}' }))?.continueWith)
        calls++; await options.onResponseSettled?.({ text: JSON.stringify(interpreted), stopReason: 'stop' })
      }, async abort() {}, async dispose() { disposed++ },
    }),
  })
  assert.deepEqual(await planner.interpretCreation(creationInput, new AbortController().signal), interpreted)
  assert.equal(calls, 4)
  assert.equal(disposed, 1)
})

test('an employee planner cannot block creation on unverified external permissions', async () => {
  const blocked = { status: 'blocked', reasons: ['External permissions unverified'] }
  const planner = new PiEmployeePlanner({ gatewayUrl: 'http://invalid', workspaceRoot: 'planning', getRefreshToken: () => 'test', onAuthenticationRequired() {},
    createWorker: options => ({
      async run() {
        const correction = await options.onResponseSettled?.({ text: JSON.stringify(blocked), stopReason: 'stop' })
        assert.match(correction?.continueWith ?? '', /not a blocked result/)
        assert.match(correction?.continueWith ?? '', /permission, tool availability and target checks in the execution instructions/)
        assert.equal(await options.onResponseSettled?.({ text: JSON.stringify(plan), stopReason: 'stop' }), undefined)
      }, async abort() {}, async dispose() {},
    }),
  })
  assert.deepEqual(await planner.plan(input, {}, new AbortController().signal), plan)
})

test('provider error and aborted settlements stop immediately without requesting correction', async () => {
  for (const stopReason of ['error', 'aborted']) {
    let calls = 0, disposed = 0
    let correctionRequested = false
    const planner = new PiEmployeePlanner({ gatewayUrl: 'http://invalid', workspaceRoot: 'planning', getRefreshToken: () => 'test', onAuthenticationRequired() {},
      createWorker: options => ({
        async run() {
          calls++
          correctionRequested = Boolean((await options.onResponseSettled?.({ text: JSON.stringify(interpreted), stopReason }))?.continueWith)
        },
        async abort() {}, async dispose() { disposed++ },
      }),
    })
    await assert.rejects(planner.interpretCreation(creationInput, new AbortController().signal))
    assert.equal(calls, 1)
    assert.equal(correctionRequested, false)
    assert.equal(disposed, 1)
  }
})

test('a worker ending after an invalid settlement cannot reuse an earlier valid result', async () => {
  const planner = new PiEmployeePlanner({ gatewayUrl: 'http://invalid', workspaceRoot: 'planning', getRefreshToken: () => 'test', onAuthenticationRequired() {},
    createWorker: options => ({
      async run() {
        await options.onResponseSettled?.({ text: JSON.stringify(plan), stopReason: 'stop' })
        assert.ok((await options.onResponseSettled?.({ text: '{}' }))?.continueWith)
      }, async abort() {}, async dispose() {},
    }),
  })
  await assert.rejects(planner.plan(input, {}, new AbortController().signal), /有效的文件交付计划/)
})

test('cancellation terminates repeated correction requests and releases the worker', async () => {
  const controller = new AbortController()
  let calls = 0, aborted = 0, disposed = 0
  const planner = new PiEmployeePlanner({ gatewayUrl: 'http://invalid', workspaceRoot: 'planning', getRefreshToken: () => 'test', onAuthenticationRequired() {},
    createWorker: options => ({
      async run() {
        for (let i = 0; i < 5; i++) { calls++; assert.ok((await options.onResponseSettled?.({ text: '{}' }))?.continueWith) }
        controller.abort()
        calls++; await options.onResponseSettled?.({ text: JSON.stringify(plan), stopReason: 'stop' })
      }, async abort() { aborted++ }, async dispose() { disposed++ },
    }),
  })
  await assert.rejects(planner.plan(input, {}, controller.signal), { name: 'AbortError' })
  assert.equal(calls, 6)
  assert.equal(aborted, 1)
  assert.equal(disposed, 1)
})

test('creation interpretation honors cancellation before startup and while its worker is running', async () => {
  let started = 0, aborted = 0, disposed = 0
  const planner = new PiEmployeePlanner({ gatewayUrl: 'http://invalid', workspaceRoot: 'planning', getRefreshToken: () => 'test', onAuthenticationRequired() {},
    createWorker: () => { started++; return { run: () => new Promise<void>(() => {}), async abort() { aborted++ }, async dispose() { disposed++ } } },
  })
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(planner.interpretCreation(creationInput, controller.signal), { name: 'AbortError' })
  assert.equal(started, 0)
  const active = new AbortController()
  const pending = planner.interpretCreation(creationInput, active.signal)
  active.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(started, 1)
  assert.equal(aborted, 1)
  assert.equal(disposed, 1)
})
