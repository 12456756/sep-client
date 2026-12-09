import { randomUUID } from 'node:crypto'
import { link, realpath, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Type } from 'typebox'
import { z } from 'zod'
import { managedFileWriteAccess } from '../../../pi-extension/guard'
import { resolveWorkspaceResult } from '../../data/workspace-result-path'
import { ConnectorInputError } from '../../domain/connectors'
import type { ConnectorBinding, ConnectorCommandResult, ConnectorWorkspaceOutput, ScheduledToolExecution } from '../../domain/connectors'
import type { PiAgentSessionConfig } from './pi-agent-runtime'
import { mcpToolName, type McpRuntime, type McpToolResult } from './pi-mcp-client'

const executeInput = z.object({ args: z.array(z.string()).min(2).max(128) }).strict()
const toolPrefix = (id: string): string => id.replaceAll('-', '_')

export function connectorWorkspaceOutput(config: Pick<PiAgentSessionConfig,
  'workspaceDir' | 'toolPolicy' | 'registerWrittenFile' | 'scheduledTools' | 'assertToolCurrent'>): ConnectorWorkspaceOutput | undefined {
  const policy = config.toolPolicy
  const output = policy?.conversationOutput
  const register = config.registerWrittenFile
  if (!register || !policy?.fileAccess || policy.unattended || config.scheduledTools || output?.status !== 'ready' ||
    policy.workspaceDir !== config.workspaceDir || policy.preset === 'read-only' || !policy.allowedTools.includes('write')) return
  return {
    async publish(filename, bytes, signal) {
      if (!/^[\p{L}\p{N}][\p{L}\p{N}_ -]{0,63}\.(py|step|pdf)$/u.test(filename)) throw new Error('Invalid result name')
      const relativePath = output.relativePath + '/' + filename
      const path = managedFileWriteAccess(relativePath, policy)?.path
      if (!path) throw new Error('Result path denied')
      const parent = dirname(path)
      if (await realpath(parent) !== parent) throw new Error('Result directory changed')
      const temporary = join(parent, '.' + randomUUID() + '.tmp')
      signal.throwIfAborted()
      config.assertToolCurrent?.()
      await writeFile(temporary, bytes, { flag: 'wx', signal }).catch(async error => {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') await unlink(temporary).catch(() => undefined)
        throw error
      })
      try {
        if (managedFileWriteAccess(relativePath, policy)?.path !== path || await realpath(parent) !== parent) {
          throw new Error('Result directory changed')
        }
        signal.throwIfAborted()
        config.assertToolCurrent?.()
        await link(temporary, path)
      } finally { await unlink(temporary).catch(() => undefined) }
      try {
        signal.throwIfAborted()
        config.assertToolCurrent?.()
        const file = await resolveWorkspaceResult(config.workspaceDir, relativePath)
        if (file.path !== path || file.stat.size !== bytes.byteLength || file.stat.nlink !== 1) throw new Error('Result file changed')
        await register(path)
        return { path: relativePath, registered: true }
      } catch { return { path: relativePath, registered: false } }
    },
  }
}

