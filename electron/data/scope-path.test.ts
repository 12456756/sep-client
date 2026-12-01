/**
 * 目录布局的回归测试。
 *
 * 持久化目录是兼容性边界，旧数据必须能直接读。这里把**每一条路径逐字钉死**，
 * 改动它必须是一次有意识的决定，而不是重构的副作用。
 */
import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { ScopePath, TaskScopeError, encodeTaskScopeSegment } from './scope-path'

const SCOPE = { memberId: 'member-a', enterpriseId: 'enterprise-a' }
const ENT = encodeTaskScopeSegment(SCOPE.enterpriseId, 'enterpriseId')
const MEM = encodeTaskScopeSegment(SCOPE.memberId, 'memberId')
const ROOT = '/data'
const NAMES = { enterpriseName: 'Acme Studio', memberName: 'Alice' }

/** 断言用正斜杠比较，与平台分隔符无关。 */
function normalize(path: string): string {
  return path.replaceAll('\\', '/')
}

describe('ScopePath 的目录布局（第 11 章硬约束）', () => {
  const paths = new ScopePath(ROOT)
  const owner = `/data/task-data/v3/${ENT}/${MEM}`

  it('pins every task-data path', () => {
    assert.equal(normalize(paths.ownerRoot(SCOPE)), owner)
    assert.equal(normalize(paths.taskSnapshotFile(SCOPE)), `${owner}/tasks.json`)
    assert.equal(normalize(paths.tasksRoot(SCOPE)), `${owner}/tasks`)
    assert.equal(normalize(paths.taskDir(SCOPE, 'task-1')), `${owner}/tasks/task-1`)
    assert.equal(normalize(paths.eventFile(SCOPE, 'task-1')), `${owner}/tasks/task-1/events.jsonl`)
    assert.equal(normalize(paths.workPlanFile(SCOPE, 'task-1')), `${owner}/tasks/task-1/work-plan.json`)
    assert.equal(normalize(paths.arrangementCheckpointFile(SCOPE, 'task-1')), `${owner}/tasks/task-1/arrangement-checkpoint.json`)
    assert.equal(normalize(paths.metadataFile(SCOPE, 'task-1')), `${owner}/tasks/task-1/metadata.json`)
    assert.equal(normalize(paths.runsDir(SCOPE, 'task-1')), `${owner}/tasks/task-1/runs`)
  })

  it('pins the four per-run paths', () => {
    const run = paths.runPaths(SCOPE, 'task-1', 'run-1')
    assert.equal(normalize(run.taskDir), `${owner}/tasks/task-1`)
    assert.equal(normalize(run.runFile), `${owner}/tasks/task-1/runs/run-1.json`)
    assert.equal(normalize(run.sessionDir), `${owner}/tasks/task-1/sessions/run-1`)
    assert.equal(normalize(run.agentDir), `${owner}/tasks/task-1/agent-runs/run-1`)
  })

  it('pins the task-level shared conversation session', () => {
    const conversation = paths.conversationSessionPaths(SCOPE, 'task-1')
    assert.equal(normalize(conversation.sessionDir), `${owner}/tasks/task-1/conversation/pi-session`)
    assert.equal(normalize(conversation.agentDir), `${owner}/tasks/task-1/conversation/pi-agent`)
  })

  it('keys browser profiles by authenticated enterprise and member outside task and workspace data', () => {
    const profile = paths.browserProfileScopeDir(SCOPE)
    assert.match(normalize(profile), /^\/data\/browser-profiles-v1\/[a-f0-9]{64}$/)
    assert.equal(profile, paths.browserProfileScopeDir({ ...SCOPE }))
    assert.notEqual(profile, paths.browserProfileScopeDir({ ...SCOPE, memberId: 'Member-a' }))
    assert.notEqual(profile, paths.browserProfileScopeDir({ ...SCOPE, enterpriseId: 'enterprise-b' }))
    assert.throws(() => paths.browserProfileScopeDir({ ...SCOPE, enterpriseId: '../escape' }), TaskScopeError)
  })

  it('keeps the default workspace out of the task-data tree', () => {
    // 工作区是 pi 真正干活的地方，可能很大，与数据分开放。
    assert.equal(
      normalize(paths.defaultWorkspaceDir(SCOPE, 'task-1', NAMES)),
      '/data/task-workspaces/v1/Acme Studio/Alice/task-1',
    )
  })

  it('exposes the scoped parent of task workspaces for directory selection', () => {
    assert.equal(normalize(paths.defaultWorkspaceRoot(SCOPE, NAMES)), '/data/task-workspaces/v1/Acme Studio/Alice')
    assert.equal(normalize(paths.defaultWorkspaceDir(SCOPE, 'task-1', NAMES)), normalize(paths.defaultWorkspaceRoot(SCOPE, NAMES)) + '/task-1')
    assert.throws(() => paths.defaultWorkspaceRoot({ memberId: '../escape', enterpriseId: 'e' }), TaskScopeError)
  })

  it('sanitizes display names without changing identity or internal data paths', () => {
    const names = { enterpriseName: ' ../Acme:Studio. ', memberName: 'CON.txt' }
    assert.equal(normalize(paths.defaultWorkspaceRoot(SCOPE, names)), '/data/task-workspaces/v1/_Acme_Studio/_CON.txt')
    assert.equal(normalize(paths.ownerRoot(SCOPE)), owner)
    assert.equal(paths.scopeKey(SCOPE), `${ENT}:${MEM}`)
    assert.equal(normalize(paths.defaultWorkspaceRoot(SCOPE, { enterpriseName: '...', memberName: '' })), '/data/task-workspaces/v1/Enterprise/User')
  })

  it('derives arrangement drafts inside the authenticated owner scope', () => {
    const root = new ScopePath('/tmp/sep-user-data')
    const scope = { enterpriseId: 'enterprise-a', memberId: 'member-a' }
    const path = root.arrangementDraftFile(scope, 'draft-a')
    assert.match(path, /arrangement-drafts[\\/]draft-a\.json$/)
    assert.ok(path.startsWith(root.ownerRoot(scope)))
  })

  it('derives the task directory from taskId alone', () => {
    // taskDir 只接收真实 taskId，不允许调用方借用虚构的 runId。
    assert.equal(normalize(paths.taskDir(SCOPE, 'task-1')), `${owner}/tasks/task-1`)
  })
})

describe('ScopePath 的越界防护', () => {
  const paths = new ScopePath(ROOT)

  it('rejects ids that could escape the scope subtree', () => {
    for (const bad of ['..', '.', 'a/b', 'a\\b', '', 'x'.repeat(129), 'has.dot']) {
      assert.throws(() => paths.taskDir(SCOPE, bad), TaskScopeError, `taskId ${JSON.stringify(bad)} 应被拒绝`)
    }
  })

  it('rejects run ids separately from task ids', () => {
    assert.throws(() => paths.runPaths(SCOPE, 'task-1', '../escape'), TaskScopeError)
  })

  it('rejects scope segments containing separators', () => {
    assert.throws(() => paths.ownerRoot({ memberId: 'a/b', enterpriseId: 'e' }), TaskScopeError)
    assert.throws(() => paths.ownerRoot({ memberId: 'm', enterpriseId: '..' }), TaskScopeError)
  })
})

