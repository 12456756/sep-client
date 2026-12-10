/**
 * 缺陷回归测试 — docs/architecture/后端结构重构实施方案.md 第 2 章 C1..C9
 *
 * 每个用例都是"修复前必红、修复后必绿"的复现，用例名带缺陷编号。
 * 不变式基准在 concurrency-invariants.test.ts；这里只放触发缺陷的具体时序。
 */
import { afterEach, describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { TaskStatus } from '../../src/shared/types'
import { TaskRuntime } from './task-runtime'
import type { EmployeeRuntimeConfig } from './run-types'
import { InvalidTaskTransitionError, TaskManager } from './task-manager'
import { TaskRunStore } from '../data/task-run-store'
import { TaskStore, type TaskStorePort } from '../data/task-store'
import type { TaskOwnerScope } from '../data/scope-path'

const SCOPE: TaskOwnerScope = { memberId: 'member-a', enterpriseId: 'enterprise-a' }

const GATEWAY = 'http://gateway.invalid'
const EMPLOYEES: Record<string, EmployeeRuntimeConfig> = {
  'employee-a': { subscriptionId: 'employee-a', modelId: 'model-a', gatewayUrl: GATEWAY },
  'employee-v': { subscriptionId: 'employee-v', modelId: 'model-v', gatewayUrl: GATEWAY },
}

const temporaryDirectories: string[] = []

async function makeUserDataDir(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'sep-client-defects-'))
  temporaryDirectories.push(directory)
  return directory
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for the expected state.')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

/**
 * 在 pump() 内部的 getTask 调用上挂起。
 *
 * C4 之后 pump() 里已经没有网络调用，唯一还能停住它的挂起点就是 getTask。按调用
 * 次数计数会随实现漂移（executeTask / admitTask / updateTaskStatus 都会调 getTask），
 * 所以直接认调用栈：只在调用方是 pump 时挂起。精确，且不会因为别处多调一次就失效。
 */
class GatedTaskManager extends TaskManager {
  private targetTaskId: string | null = null
  private resume: (() => void) | null = null

  suspendPumpOn(taskId: string): void {
    this.targetTaskId = taskId
  }

  get suspended(): boolean {
    return this.resume !== null
  }

  release(): void {
    const resume = this.resume
    this.resume = null
    resume?.()
  }

  override async getTask(taskId: string): ReturnType<TaskManager['getTask']> {
    if (taskId === this.targetTaskId && new Error().stack?.includes('.pump')) {
      this.targetTaskId = null
      await new Promise<void>(resolve => { this.resume = resolve })
    }
    return super.getTask(taskId)
  }
}

/** 每个 taskId 一个放行钩子，便于只结束其中一个 run。 */
function makeWorkerFactory(started: string[]) {
  const releases = new Map<string, Array<() => void>>()
  return {
    releaseTask: (taskId: string) => {
      (releases.get(taskId) ?? []).splice(0).forEach(resolve => resolve())
    },
    releaseAll: () => {
      for (const hooks of releases.values()) hooks.splice(0).forEach(resolve => resolve())
    },
    create: (taskId: string) => async () => {
      started.push(taskId)
      await new Promise<void>(resolve => {
        const hooks = releases.get(taskId) ?? []
        hooks.push(resolve)
        releases.set(taskId, hooks)
      })
    },
  }
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(directory =>
    rm(directory, { recursive: true, force: true })))
})