export function attachConnectorTools(runtime: McpRuntime, binding: ConnectorBinding | undefined, workspaceDir: string, scheduled?: ScheduledToolExecution,
  registerCloudDocument?: PiAgentSessionConfig['registerCloudDocument'], output?: ConnectorWorkspaceOutput): McpRuntime {
  if (!binding) return runtime
  const permissions = new Map(runtime.permissions)
  const scheduledConnectorExecutors = new Set(runtime.scheduledConnectorExecutors)
  const remote = new Map(binding.servers.flatMap(server => server.enabledTools.map(name => [mcpToolName(server.name, name), {
    readOnly: binding.remoteReadOnlyTools?.[server.name]?.includes(name) === true,
    readDelivery: binding.remoteDeliveryReceipts?.[server.name]?.[name],
  }] as const)))
  const remoteTools = runtime.tools.map(tool => {
    const bound = remote.get(tool.name)
    if (!scheduled || !bound) return tool
    scheduledConnectorExecutors.add(tool.name)
    return { ...tool, async execute(id: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<McpToolResult> {
      const result = (value: ConnectorCommandResult): McpToolResult => ({ content: [{ type: 'text', text: value.text }],
        details: { serverName: 'connector', toolName: tool.name, isError: value.isError,
          ...(value.executionUncertain ? { executionUncertain: true as const } : {}) } })
      if (scheduled.isActive && !await scheduled.isActive(signal)) return result({ text: '本次定时任务已停止，未调用连接器。', isError: true })
      if (bound.readOnly) {
        const read = await tool.execute(id, params, signal)
        return { ...read, details: { ...read.details, scheduledReadOnly: true } }
      }
      let raw: McpToolResult | undefined
      const outcome = await scheduled.submit(tool.name, { identity: ['remote', params] }, signal, async () => {
        raw = await tool.execute(id, params, signal)
        const result: ConnectorCommandResult = { text: raw.content.map(item => item.text).join('\n'),
          isError: raw.details.isError, executionUncertain: raw.details.executionUncertain }
        if (!result.isError && !result.executionUncertain && bound.readDelivery) {
          try { result.delivery = bound.readDelivery(params, raw) } catch { /* Evidence must not turn a successful tool call into a failure. */ }
        }
        return result
      })
      return raw && !outcome.executionUncertain ? raw : result(outcome)
    } }
  })
  const tools = (binding.commands ?? []).flatMap(provider => {
    if (provider.requiresWorkspaceOutput && (!output || scheduled)) return []
    const tool = (kind: 'reference' | 'schema' | 'execute', execute: (params: Record<string, unknown>, signal?: AbortSignal, scheduled?: true) => Promise<ConnectorCommandResult>) => {
      const name = `${toolPrefix(provider.id)}_${kind}`
      permissions.set(name, kind === 'execute' ? 'confirm-each' : 'auto-approve')
      if (scheduled && kind === 'execute') scheduledConnectorExecutors.add(name)
      const field = kind === 'execute' ? 'args' : 'path'
      return {
        name, label: `${provider.name}：${kind}`, description: provider.instructions[kind], promptSnippet: provider.instructions[kind],
        parameters: Type.Unsafe<Record<string, unknown>>({ type: 'object', properties: { [field]: kind === 'execute'
          ? { type: 'array', minItems: 2, maxItems: 128, items: { type: 'string', maxLength: 64000 } }
          : { type: 'string', maxLength: 256 } }, required: [field], additionalProperties: false }),
        executionMode: 'sequential' as const,
        async execute(_id: string, params: Record<string, unknown>, signal: AbortSignal | undefined): Promise<McpToolResult> {
          let readOnly = false
          const response = (result: ConnectorCommandResult): McpToolResult => ({ content: [{ type: 'text', text: result.text }],
            details: { serverName: provider.id, toolName: name, isError: result.isError,
              ...(readOnly ? { scheduledReadOnly: true } : {}), ...(result.executionUncertain ? { executionUncertain: true } : {}),
              ...(result.scheduledAttachmentSha256 ? { scheduledAttachmentSha256: result.scheduledAttachmentSha256 } : {}) } })
          try {
            let result: ConnectorCommandResult
            if (scheduled?.isActive && !await scheduled.isActive(signal)) {
              result = { text: '本次定时任务已停止或执行资格已变化，未调用连接器。', isError: true, notExecuted: true, scheduledReason: 'cancelled' }
            } else if (kind === 'execute' && scheduled) {
              const parsed = executeInput.safeParse(params)
              if (!parsed.success) throw new ConnectorInputError('连接器参数不符合工具契约。')
              const { args } = parsed.data
              readOnly = provider.isScheduledReadOnly?.(args) === true || provider.evaluateCommand?.(args)?.kind === 'read'
              if (readOnly) result = await execute(params, signal)
              else {
                const operation = provider.scheduledOperation?.(args) ?? { identity: ['command', args] }
                result = await scheduled.submit(name, operation, signal, () => execute(params, signal, true))
                readOnly = result.notExecuted === true && (result.scheduledReason === 'read-diagnostic-rejected' ||
                  (operation.diagnostic && result.scheduledReason === 'diagnostic-rejected')) === true
              }
            } else result = await execute(params, signal)
            if (kind === 'execute' && !result.isError && !result.executionUncertain && result.cloudDocument && registerCloudDocument && !signal?.aborted) {
              try { await registerCloudDocument(result.cloudDocument, signal) }
              catch {
                // The remote create already succeeded; do not turn a local persistence error into a retryable write.
                return response({ ...result, text: `${result.text}\n云文档已创建，但未能登记到产出结果；请使用返回的在线链接，不要重复创建。` })
              }
            }
            return response(result)
          } catch (error) { return response({ text: error instanceof ConnectorInputError ? `调用未执行：${error.message} 这不表示账号已断开。` : `${provider.name}调用未完成，请核对官方说明和连接状态。`, isError: true }) }
        },
      }
    }
    return [
      tool('reference', async (params, signal) => ({ text: await provider.reference(String(params.path), signal), isError: false })),
      tool('schema', (params, signal) => provider.schema(String(params.path), signal)),
      tool('execute', (params, signal, scheduled) => {
        const parsed = executeInput.safeParse(params)
        if (!parsed.success) throw new ConnectorInputError('连接器参数不符合工具契约。')
        return provider.execute(parsed.data.args, workspaceDir, signal, scheduled, provider.requiresWorkspaceOutput ? output : undefined)
      }),
    ]
  })
  return { ...runtime, tools: [...remoteTools, ...tools], permissions, scheduledConnectorExecutors, evaluateConnectorCommand(toolName, input) {
    const provider = binding.commands?.find(command => `${toolPrefix(command.id)}_execute` === toolName)
    const parsed = executeInput.safeParse(input)
    if (parsed.success) return provider?.evaluateCommand?.(parsed.data.args)
  } }
}
