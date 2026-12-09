import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { attachConnectorTools, connectorWorkspaceOutput } from './pi-connector-tools'
import type { PiAgentSessionConfig } from './pi-agent-runtime'
import { CadgenWorkspaceRuntime } from '../../runtime/cadgen-workspace'
import type { McpRuntime } from './pi-mcp-client'
import type { ConnectorBinding } from '../../domain/connectors'
import { ConnectorInputError } from '../../domain/connectors'
import { evaluateToolCall } from '../../../pi-extension/guard'
import type { CloudDocumentResult } from '../../../src/shared/cloud-document-result'

test('CAD connector delivers the script and declared artifacts through the managed conversation result directory', async t => {
  const workspaceDir = await mkdtemp(join(await realpath(tmpdir()), 'csep-cadgen-output-'))
  t.after(() => rm(workspaceDir, { recursive: true, force: true }))
  await mkdir(join(workspaceDir, 'results'))
  const original = join(workspaceDir, 'results', 'base.step')
  await writeFile(original, 'existing file')
  const scope = { enterpriseId: 'e', memberId: 'm' }
  let record: unknown
  let runs = 0
  const provider = new CadgenWorkspaceRuntime({ read: async () => record, write: async (_scope, value) => { record = value } },
    () => scope, async () => process.execPath, async () => {}, async job => {
      runs++
      assert.deepEqual(job.formats, ['step', 'pdf'])
      return [{ format: 'step', bytes: Buffer.from('ISO-10303-21;') }, { format: 'pdf', bytes: Buffer.from('%PDF-1.7') }]
    })
  await provider.connect(scope)
  const binding = await provider.binding(scope)
  const registered: string[] = []
  const config = { workspaceDir, registerWrittenFile: async (file: string) => { registered.push(file) },
    toolPolicy: { workspaceDir, allowedTools: ['read', 'write'], allowedPaths: [], deniedPaths: [],
      fileAccess: 'workspace', preset: 'workspace-edit', commandPolicy: 'disabled', approvalMode: 'confirm-each',
      conversationOutput: { status: 'ready', relativePath: 'results' } } } satisfies Partial<PiAgentSessionConfig>
  const base: McpRuntime = { tools: [], permissions: new Map(), dispose: async () => {} }
  assert.equal(attachConnectorTools(base, binding, workspaceDir).tools.length, 0)
  const output = connectorWorkspaceOutput(config)
  assert.ok(output)
  await assert.rejects(output.publish('../outside.step', Buffer.from('x'), new AbortController().signal))
  const runtime = attachConnectorTools(base, binding, workspaceDir, undefined, undefined, output)
  assert.deepEqual(runtime.tools.map(tool => tool.name), ['cad_toolbox_reference', 'cad_toolbox_schema', 'cad_toolbox_execute'])
  assert.equal(runtime.permissions.get('cad_toolbox_execute'), 'confirm-each')
  const tool = runtime.tools.find(item => item.name === 'cad_toolbox_execute')!
  const code = 'print("model")'
  const input = { args: ['build', JSON.stringify({ name: 'base', formats: ['step', 'pdf'], code })] }
  const response = await tool.execute('build', input, undefined)
  assert.equal(response.details.isError, false)
  assert.deepEqual(JSON.parse(response.content[0].text).registeredFiles, ['results/base - 2.step', 'results/base.pdf', 'results/base.py'])
  assert.equal(await readFile(original, 'utf8'), 'existing file')
  assert.equal(await readFile(registered[2]!, 'utf8'), code)
  await provider.disconnect(scope)
  assert.equal((await tool.execute('revoked', input, undefined)).details.isError, true)
  assert.equal(runs, 1)
})