describe('C1 — pump() 按下标 splice 队列会误删无关条目', () => {
  it('starts a queued run exactly once when an earlier queue entry is cancelled mid-pump', async () => {
    const userData = await makeUserDataDir()
    const manager = new GatedTaskManager(userData)
    await manager.initialize()
    await manager.setCurrentUser('member-a', 'enterprise-a')

    const shared = join(userData, 'shared-workspace')
    const holder = await manager.createTask('holder', 'a', shared, 'employee-a')
    const blocked = await manager.createTask('blocked', 'b', shared, 'employee-a')
    const victim = await manager.createTask('victim', 'c', join(userData, 'victim-workspace'), 'employee-v')

    const started: string[] = []
    const workers = makeWorkerFactory(started)
    const runtime = new TaskRuntime({
      taskManager: manager,
      taskRunStore: new TaskRunStore(userData),
      getRefreshToken: () => 'refresh-token',
      onAuthenticationRequired: () => {},
      onEvent: () => {},
      onApprovalRequest: () => {},
      resolveEmployee: id => EMPLOYEES[id] ?? null,
      createWorker: options => ({
        run: workers.create(options.context.taskId),
        async abort() { workers.releaseTask(options.context.taskId) },
        async dispose() {},
      }),
    })

    // holder 占住 shared-workspace 并阻塞。
    await runtime.executeTask(holder.id)
    await waitFor(() => started.length === 1)

    // blocked 入队后因锁冲突留在队首。
    await runtime.executeTask(blocked.id)
    await new Promise(resolve => setTimeout(resolve, 40))
    assert.equal(started.length, 1, 'blocked 不该拿到锁')

    // victim 入队排在 blocked 之后；pump 停在 victim 的 getTask 上（下标 1）。
    manager.suspendPumpOn(victim.id)
    try {
      await runtime.executeTask(victim.id)
      await waitFor(() => manager.suspended, 2_000)

      // pump 挂起期间移除队首：修复前 splice(1) 打偏，victim 启动后仍留在队列里。
      await runtime.cancelTask(blocked.id)
      manager.release()
      await waitFor(() => started.includes(victim.id))

      // 只结束 holder，触发下一轮 pump。若 victim 仍在队列里，它会被二次启动
      // ——WorkspaceLockManager.acquire 对同一 runId 不判冲突，拦不住。
      workers.releaseTask(holder.id)
      await waitFor(async () => (await manager.getTask(holder.id))?.activeRunId === null)
      await new Promise(resolve => setTimeout(resolve, 120))

      const victimStarts = started.filter(id => id === victim.id).length
      assert.equal(victimStarts, 1, `victim 被启动 ${victimStarts} 次，队列条目寻址打偏`)

      const cancelled = await manager.getTask(blocked.id)
      assert.equal(cancelled?.status, TaskStatus.PAUSED)
      assert.equal(cancelled?.activeRunId, null)
    } finally {
      manager.release()
      workers.releaseAll()
    }
    await waitFor(async () => (await manager.getAllTasks()).every(task => task.activeRunId === null))
  })
})

describe('C2 — 锁获取与 try/finally 之间的裸露区会永久泄漏工作区锁', () => {
  it('releases the workspace lock when createWorker throws during setup', async () => {
    const userData = await makeUserDataDir()
    const manager = new TaskManager(userData)
    await manager.initialize()
    await manager.setCurrentUser('member-a', 'enterprise-a')

    const shared = join(userData, 'shared-workspace')
    const doomed = await manager.createTask('doomed', 'a', shared, 'employee-a')
    const followUp = await manager.createTask('follow-up', 'b', shared, 'employee-a')

    const started: string[] = []
    const workers = makeWorkerFactory(started)
    let failNext = true
    const runtime = new TaskRuntime({
      taskManager: manager,
      taskRunStore: new TaskRunStore(userData),
      getRefreshToken: () => 'refresh-token',
      onAuthenticationRequired: () => {},
      onEvent: () => {},
      onApprovalRequest: () => {},
      resolveEmployee: id => EMPLOYEES[id] ?? null,
      createWorker: options => {
        if (failNext) {
          failNext = false
          throw new Error('worker construction failed')
        }
        return {
          run: workers.create(options.context.taskId),
          async abort() { workers.releaseTask(options.context.taskId) },
          async dispose() {},
        }
      },
    })

    await runtime.executeTask(doomed.id)
    await waitFor(async () => (await manager.getTask(doomed.id))?.activeRunId === null)
    assert.equal(started.length, 0, 'worker 构造失败，不该有 run 启动')
    assert.equal((await manager.getTask(doomed.id))?.status, TaskStatus.FAILED)

    // 修复前 releaseWorkspace 从未被调用，shared-workspace 被永久锁死，
    // 落在同一目录的后续任务会静默滞留队列。
    await runtime.executeTask(followUp.id)
    await waitFor(() => started.includes(followUp.id), 2_000)

    workers.releaseAll()
    await waitFor(async () => (await manager.getTask(followUp.id))?.status === TaskStatus.COMPLETED)
  })
})

