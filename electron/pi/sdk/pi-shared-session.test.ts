import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { Value } from 'typebox/value'
import { localMediaTool } from './pi-local-media'
import { SharedPiSession } from './pi-shared-session'
import type { PiAgentEvent, PiAgentRuntime, PiAgentSession, PiAgentSessionConfig } from './pi-agent-runtime'

class FakeSession implements PiAgentSession {
  readonly sessionId: string
  readonly sessionFile = 'task-session.jsonl'
  prompts: string[] = []
  disposed = 0
  aborted = 0
  private listeners = new Set<(event: PiAgentEvent) => void>()

  constructor(id: string) { this.sessionId = id }
  prompt(text: string): Promise<void> { this.prompts.push(text); return Promise.resolve() }
  abort(): Promise<void> { this.aborted++; return Promise.resolve() }
  subscribe(listener: (event: PiAgentEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  dispose(): Promise<void> { this.disposed++; return Promise.resolve() }
  emit(event: PiAgentEvent): void { for (const listener of this.listeners) listener(event) }
}

describe('SharedPiSession', () => {
  it('reopens a persisted session without restoring local file grants across turns', async () => {
    const configs: PiAgentSessionConfig[] = []
    const adapter = new SharedPiSession({ async createSession(config) { configs.push(config); return new FakeSession(`session-${configs.length}`) } })
    const config: PiAgentSessionConfig = { runId: 'first', modelId: 'model', gatewayUrl: 'g', workspaceDir: 'w', agentDir: 'a', sessionDir: 's', getAccessToken: async () => 'token', authorizeTool: async () => false,
      toolPolicy: { preset: 'workspace-edit', allowedTools: ['write'], allowedPaths: [], deniedPaths: [], commandPolicy: 'disabled', approvalMode: 'confirm-each', workspaceDir: 'w', fileAccess: 'local' } }
    try {
      const first = await adapter.open(config)
      const second = await adapter.open({ ...config, runId: 'second', toolPolicy: { ...config.toolPolicy!, fileAccess: 'workspace' } })
      assert.notEqual(first, second)
      assert.equal(configs[1]?.toolPolicy?.fileAccess, 'workspace')
      assert.equal(configs[1]?.resumeSessionFile, 'task-session.jsonl')
    } finally { await adapter.dispose() }
  })
  it('adds and removes WeChat sending without losing the shared conversation history', async () => {
    const configs: PiAgentSessionConfig[] = []
    const adapter = new SharedPiSession({ async createSession(config) { configs.push(config); return new FakeSession(`session-${configs.length}`) } })
    const config: PiAgentSessionConfig = { runId: 'first', modelId: 'model', gatewayUrl: 'g', workspaceDir: 'w', agentDir: 'a', sessionDir: 's', getAccessToken: async () => 'token', authorizeTool: async () => false }
    try {
      const first = await adapter.open(config)
      const allowed = await adapter.open({ ...config, runId: 'allowed', sendWechat: async () => ({ sent: true }) })
      assert.notEqual(first, allowed)
      assert.ok(configs[1].sendWechat)
      assert.notEqual(await adapter.open({ ...config, runId: 'next' }), allowed)
      assert.equal(configs[2].sendWechat, undefined)
      assert.equal(configs[2].resumeSessionFile, 'task-session.jsonl')
    } finally { await adapter.dispose() }
  })
  it('uses only the active turn approval handler for a reused conversation', async () => {
    const configs: PiAgentSessionConfig[] = []
    const adapter = new SharedPiSession({ async createSession(config) { configs.push(config); return new FakeSession('shared') } })
    const config: PiAgentSessionConfig = { runId: 'first', modelId: 'model', gatewayUrl: 'g', workspaceDir: 'w', agentDir: 'a', sessionDir: 's', getAccessToken: async () => 'token', authorizeTool: async () => false }
    const request = { toolName: 'mcp__playwright__browser_set_mode', input: { operation: 'manual-handoff' } }
    try {
      const browser = { browserArtifactTaskId: 'task-a', browserProfileScopeDir: 'task-state-a' }
      const first = await adapter.open({ ...config, ...browser })
      assert.equal(await configs[0].authorizeTool(request), false)
      assert.equal(await adapter.open({ ...config, ...browser, runId: 'second', authorizeTool: async () => true }), first)
      assert.equal(await configs[0].authorizeTool(request), true)
      const changed = await adapter.open({ ...config, ...browser, browserProfileScopeDir: 'task-state-b', runId: 'changed-profile' })
      assert.notEqual(changed, first)
      assert.equal(await configs[0].authorizeTool(request), false)
      const restricted = await adapter.open({ ...config, ...browser, browserProfileScopeDir: 'task-state-b', runId: 'restricted',
        toolPolicy: { preset: 'read-only', allowedTools: ['read'], allowedPaths: [], deniedPaths: [], commandPolicy: 'disabled',
          approvalMode: 'confirm-each', workspaceDir: 'w' } })
      assert.notEqual(restricted, changed)
      assert.notEqual(await adapter.open({ ...config, runId: 'unbound' }), restricted)
    } finally { await adapter.dispose() }
  })
  it('uses the current turn media binding without reopening the same conversation', async () => {
    const configs: PiAgentSessionConfig[] = []
    const adapter = new SharedPiSession({ async createSession(config) { configs.push(config); return new FakeSession(`session-${configs.length}`) } })
    const config: PiAgentSessionConfig = { runId: 'first', modelId: 'model-a', gatewayUrl: 'g', workspaceDir: 'w', agentDir: 'a', sessionDir: 's', getAccessToken: async () => 'token', authorizeTool: async () => false }
    try {
      const first = await adapter.open({ ...config, localMedia: { execute: async () => 'first' } })
      assert.equal(await configs[0].localMedia?.execute({}), 'first')
      assert.equal(await adapter.open({ ...config, runId: 'second', localMedia: { execute: async () => 'second' } }), first)
      assert.equal(await configs[0].localMedia?.execute({}), 'second')
      assert.notEqual(await adapter.open({ ...config, runId: 'third' }), first)
      assert.equal(configs[1].localMedia, undefined)
      await adapter.open({ ...config, runId: 'fourth', localMedia: { execute: async () => 'new binding' } })
      await assert.rejects(configs[0].localMedia!.execute({}), /本轮无法使用/)
    } finally { await adapter.dispose() }
  })
  it('registers brand motion and uses the active turn host and progress callback', async () => {
    const configs: PiAgentSessionConfig[] = []
    const adapter = new SharedPiSession({ async createSession(config) { configs.push(config); return new FakeSession('shared') } })
    const config: PiAgentSessionConfig = { runId: 'first', modelId: 'model', gatewayUrl: 'g', workspaceDir: 'w', agentDir: 'a', sessionDir: 's', getAccessToken: async () => 'token', authorizeTool: async () => false }
    const input = { operation: 'brand_motion', brandMotion: { template: 'brand-title-v1', placement: 'intro', title: 'Product demo', accent: '#66D8B3' }, intermediate: true }
    const signal = new AbortController().signal
    const progress = { phase: 'render', percent: 42 } as const
    const updates: unknown[] = []
    try {
      const first = await adapter.open({ ...config, localMedia: { brandMotion: true, execute: async () => assert.fail('Inactive turn host executed') } })
      const tool = localMediaTool(configs[0].localMedia!)
      assert.ok(Value.Check(tool.parameters, input), 'the tool schema accepts brand_motion')
      const second = await adapter.open({ ...config, runId: 'second', localMedia: { brandMotion: true, async execute(received, receivedSignal, onProgress) {
        assert.deepEqual(received, input)
        assert.equal(receivedSignal, signal)
        onProgress?.(progress)
        return { attachmentId: 'intro' }
      } } })
      assert.equal(second, first)
      assert.equal(configs.length, 1)
      const result = await tool.execute('media-call', input, signal, update => updates.push(update.details), {} as never)
      assert.deepEqual(updates, [{ localMediaProgress: progress }])
      assert.deepEqual(result.content, [{ type: 'text', text: JSON.stringify({ attachmentId: 'intro' }) }])
    } finally { await adapter.dispose() }
  })
  it('rebuilds the media schema on brand motion capability changes and retains history', async () => {
    const configs: PiAgentSessionConfig[] = []
    const adapter = new SharedPiSession({ async createSession(config) { configs.push(config); return new FakeSession(`session-${configs.length}`) } })
    const config: PiAgentSessionConfig = { runId: 'first', modelId: 'model', gatewayUrl: 'g', workspaceDir: 'w', agentDir: 'a', sessionDir: 's', getAccessToken: async () => 'token', authorizeTool: async () => false }
    const input = { operation: 'brand_motion', brandMotion: { template: 'brand-title-v1', placement: 'outro', title: 'Thanks', accent: '#66D8B3' } }
    const localMedia = { execute: async () => 'available' }
    try {
      const first = await adapter.open({ ...config, localMedia }) as FakeSession
      const originalTool = localMediaTool(configs[0].localMedia!)
      assert.equal(Value.Check(originalTool.parameters, input), false)
      const enabled = await adapter.open({ ...config, runId: 'enabled', localMedia: { ...localMedia, brandMotion: true } }) as FakeSession
      assert.notEqual(enabled, first)
      assert.equal(first.disposed, 1)
      assert.equal(configs[1].resumeSessionFile, first.sessionFile)
      await assert.rejects(originalTool.execute('old-call', { operation: 'list' }, undefined, undefined, {} as never), /本轮无法使用/)
      const brandTool = localMediaTool(configs[1].localMedia!)
      assert.ok(Value.Check(brandTool.parameters, input))

      const disabled = await adapter.open({ ...config, runId: 'disabled', localMedia })
      assert.notEqual(disabled, enabled)
      assert.equal(enabled.disposed, 1)
      assert.equal(configs[2].resumeSessionFile, first.sessionFile)
      const currentTool = localMediaTool(configs[2].localMedia!)
      assert.equal(Value.Check(currentTool.parameters, input), false)
      assert.ok(Value.Check(currentTool.parameters, { operation: 'list' }))
      await assert.rejects(brandTool.execute('old-brand-call', input, undefined, undefined, {} as never), /本轮无法使用/)
    } finally { await adapter.dispose() }
  })
  it('rebuilds the tool schema when overlay support changes without losing conversation history', async () => {
    const configs: PiAgentSessionConfig[] = []
    const adapter = new SharedPiSession({ async createSession(config) { configs.push(config); return new FakeSession(`session-${configs.length}`) } })
    const config: PiAgentSessionConfig = { runId: 'first', modelId: 'model', gatewayUrl: 'g', workspaceDir: 'w', agentDir: 'a', sessionDir: 's', getAccessToken: async () => 'token', authorizeTool: async () => false }
    const input = { operation: 'compose', motionLayers: [{ id: 'caption', kind: 'subtitle', text: 'Caption', startMs: 1000, endMs: 1500 }] }
    const brandMotion = { brandMotion: true as const, execute: async () => 'available' }
    try {
      const first = await adapter.open({ ...config, localMedia: brandMotion }) as FakeSession
      assert.equal(Value.Check(localMediaTool(configs[0].localMedia!).parameters, input), false)
      const enabled = await adapter.open({ ...config, runId: 'enabled', localMedia: { ...brandMotion, motionLayers: true } })
      assert.notEqual(enabled, first)
      assert.equal(configs[1].resumeSessionFile, first.sessionFile)
      const tool = localMediaTool(configs[1].localMedia!)
      assert.ok(Value.Check(tool.parameters, input))
      assert.equal(Value.Check(tool.parameters, { ...input, motionLayers: [{ ...input.motionLayers[0], html: '<script>' }] }), false)
      await adapter.open({ ...config, runId: 'disabled', localMedia: brandMotion })
      await assert.rejects(tool.execute('stale-overlay', input, undefined, undefined, {} as never), /本轮无法使用/)
      assert.equal(Value.Check(localMediaTool(configs[2].localMedia!).parameters, input), false)
    } finally { await adapter.dispose() }
  })
  it('gates path import in shared session schemas and dispatches it to the current turn', async () => {
    const configs: PiAgentSessionConfig[] = []
    const adapter = new SharedPiSession({ async createSession(config) { configs.push(config); return new FakeSession(`session-${configs.length}`) } })
    const config: PiAgentSessionConfig = { runId: 'first', modelId: 'model', gatewayUrl: 'g', workspaceDir: 'w', agentDir: 'a', sessionDir: 's', getAccessToken: async () => 'token', authorizeTool: async () => false }
    const input = { operation: 'import_path', path: 'C:/work/clip.mp4' }
    const receipt = { attachmentId: 'path_clip', displayName: 'clip.mp4', kind: 'video' }
    const localMedia = { execute: async () => assert.fail('Inactive turn host executed') }
    try {
      const first = await adapter.open({ ...config, localMedia })
      assert.equal(Value.Check(localMediaTool(configs[0].localMedia!).parameters, input), false)
      const enabled = await adapter.open({ ...config, runId: 'enabled', localMedia: { ...localMedia, pathImport: true } })
      assert.notEqual(enabled, first)
      const tool = localMediaTool(configs[1].localMedia!)
      assert.ok(Value.Check(tool.parameters, input))
      assert.equal(await adapter.open({ ...config, runId: 'second', localMedia: { pathImport: true, async execute(received) {
        assert.deepEqual(received, input)
        return receipt
      } } }), enabled)
      const result = await tool.execute('path-call', input, undefined, undefined, {} as never)
      assert.deepEqual(result.content, [{ type: 'text', text: JSON.stringify(receipt) }])
      await adapter.open({ ...config, runId: 'disabled', localMedia })
      assert.equal(Value.Check(localMediaTool(configs[2].localMedia!).parameters, input), false)
      await assert.rejects(tool.execute('stale-path-call', input, undefined, undefined, {} as never), /本轮无法使用/)
    } finally { await adapter.dispose() }
  })
  it('changes model while resuming the same conversation file', async () => {
    const configs: PiAgentSessionConfig[] = []
    const adapter = new SharedPiSession({ async createSession(config) { configs.push(config); return new FakeSession(`session-${configs.length}`) } })
    const config: PiAgentSessionConfig = { runId: 'first', modelId: 'model-a', gatewayUrl: 'g', workspaceDir: 'w', agentDir: 'a', sessionDir: 's', getAccessToken: async () => 'token', authorizeTool: async () => false }
    try {
      const first = await adapter.open(config) as FakeSession
      const second = await adapter.open({ ...config, runId: 'second', modelId: 'model-b' })
      assert.notEqual(first, second)
      assert.equal(first.disposed, 1)
      assert.equal(configs[1].modelId, 'model-b')
      assert.equal(configs[1].resumeSessionFile, first.sessionFile)
      assert.equal(await adapter.open({ ...config, modelId: 'model-b' }), second)
      await adapter.reset()
      await adapter.open({ ...config, modelId: 'model-b', resumeSessionFile: 'old-file.jsonl' })
      assert.equal(configs[2].resumeSessionFile, first.sessionFile)
    } finally { await adapter.dispose() }
  })
  it('rebuilds tools after connector authorization changes while retaining history', async () => {
    const configs: PiAgentSessionConfig[] = []
    const adapter = new SharedPiSession({ async createSession(config) { configs.push(config); return new FakeSession(`session-${configs.length}`) } })
    const config: PiAgentSessionConfig = { runId: 'run', modelId: 'model', gatewayUrl: 'g', workspaceDir: 'w', agentDir: 'a', sessionDir: 's', getAccessToken: async () => 'token', authorizeTool: async () => false }
    try {
      const first = await adapter.open(config) as FakeSession
      const connected = await adapter.open({ ...config, connectorBinding: { revision: 'authorized', servers: [], fetch } }) as FakeSession
      assert.notEqual(first, connected)
      assert.equal(first.disposed, 1)
      assert.equal(configs[1].resumeSessionFile, first.sessionFile)
      assert.notEqual(await adapter.open(config), connected)
      assert.equal(connected.disposed, 1)
    } finally { await adapter.dispose() }
  })
  it('recreates a session on vision capability changes while retaining history', async () => {
    const configs: PiAgentSessionConfig[] = []
    const adapter = new SharedPiSession({ async createSession(config) {
      configs.push(config)
      return new FakeSession(`session-${configs.length}`)
    } })
    const config: PiAgentSessionConfig = { runId: 'run', modelId: 'model', gatewayUrl: 'g', workspaceDir: 'w', agentDir: 'a', sessionDir: 's', getAccessToken: async () => 'token', authorizeTool: async () => false }
    try {
      const first = await adapter.open(config) as FakeSession
      assert.equal(await adapter.open({ ...config, vision: null }), first)
      const textOnly = await adapter.open({ ...config, vision: false }) as FakeSession
      assert.notEqual(textOnly, first)
      assert.equal(first.disposed, 1)
      assert.equal(configs[1].vision, false)
      assert.equal(configs[1].resumeSessionFile, first.sessionFile)
      assert.equal(await adapter.open({ ...config, vision: false }), textOnly)
      assert.notEqual(await adapter.open({ ...config, vision: true }), textOnly)
      assert.equal(textOnly.disposed, 1)
    } finally { await adapter.dispose() }
  })
  it('reuses one session and rebuilds on employee switch with the same file', async () => {
    const sessions: FakeSession[] = []
    const configs: PiAgentSessionConfig[] = []
    const runtime: PiAgentRuntime = {
      createSession: async config => {
        configs.push(config)
        const session = new FakeSession(`session-${sessions.length + 1}`)
        sessions.push(session)
        return session
      },
    }
    const adapter = new SharedPiSession(runtime)
    const events: string[] = []
    const unsubscribe = adapter.subscribe(event => events.push(event.type))
    const first = await adapter.open({ runId: 'run-1', modelId: 'm1', gatewayUrl: 'g', workspaceDir: 'w', agentDir: 'a', sessionDir: 's', getAccessToken: async () => 'x', authorizeTool: async () => true }) as FakeSession
    const same = await adapter.open({ runId: 'run-2', modelId: 'm1', gatewayUrl: 'g', workspaceDir: 'w', agentDir: 'a', sessionDir: 's', getAccessToken: async () => 'x', authorizeTool: async () => true })
    assert.equal(first, same)
    sessions[0].emit({ type: 'turn_start', data: {} })
    assert.deepEqual(events, ['turn_start'])

    const second = await adapter.switchEmployee({ runId: 'run-3', modelId: 'm2', gatewayUrl: 'g', workspaceDir: 'w', agentDir: 'a', sessionDir: 's', getAccessToken: async () => 'x', authorizeTool: async () => true }) as FakeSession
    assert.notEqual(second, first)
    assert.equal(sessions[0].aborted, 1)
    assert.equal(sessions[0].disposed, 1)
    assert.equal(configs[1].resumeSessionFile, 'task-session.jsonl')
    assert.ok(configs[0].browserOwner)
    assert.equal(configs[0].browserOwner, configs[1].browserOwner, 'employees share the conversation browser owner')
    second.emit({ type: 'agent_end', data: {} })
    assert.deepEqual(events, ['turn_start', 'agent_end'])
    unsubscribe()
    await adapter.dispose()
    await adapter.dispose()
    assert.equal(sessions[1].disposed, 1)
  })

  it('retains the browser owner across round resets and isolates other conversations', async () => {
    const configs: PiAgentSessionConfig[] = []
    const runtime: PiAgentRuntime = { createSession: async config => { configs.push(config); return new FakeSession('session') } }
    const config: PiAgentSessionConfig = { runId: 'run', modelId: 'm', gatewayUrl: 'g', workspaceDir: 'w', agentDir: 'a', sessionDir: 's', getAccessToken: async () => 'x', authorizeTool: async () => false }
    const first = new SharedPiSession(runtime)
    const other = new SharedPiSession(runtime)
    try {
      await first.open(config)
      await first.reset()
      await first.open(config)
      await other.open(config)
      assert.equal(configs[0].browserOwner, configs[1].browserOwner)
      assert.notEqual(configs[0].browserOwner, configs[2].browserOwner)
    } finally { await first.dispose(); await other.dispose() }
  })

  it('keeps healthy leases across turns but rebuilds a revoked browser binding without losing history', async () => {
    const configs: PiAgentSessionConfig[] = []
    let turns = 0
    const adapter = new SharedPiSession({ async createSession(config) {
      configs.push(config)
      const lease = await config.browserOwner!.acquire(config.workspaceDir, async () => ({ tools: [], permissions: new Map(),
        beginBrowserLease: () => { turns++ }, dispose: async () => undefined }))
      const session = new FakeSession(`session-${configs.length}`)
      session.dispose = lease.dispose
      return session
    } })
    const config: PiAgentSessionConfig = { runId: 'first', modelId: 'm', gatewayUrl: 'g', workspaceDir: 'w', agentDir: 'a', sessionDir: 's', getAccessToken: async () => 'x', authorizeTool: async () => false }
    try {
      const first = await adapter.open(config)
      assert.equal(await adapter.open({ ...config, runId: 'second' }), first)
      assert.equal(turns, 2)
      await adapter.closeBrowser()
      assert.notEqual(await adapter.open({ ...config, runId: 'third' }), first)
      assert.equal(configs[1].resumeSessionFile, first.sessionFile)
      assert.equal(turns, 3)
    } finally { await adapter.dispose() }
  })
})
