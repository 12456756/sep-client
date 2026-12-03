import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { TaskManager } from './task-manager'
import { TaskRuntime } from './task-runtime'
import { TaskRunStore } from '../data/task-run-store'
import { WorkPlanStore } from '../data/work-plan-store'
import { TaskMetadataStore } from '../data/task-metadata-store'
import { ArrangementCheckpointStore } from '../data/arrangement-checkpoint-store'
import { ScheduledTaskStore } from '../data/scheduled-task-store'
import { AttachmentStore } from '../data/attachment-store'
import { ScopePath } from '../data/scope-path'
import { AttachmentService } from '../service/attachment-service'
import { ScheduledWorkSource } from '../service/scheduled-work-source'
import { ScheduledTaskRunner } from '../service/scheduled-task-runner'
import { ScheduledTaskService } from '../service/scheduled-task-service'
import { ScheduledOperations } from '../service/scheduled-operations'
import { effectivePermissionPolicy, type WorkPlan } from '../domain/arrangement-plan'
import { AppError } from '../errors/app-error'
import { assessScheduledRun } from '../../src/shared/scheduled-assessment'
import { WECHAT_SEND_TOOL } from '../../src/shared/wechat-connector'

for (const mode of ['single', 'multi', 'scheduled-file', 'missing-wechat'] as const) test(`${mode} work verifies local files and requested WeChat delivery separately`, async t => {
  const root = await mkdtemp(join(tmpdir(), 'sep-work-schedule-integration-'))
  const data = join(root, 'app-data'), workspace = join(root, 'workspace')
  await mkdir(workspace)
  const scope = { memberId: 'm', enterpriseId: 'e' }
  const runs = new TaskRunStore(data), tasks = new TaskManager(data, null, undefined, runs)
  const workPlans = new WorkPlanStore(data), metadata = new TaskMetadataStore(data), checkpoints = new ArrangementCheckpointStore(data)
  const storage = new ScheduledTaskStore(data), attachments = new AttachmentStore(data)
  const source = new ScheduledWorkSource({ workPlans, metadata, tasks, storage, attachments: new AttachmentService(attachments) })
  let now = 1000, executions = 0, authorized = true
  const deliveries: string[] = []
  const employee = { subscriptionId: 'sub', modelId: 'model', gatewayUrl: 'http://gateway.invalid', additionalSkillPaths: ['current-skill'] }
  const authorize = async (subscriptionId: string, modelId = 'model') => ({ ...employee, subscriptionId, modelId })
  const authorizeModel = async () => {
    if (!authorized) throw new AppError('EMPLOYEE_UNAVAILABLE')
    return { subscriptionId: 'sub' }
  }
  const runtime = new TaskRuntime({ taskManager: tasks, taskRunStore: runs, workPlanStore: workPlans, arrangementCheckpointStore: checkpoints,
    getRefreshToken: () => 'test-only', onAuthenticationRequired() {}, onEvent() {}, onApprovalRequest() {}, resolveEmployee: () => employee,
    authorizeScheduledEmployee: authorize, authorizeEmployee: authorize,
    authorizeScheduledModel: (modelId, subscriptionId) => authorize(subscriptionId, modelId),
    scheduledOperations: new ScheduledOperations(storage, () => tasks.getCurrentUserScope()),
    wechatOutbound: (owner, signal) => ({
      async sendText(body) { assert.deepEqual(owner, scope); deliveries.push(body); return true },
      async send(load, toolSignal) { assert.ok(toolSignal ?? signal); deliveries.push((await load((toolSignal ?? signal)!)).name); return true },
    }),
    createWorker: options => ({ async run() {
      executions++
      assert.deepEqual(options.context.additionalSkillPaths, ['current-skill'])
      const reviewer = options.context.subscriptionId === 'reviewer'
      const nodeId = mode === 'scheduled-file' ? 'employee-work' : reviewer ? 'reviewer' : 'writer'
      const fileId = reviewer ? 'review' : 'report', path = mode === 'scheduled-file' ? '测试.md' : `${fileId}.md`
      await writeFile(join(options.context.workspaceDir, path), mode === 'scheduled-file' ? '测试' : 'Findings from copied plan')
      const send = options.context.sendWechat
      assert.ok(send)
      if (mode === 'single') {
        assert.deepEqual(await send({ text: 'summary' }), { sent: true })
        assert.deepEqual(await send({ path }), { sent: true })
      } else if (mode === 'scheduled-file') {
        assert.deepEqual(await send({ path }), { sent: true })
      } else if (mode === 'multi') {
        await assert.rejects(send({ text: 'unauthorized' }), /没有匹配的微信投递授权/)
        await assert.rejects(send({ path }), /微信只能发送本节点已授权的交付文件/)
      }
      const correction = await options.onResponseSettled?.({ text: JSON.stringify({ nodeId, summary: 'Ready', finalDeliverables: [{ id: fileId, path }] }), stopReason: 'stop' })
      assert.equal(correction, undefined)
    }, async abort() {}, async dispose() {} }) })
  const runner = new ScheduledTaskRunner({ scope: { currentScope: () => tasks.getCurrentUserScope() }, tasks, workPlans, metadata, checkpoints, runs, storage, source,
    authorize: async subscriptionId => authorized || (mode === 'multi' && subscriptionId === 'sub') ? employee : null, authorizeModel, execution: async () => runtime })
  const service = new ScheduledTaskService({ repository: storage, scope: { currentScope: () => tasks.getCurrentUserScope() }, source, now: () => now,
    employee: async () => employee, authorizeModel, planner: async () => {
      assert.equal(mode, 'scheduled-file')
      return { status: 'ready', objective: '测试', instruction: '生成 Markdown 后通过微信发送', expectedOutput: '一份文件',
        deliverables: [{ id: 'report', name: '测试', format: 'md', path: '测试.md', contentOutline: ['测试'], acceptanceCriteria: ['正文仅为测试'] }] }
    }, runner })
  t.after(async () => { service.stop(); await runtime.stopAll(); await rm(root, { recursive: true, force: true }) })
  await tasks.initialize(); await tasks.setCurrentUser(scope.memberId, scope.enterpriseId)
  const task = await tasks.createTask('Source report', mode === 'multi' ? 'Produce report' : '每天生成日报，将摘要和文件发送到当前绑定微信。', workspace, 'sub')
  const session = await attachments.begin(scope, { kind: 'draft', draftId: 'draft', expectedRevision: 1 })
  const bytes = Buffer.from('Confirmed source bytes')
  const attachment = await attachments.importBytes(scope, session.sessionId, bytes, 'requirements.txt', 'text/plain')
  const snapshot = await attachments.freeze(scope, task.id, session.sessionId, [attachment])
  const plan: WorkPlan = { id: task.id, schemaVersion: 2, sourceDraftId: 'draft', sourceDraftRevision: 1, owner: scope, mode: 'auto', title: task.title, goal: task.prompt, conversation: null,
    nodes: [{ id: 'writer', subscriptionId: 'sub', modelId: 'model', title: 'Write report', objective: 'Produce a usable report', instruction: 'Write report.md', expectedOutput: 'Report file',
      dependsOn: [], skillIds: ['obsolete-skill'], deliverables: [{ id: 'report', name: 'Report', format: 'md', path: 'report.md', contentOutline: ['Findings'], acceptanceCriteria: ['Contains findings'] }] }],
    workspace: { mode: 'shared', path: workspace }, permissions: { ...effectivePermissionPolicy({ preset: 'workspace-edit' }), commandPolicy: 'disabled', deniedPaths: ['D:/private'] },
    knowledge: { mode: 'none', knowledgeBaseIds: [] }, confirmedInputs: ['Confirmed requirement'], inputSnapshot: snapshot, planHash: 'hash', createdAt: 1 }
  if (mode === 'multi') plan.nodes.push({ ...structuredClone(plan.nodes[0]!), id: 'reviewer', subscriptionId: 'reviewer', title: 'Review report',
    dependsOn: ['writer'], deliverables: [{ id: 'review', name: 'Review', format: 'md', path: 'review.md', contentOutline: ['Review'], acceptanceCriteria: ['Contains review'] }] })
  await workPlans.save(scope, plan)
  await metadata.save(scope, { version: 1, taskId: task.id, kind: 'arrangement', participantSubscriptionIds: ['sub'], currentSubscriptionId: 'sub', createdAt: 1 })
  const requestId = '11111111-1111-4111-8111-111111111111'
  const definition = await (async () => {
    const timing = { name: 'Scheduled report', scheduledAt: 2000, timezone: 'UTC', recurrence: { frequency: 'daily' as const, interval: 1 } }
    if (mode === 'scheduled-file') {
      const draft = await service.create(requestId, { ...timing, mode: 'general', modelId: 'model', workDir: workspace,
        goal: '生成一份 Markdown 文档（正文为“测试”），然后发送该文件到用户绑定的微信。', permissions: { preset: 'workspace-edit', approvalMode: 'auto-approve' } })
      const planned = await service.plan(draft.id, draft.revision)
      return service.confirm(planned.id, planned.revision)
    }
    const context = await service.workSource(task.id)
    return service.createFromWork({ ...timing, requestId, taskId: task.id, expectedPlanHash: context.planHash })
  })()
  assert.deepEqual(definition.wechatIntent, mode === 'multi' ? undefined : mode === 'scheduled-file' ? { file: { single: true } } : { text: 'summary', file: {} })
  // Remove the original task's complete storage, including attachments, after capture.
  await rm(new ScopePath(data).taskDir(scope, task.id), { recursive: true, force: true })
  await rm(new ScopePath(data).attachmentTaskDir(scope, task.id), { recursive: true, force: true })
  const directories: string[] = []
  for (let cycle = 0; cycle < 2; cycle++) {
    now = 2000 + cycle * 86400000
    await service.scan()
    const occurrence = (await service.list()).occurrences.at(-1)!
    const deadline = Date.now() + 15000
    while (Date.now() < deadline) {
      const current = await tasks.getTask(occurrence.taskId)
      if (current && ['completed', 'failed'].includes(current.status) && !current.activeRunId) break
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    await service.scan(); await service.scan()
    const settled = (await service.list()).occurrences.at(-1)!
    assert.equal(settled.status, mode === 'missing-wechat' ? 'failed' : 'completed')
    if (mode === 'missing-wechat') {
      assert.equal(settled.error?.code, 'SCHEDULED_WECHAT_NOT_DELIVERED')
      assert.equal((await checkpoints.get(scope, occurrence.taskId))?.state.nodes[0]?.delivery?.finalFiles.length, 1)
      assert.match((await tasks.getTask(occurrence.taskId))?.error ?? '', /未成功投递到绑定微信/)
    }
    assert.deepEqual(deliveries, Array.from({ length: cycle + 1 }, () => mode === 'single' ? ['summary', 'report.md'] : mode === 'scheduled-file' ? ['测试.md'] : []).flat())
    if (mode === 'scheduled-file') {
      const expectedHash = createHash('sha256').update('测试').digest('hex')
      assert.deepEqual(settled.operations?.filter(item => item.tool === WECHAT_SEND_TOOL).map(item => item.delivery), [
        { action: 'send', target: 'bound-wechat', confirmation: 'submitted', attachmentSha256: expectedHash },
      ])
      const checkpoint = (await checkpoints.get(scope, occurrence.taskId))!
      const rows = assessScheduledRun(settled, { nodes: checkpoint.state.nodes.map(node => ({ nodeId: node.nodeId, status: node.status, finalFiles: node.delivery?.finalFiles ?? [] })) })
      assert.equal(settled.error?.code, 'SCHEDULED_WECHAT_SUBMITTED')
      assert.ok(rows.some(row => row.label === '待核验' && row.detail.includes('微信接口已受理 测试.md')))
      directories.push((await workPlans.get(scope, occurrence.taskId))!.workspace.path!)
      continue
    }
    assert.equal(executions, (cycle + 1) * plan.nodes.length)
    const copied = (await workPlans.get(scope, occurrence.taskId))!
    assert.deepEqual(copied.permissions, plan.permissions)
    assert.deepEqual(copied.confirmedInputs, plan.confirmedInputs)
    assert.deepEqual(copied.knowledge, plan.knowledge)
    assert.deepEqual(copied.nodes[0]!.skillIds, [])
    assert.deepEqual(await attachments.readTask(scope, occurrence.taskId, attachment.attachmentId), bytes)
    assert.notEqual(copied.inputSnapshot!.snapshotId, snapshot.snapshotId)
    directories.push(copied.workspace.path!)
  }
  assert.notEqual(directories[0], directories[1])
  await service.recover(); await service.scan()
  assert.equal(executions, 2 * plan.nodes.length)
  authorized = false; now += 86400000
  await service.scan()
  const blocked = (await service.list()).occurrences.at(-1)!
  assert.equal(blocked.status, 'blocked')
  assert.equal(blocked.error?.code, 'EMPLOYEE_UNAVAILABLE')
  assert.equal(await tasks.getTask(blocked.taskId), null)
  assert.equal(executions, 2 * plan.nodes.length)
  assert.equal((await service.list()).definitions[0]!.id, definition.id)
})