describe('C4 — authorizeEmployee 在调度循环内发网络请求', () => {
  it('authorizes once per run at enqueue time and never inside pump', async () => {
    const userData = await makeUserDataDir()
    const manager = new TaskManager(userData)
    await manager.initialize()
    await manager.setCurrentUser('member-a', 'enterprise-a')

    const shared = join(userData, 'shared-workspace')
    const holder = await manager.createTask('holder', 'a', shared, 'employee-a')
    const queued = await manager.createTask('queued', 'b', shared, 'employee-a')

    const authorizations: string[] = []
    const skillPaths = [join(userData, 'runtime', 'skills', 'demo')]
    const contexts: Array<{ taskId: string; additionalSkillPaths?: string[] }> = []
    const started: string[] = []
    const workers = makeWorkerFactory(started)
    const runtime = new TaskRuntime({
      taskManager: manager,
      taskRunStore: new TaskRunStore(userData),
      getRefreshToken: () => 'refresh-token',
      onAuthenticationRequired: () => {},
      onEvent: () => {},
      onApprovalRequest: () => {},
      // 同步快照不带 additionalSkillPaths，正如 main.ts 里的 resolveEmployee。
      resolveEmployee: id => EMPLOYEES[id] ?? null,
      // 只有授权（含平台往返）才知道技能路径。
      authorizeEmployee: async id => {
        authorizations.push(id)
        const employee = EMPLOYEES[id]
        return employee ? { ...employee, additionalSkillPaths: skillPaths } : null
      },
      createWorker: options => {
        contexts.push({
          taskId: options.context.taskId,
          additionalSkillPaths: options.context.additionalSkillPaths,
        })
        return {
          run: workers.create(options.context.taskId),
          async abort() { workers.releaseTask(options.context.taskId) },
          async dispose() {},
        }
      },
    })

    await runtime.executeTask(holder.id)
    await waitFor(() => started.length === 1)
    // queued 会因锁冲突被 pump 反复看到；修复前每一轮都要打一次平台。
    await runtime.executeTask(queued.id)
    await new Promise(resolve => setTimeout(resolve, 60))
    workers.releaseTask(holder.id)
    await waitFor(() => started.includes(queued.id))
    workers.releaseAll()
    await waitFor(async () => (await manager.getAllTasks()).every(task => task.activeRunId === null))

    assert.deepEqual(
      authorizations,
      ['employee-a', 'employee-a'],
      `每个 run 只应授权一次，实际 ${authorizations.length} 次`,
    )
    // 入队前授权拿到的配置必须随条目走到 worker，否则技能路径在排队后就丢了。
    assert.equal(contexts.length, 2)
    for (const context of contexts) {
      assert.deepEqual(context.additionalSkillPaths, skillPaths, `${context.taskId} 丢了技能路径`)
    }
  })
})