test('full DingTalk tools use registered approvals and preserve MCP tools and disposal', async () => {
  let disposed = false
  const base: McpRuntime = { tools: [], permissions: new Map(), dispose: async () => { disposed = true } }
  const binding: ConnectorBinding = { revision: '1', servers: [], fetch, commands: [{ id: 'dingtalk', name: '钉钉', instructions: { reference: 'reference', schema: 'schema', execute: 'execute' },
    reference: async () => 'official guide', schema: async () => ({ text: '{}', isError: false }),
    execute: async () => ({ text: 'uncertain', isError: true, executionUncertain: true }),
  }] }
  assert.equal(attachConnectorTools(base, undefined, '.'), base)
  const runtime = attachConnectorTools(base, binding, '.')
  assert.equal(runtime.tools.length, 3)
  const both = attachConnectorTools(base, { ...binding, commands: [...binding.commands!, { ...binding.commands![0], id: 'feishu', name: '飞书' }] }, '.')
  assert.deepEqual(both.tools.map(tool => tool.name), ['dingtalk_reference', 'dingtalk_schema', 'dingtalk_execute', 'feishu_reference', 'feishu_schema', 'feishu_execute'])
  assert.equal(both.permissions.get('feishu_execute'), 'confirm-each')
  const wecom = attachConnectorTools(base, { ...binding, commands: [{ ...binding.commands![0], id: 'wecom', name: '企业微信' }] }, '.')
  assert.deepEqual(wecom.tools.map(tool => tool.name), ['wecom_reference', 'wecom_schema', 'wecom_execute'])
  assert.equal(wecom.permissions.get('wecom_execute'), 'confirm-each')
  const tmeet = attachConnectorTools(base, { ...binding, commands: [{ ...binding.commands![0], id: 'tmeet', name: '腾讯会议' }] }, '.')
  assert.deepEqual(tmeet.tools.map(tool => tool.name), ['tmeet_reference', 'tmeet_schema', 'tmeet_execute'])
  assert.equal(tmeet.permissions.get('tmeet_execute'), 'confirm-each')
  const mail = attachConnectorTools(base, { ...binding, commands: [{ ...binding.commands![0], id: 'qqmail', name: 'QQ 邮箱' }] }, '.')
  assert.deepEqual(mail.tools.map(tool => tool.name), ['qqmail_reference', 'qqmail_schema', 'qqmail_execute'])
  const mailPolicy = { allowedTools: [...mail.permissions.keys()], allowedPaths: [], deniedPaths: [], commandPolicy: 'disabled' as const, approvalMode: 'confirm-each' as const, workspaceDir: '.' }
  assert.equal(evaluateToolCall('qqmail_execute', {}, mailPolicy, mail.permissions).requiresApproval, true)
  assert.equal(evaluateToolCall('qqmail_schema', {}, mailPolicy, mail.permissions).requiresApproval, false)
  const meetingPolicy = { allowedTools: [...tmeet.permissions.keys()], allowedPaths: [], deniedPaths: [], commandPolicy: 'disabled' as const, approvalMode: 'confirm-each' as const, workspaceDir: '.' }
  assert.equal(evaluateToolCall('tmeet_execute', {}, meetingPolicy, tmeet.permissions).requiresApproval, true)
  assert.equal(evaluateToolCall('tmeet_schema', {}, meetingPolicy, tmeet.permissions).requiresApproval, false)
  const policy = { allowedTools: [...runtime.permissions.keys()], allowedPaths: [], deniedPaths: [], commandPolicy: 'disabled' as const, approvalMode: 'confirm-each' as const, workspaceDir: '.' }
  assert.equal(evaluateToolCall('dingtalk_execute', {}, policy, runtime.permissions).requiresApproval, true)
  assert.equal(evaluateToolCall('dingtalk_schema', {}, policy, runtime.permissions).requiresApproval, false)
  const result = await runtime.tools[2].execute('id', { args: ['chat', 'send'] }, undefined)
  assert.equal(result.details.executionUncertain, true)
  const controller = new AbortController()
  let referenceSignal: AbortSignal | undefined
  binding.commands![0].reference = async (_path, signal) => { referenceSignal = signal; return 'guide' }
  await runtime.tools[0].execute('reference', { path: 'SKILL.md' }, controller.signal)
  assert.equal(referenceSignal, controller.signal)
  binding.commands![0].execute = async () => { throw new ConnectorInputError('请查询 dingtalk_schema。') }
  const invalid = await runtime.tools[2].execute('invalid', { args: ['auth', 'export'] }, undefined)
  assert.equal(invalid.details.isError, true)
  assert.match(JSON.stringify(invalid.content), /调用未执行.*dingtalk_schema/)
  binding.commands![0].execute = async () => { throw new Error('secret-credential-must-not-leak') }
  const failure = await runtime.tools[2].execute('failure', { args: ['contact', 'list'] }, undefined)
  assert.doesNotMatch(JSON.stringify(failure), /secret-credential/)
  await runtime.dispose()
  assert.equal(disposed, true)
})

test('connector tools register only successful cloud results and do not turn a local failure into a failed remote write', async () => {
  const document = { provider: 'kdocs', fileId: 'pdf-1', name: '测试.pdf', url: 'https://kdocs.cn/l/Pdf1' } as const
  const base: McpRuntime = { tools: [], permissions: new Map(), dispose: async () => {} }
  const confirmed = { text: document.url, isError: false, cloudDocument: document }
  const provider: NonNullable<ConnectorBinding['commands']>[number] = {
    id: 'kdocs', name: '金山文档', instructions: { reference: '', schema: '', execute: '' },
    reference: async () => '', schema: async () => confirmed, execute: async () => confirmed,
  }
  const binding: ConnectorBinding = { revision: '1', servers: [], fetch, commands: [provider] }
  const seen: CloudDocumentResult[] = []
  const [, schema, execute] = attachConnectorTools(base, binding, '.', undefined, async item => { seen.push(item) }).tools
  const input = { args: ['drive', 'create-file-with-content', '--json', '{}'] }
  await schema.execute('schema', { path: 'drive' }, undefined)
  const controller = new AbortController(); controller.abort()
  await execute.execute('aborted', input, controller.signal)
  provider.execute = async () => ({ ...confirmed, executionUncertain: true })
  await execute.execute('uncertain', input, undefined)
  provider.execute = async () => ({ ...confirmed, isError: true })
  await execute.execute('failed', input, undefined)
  assert.deepEqual(seen, [])
  provider.execute = async () => confirmed
  assert.equal((await execute.execute('confirmed', input, undefined)).details.isError, false)
  assert.deepEqual(seen, [document])
  const failing = attachConnectorTools(base, binding, '.', undefined, async () => { throw new Error('private disk path') }).tools[2]
  const result = await failing.execute('persistence-error', input, undefined)
  assert.equal(result.details.isError, false)
  assert.match(result.content[0].text, /不要重复创建/)
  assert.doesNotMatch(result.content[0].text, /private disk path/)
})