describe('C6 — 事件序号分配是 O(n^2) 文件读，且失败被静默吞掉', () => {
  const RUN = { taskId: 'task-seq', runId: 'run-seq', subscriptionId: 'employee-a' }

  async function seedRun(userData: string, store: TaskRunStore): Promise<void> {
    await store.create(SCOPE, {
      ...RUN,
      modelId: 'model-a',
      runtimeKey: 'employee-a:model-a',
      workspaceDir: userData,
      prompt: 'prompt',
    })
  }

  function delta(text: string) {
    return { ...RUN, sequence: 0, type: 'text_delta' as const, occurredAt: Date.now(), data: { text } }
  }

  it('continues the sequence after a restart instead of restarting from 1', async () => {
    const userData = await makeUserDataDir()
    const first = new TaskRunStore(userData)
    await seedRun(userData, first)
    for (let index = 0; index < 5; index += 1) await first.events.appendEvent(SCOPE, delta(`a-${index}`))

    // 新实例 = 进程重启后续写。游标必须从文件尾部重建，否则序号会从 1 重来并撞号。
    const second = new TaskRunStore(userData)
    assert.equal((await second.events.appendEvent(SCOPE, delta('b-0'))).sequence, 6)

    const timeline = await second.events.getTimeline(SCOPE, RUN.taskId, RUN.runId)
    assert.deepEqual(timeline.map(event => event.sequence), [1, 2, 3, 4, 5, 6])
  })

  it('recovers the highest sequence from a file larger than the tail budget', async () => {
    const userData = await makeUserDataDir()
    const store = new TaskRunStore(userData)
    await seedRun(userData, store)
    // 每条约 30KB，三条就超过 64KB 的尾部预算，回读时开头的半行会被切掉。
    for (let index = 0; index < 3; index += 1) await store.events.appendEvent(SCOPE, delta('x'.repeat(30_000)))

    const restarted = new TaskRunStore(userData)
    assert.equal((await restarted.events.appendEvent(SCOPE, delta('after'))).sequence, 4, '尾部回读没拿到最大序号')
  })

  it('reports a failed event append instead of leaving an unhandled rejection', async () => {
    const userData = await makeUserDataDir()
    const manager = new TaskManager(userData)
    await manager.initialize()
    await manager.setCurrentUser('member-a', 'enterprise-a')
    const task = await manager.createTask('doomed', 'prompt', undefined, 'employee-a')

    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    try {
      const runtime = new TaskRuntime({
        taskManager: manager,
        taskRunStore: new TaskRunStore(userData),
        getRefreshToken: () => 'refresh-token',
        onAuthenticationRequired: () => {},
        onEvent: () => {},
        onApprovalRequest: () => {},
        resolveEmployee: id => EMPLOYEES[id] ?? null,
        createWorker: options => ({
          async run() {
            // subscriptionId 与持久化的 run 不符 -> appendEvent 抛 TaskScopeError。
            await options.onEvent({
              taskId: options.context.taskId,
              runId: options.context.runId,
              subscriptionId: 'employee-imposter',
              sequence: 0,
              type: 'text_delta',
              occurredAt: Date.now(),
              data: { text: 'nope' },
            })
          },
          async abort() {},
          async dispose() {},
        }),
      })

      await runtime.executeTask(task.id)
      await waitFor(async () => (await manager.getTask(task.id))?.activeRunId === null)
      await new Promise(resolve => setTimeout(resolve, 80))

      assert.equal((await manager.getTask(task.id))?.status, TaskStatus.FAILED)
      assert.deepEqual(unhandled, [], '事件落盘失败变成了未处理拒绝')
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })
})

describe('C8 — setCurrentUser 绕过 mutationChain，在途 commit 会写错 scope', () => {
  /** save 可暂停的 store：用来把一次 commit 停在写盘那一刻。 */
  function gatedStore(userData: string) {
    const inner = new TaskStore(userData)
    let gate: Promise<void> | null = null
    let openGate: (() => void) | null = null
    const store: TaskStorePort = {
      initialize: () => inner.initialize(),
      load: scope => inner.load(scope),
      async save(scope, tasks) {
        if (gate) {
          const waiting = gate
          gate = null
          await waiting
        }
        await inner.save(scope, tasks)
      },
    }
    return {
      store,
      inner,
      blockNextSave: () => { gate = new Promise<void>(resolve => { openGate = resolve }) },
      release: () => { openGate?.(); openGate = null },
    }
  }

  it('does not write the new scope snapshot into the previous scope file', async () => {
    const userData = await makeUserDataDir()
    const gated = gatedStore(userData)
    const manager = new TaskManager(userData, null, gated.store)
    await manager.initialize()
    await manager.setCurrentUser('member-a', 'enterprise-a')
    const task = await manager.createTask('a-task', 'prompt')

    gated.blockNextSave()
    const pendingCommit = manager.addTaskLog(task.id, 'from-a')
    await new Promise(resolve => setTimeout(resolve, 30))

    // 修复前这次切换不排队：它会清空 tasks、装载 B 的空列表，
    // 随后被放行的 commit 拿着 B 的快照写进 A 的文件，A 的任务凭空消失。
    const switching = manager.setCurrentUser('member-b', 'enterprise-a')
    await new Promise(resolve => setTimeout(resolve, 30))
    gated.release()
    await Promise.all([pendingCommit, switching])

    assert.deepEqual((await manager.getAllTasks()).map(item => item.title), [], 'B 的视图不该看到 A 的任务')

    const persistedA = await gated.inner.load({ memberId: 'member-a', enterpriseId: 'enterprise-a' })
    assert.equal(persistedA.length, 1, 'A 的任务被在途 commit 抹掉了')
    assert.deepEqual(persistedA[0]?.logs.map(log => log.message), ['from-a'])
  })

  it('discards a queued commit once the scope generation moved on', async () => {
    const userData = await makeUserDataDir()
    const gated = gatedStore(userData)
    const manager = new TaskManager(userData, null, gated.store)
    await manager.initialize()
    await manager.setCurrentUser('member-a', 'enterprise-a')
    const task = await manager.createTask('a-task', 'prompt')

    // 第一条占住写链并停在写盘处，第二条排在它后面还没开始。
    gated.blockNextSave()
    const first = manager.addTaskLog(task.id, 'first')
    await new Promise(resolve => setTimeout(resolve, 30))
    const second = manager.addTaskLog(task.id, 'second')

    // clearCurrentUser 是同步的（认证失效路径会调它），世代号必须同步递增，
    // 否则排在后面的 commit 会在已经清空的状态上继续写。
    manager.clearCurrentUser()
    gated.release()
    await Promise.allSettled([first, second])

    const persisted = await gated.inner.load({ memberId: 'member-a', enterpriseId: 'enterprise-a' })
    assert.deepEqual(
      persisted[0]?.logs.map(log => log.message),
      ['first'],
      '世代号变化后排队的 commit 仍然落盘了',
    )
  })
})

describe('C9 — check-then-commit 会歪曲错误码，并留下竞态窗口', () => {
  it('maps a rejected state transition to INVALID_STATE, not INTERNAL_ERROR', async () => {
    const userData = await makeUserDataDir()
    const manager = new TaskManager(userData)
    await manager.initialize()
    await manager.setCurrentUser('member-a', 'enterprise-a')
    const task = await manager.createTask('t', 'prompt', undefined, 'employee-a')

    await manager.admitTask(task.id, 'run-a')
    await manager.settleTaskRun(task.id, 'run-a', TaskStatus.PAUSED)

    // PAUSED 只能去 PENDING / INTERRUPTED。抛出的必须是可识别的
    // InvalidTaskTransitionError，main.ts 的 taskError 才能把它映射成 INVALID_STATE；
    // 原来它落到最后一行变成 INTERNAL_ERROR。
    await assert.rejects(
      () => manager.updateTaskStatus(task.id, TaskStatus.COMPLETED),
      (error: unknown) => {
        assert.equal(error instanceof InvalidTaskTransitionError, true, `实际抛出 ${(error as Error).name}`)
        assert.equal((error as InvalidTaskTransitionError).from, TaskStatus.PAUSED)
        assert.equal((error as InvalidTaskTransitionError).to, TaskStatus.COMPLETED)
        return true
      },
    )
  })

  it('does not delete a task that was admitted after the eligibility check', async () => {
    const userData = await makeUserDataDir()
    const manager = new TaskManager(userData)
    await manager.initialize()
    await manager.setCurrentUser('member-a', 'enterprise-a')
    const task = await manager.createTask('t', 'prompt', undefined, 'employee-a')
    await manager.admitTask(task.id, 'run-a')
    await manager.settleTaskRun(task.id, 'run-a', TaskStatus.FAILED, 'boom')

    // 终态且无 active run -> 可删。并发再准入一次：谁先谁后都行，但结果必须自洽——
    // 修复前 deleteTask 在闭包外判断，删除可以落在准入之后，于是"任务已删除"与
    // "准入成功"同时成立。
    const [deletion, admission] = await Promise.allSettled([
      manager.deleteTask(task.id),
      (async () => {
        await manager.updateTaskStatus(task.id, TaskStatus.PENDING)
        await manager.admitTask(task.id, 'run-b')
      })(),
    ])
    const survivor = await manager.getTask(task.id)
    const deleted = deletion.status === 'fulfilled' && deletion.value
    if (deleted) {
      assert.equal(survivor, null, 'deleteTask 报告删除成功，任务却还在')
      assert.equal(admission.status, 'rejected', '任务已被删除，准入却报告成功')
    } else {
      assert.notEqual(survivor, null, '未报告删除，任务却不见了')
      assert.equal(admission.status, 'fulfilled')
      assert.equal(survivor?.activeRunId, 'run-b')
    }
  })

  it('appends a file exactly once when two callers race', async () => {
    const userData = await makeUserDataDir()
    const manager = new TaskManager(userData)
    await manager.initialize()
    await manager.setCurrentUser('member-a', 'enterprise-a')
    const task = await manager.createTask('t', 'prompt')

    await Promise.all([
      manager.addTaskFile(task.id, 'out/report.md'),
      manager.addTaskFile(task.id, join(task.workDir!, 'out', 'report.md')),
      manager.addTaskFile(task.id, './out/../out/report.md'),
    ])

    const stored = await manager.getTask(task.id)
    assert.deepEqual(stored?.files, ['out/report.md'], '并发调用把同一个文件追加了多次')
    assert.equal(stored?.logs.filter(log => log.message.includes('out/report.md')).length, 1)
  })

  it('persists managed CAD results with the run that generated them', async () => {
    const userData = await makeUserDataDir()
    const manager = new TaskManager(userData)
    await manager.initialize()
    await manager.setCurrentUser('member-a', 'enterprise-a')
    const task = await manager.createTask('CAD', '生成外壳')
    const signal = new AbortController().signal
    await manager.admitTask(task.id, 'box-run')
    await manager.updateTaskStatus(task.id, TaskStatus.RUNNING)
    await Promise.all([
      manager.addTaskFile(task.id, 'box.step', undefined, { runId: 'box-run', signal }),
      manager.addTaskFile(task.id, 'box.step', undefined, { runId: 'box-run', signal }),
    ])
    await manager.settleTaskRun(task.id, 'box-run', TaskStatus.COMPLETED)
    await manager.updateTaskStatus(task.id, TaskStatus.PENDING)
    await manager.admitTask(task.id, 'gear-run')
    await manager.addTaskFile(task.id, 'gear.step', undefined, { runId: 'gear-run', signal })
    await manager.addTaskFile(task.id, 'wrong.step', undefined, { runId: 'box-run', signal })
    const reloaded = new TaskManager(userData)
    await reloaded.initialize()
    await reloaded.setCurrentUser('member-a', 'enterprise-a')
    const result = await reloaded.getTask(task.id)
    assert.deepEqual(result?.files, ['box.step', 'gear.step'])
    assert.deepEqual(result?.conversationFileDeliveries, [
      { runId: 'box-run', fileIndexes: [0] }, { runId: 'gear-run', fileIndexes: [1] },
    ])
  })

  it('reuses the stored index for verified alternate paths without merging distinct files', async () => {
    const userData = await makeUserDataDir()
    const work = join(userData, 'work')
    const alias = join(userData, 'alias')
    await mkdir(join(work, 'other'), { recursive: true })
    await symlink(work, alias, process.platform === 'win32' ? 'junction' : 'dir')
    await writeFile(join(work, 'Report.md'), 'same')
    await writeFile(join(work, 'other', 'Report.md'), 'different')
    const manager = new TaskManager(userData)
    await manager.initialize()
    await manager.setCurrentUser('member-a', 'enterprise-a')
    const task = await manager.createTask('t', 'prompt', alias)
    await manager.addTaskFile(task.id, 'other/Report.md')
    await manager.addTaskFile(task.id, 'Report.md')
    const indices: number[] = []
    const register = (path: string) => manager.addTaskFile(task.id, path, async (_task, stored, index) => {
      assert.equal(stored, 'Report.md')
      indices.push(index)
      return undefined
    })
    const alternate = process.platform === 'win32' ? 'REPORT.MD' : 'Report.md'
    await Promise.all([register(join(await realpath(work), alternate)), register(join(alias, alternate))])
    assert.deepEqual(indices, [1, 1])
    assert.deepEqual((await manager.getTask(task.id))?.files, ['other/Report.md', 'Report.md'])
  })
})



describe('stopped task deletion', () => {
  for (const status of [TaskStatus.PAUSED, TaskStatus.INTERRUPTED]) {
    it(`deletes an inactive ${status} task and persists the deletion`, async () => {
      const userData = await makeUserDataDir()
      const manager = new TaskManager(userData)
      await manager.initialize()
      await manager.setCurrentUser('member-a', 'enterprise-a')
      const task = await manager.createTask('stopped', 'prompt')
      await manager.updateTaskStatus(task.id, status)

      assert.equal(await manager.deleteTask(task.id), true)
      assert.equal(await manager.getTask(task.id), null)
      const reloaded = new TaskManager(userData)
      await reloaded.initialize()
      await reloaded.setCurrentUser('member-a', 'enterprise-a')
      assert.equal(await reloaded.getTask(task.id), null)
    })

    it(`retains a ${status} task until its active run is released`, async () => {
      const manager = new TaskManager(await makeUserDataDir())
      await manager.initialize()
      await manager.setCurrentUser('member-a', 'enterprise-a')
      const task = await manager.createTask('stopping', 'prompt')
      await manager.admitTask(task.id, 'active-run')
      await manager.updateTaskStatus(task.id, status)

      assert.equal(await manager.deleteTask(task.id), false)
      assert.equal((await manager.getTask(task.id))?.activeRunId, 'active-run')
    })
  }

  it('deletes pending work and removes a stale execution status without a run', async () => {
    const manager = new TaskManager(await makeUserDataDir())
    await manager.initialize()
    await manager.setCurrentUser('member-a', 'enterprise-a')
    const task = await manager.createTask('active', 'prompt')
    assert.equal(await manager.deleteTask(task.id), true)
    assert.equal(await manager.getTask(task.id), null)
    const staleRunning = await manager.createTask('stale', 'prompt')
    await manager.updateTaskStatus(staleRunning.id, TaskStatus.RUNNING)
    assert.equal(await manager.deleteTask(staleRunning.id), true)
    assert.equal(await manager.getTask(staleRunning.id), null)

    const admitted = await manager.createTask('admitted', 'prompt')
    await manager.admitTask(admitted.id, 'active-run')
    assert.equal(await manager.deleteTask(admitted.id), false)
    assert.equal((await manager.getTask(admitted.id))?.activeRunId, 'active-run')

    const failed = await manager.createTask('start-failed', 'prompt')
    await manager.recordStartFailure(failed.id, 'worker startup failed')
    assert.equal(await manager.deleteTask(failed.id), true)
    assert.equal(await manager.getTask(failed.id), null)
  })

  it('does not delete a running task while its run is still admitted', async () => {
    const manager = new TaskManager(await makeUserDataDir())
    await manager.initialize()
    await manager.setCurrentUser('member-a', 'enterprise-a')
    const task = await manager.createTask('active', 'prompt')
    await manager.admitTask(task.id, 'active-run')
    await manager.updateTaskStatus(task.id, TaskStatus.RUNNING)
    assert.equal(await manager.deleteTask(task.id), false)
    assert.equal((await manager.getTask(task.id))?.activeRunId, 'active-run')
  })
})
