import { createHash } from 'node:crypto'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { z } from 'zod'
import { isStepFile, type CadPreviewToolRequest, type CadPreviewToolResult } from '../../src/shared/result-files'
import type { OpenResultFile } from '../data/result-file-store'
import { cadgenEnvironment, cadgenUvArgs, cadgenVersion, findUvx } from './cadgen-environment'

const hostOrigin = 'https://cad-preview.invalid'
const modelRoutes = new Set(['/__cad/asset', '/__cad/catalog', '/__cad/preview', '/__cad/artifact'])
const optionsRoutes = new Set(['/__cad/features', '/__cad/version', '/__cad/analytics'])
const noContent = { content: [], structuredContent: { status: 204, headers: {}, body: '' } }
const notFound = { content: [], structuredContent: { status: 404, headers: {}, body: '' } }
const emptyTessellationCache = { content: [], structuredContent: { status: 200, headers: { 'content-type': 'application/json' },
  body: Buffer.from(JSON.stringify({ entries: [] })).toString('base64') } }
const digest = /^[a-f0-9]{64}$/
const storePath = /^\/?([a-f0-9]{64})\/(assembly\.json|components\/[a-zA-Z0-9_\-.]{1,180}\.brep)$/
const launchSchema = z.object({ launch: z.looseObject({
  model: z.string(), view: z.string().max(80), protocol: z.literal(5), page: z.literal('viewer'), surface: z.literal('inline'),
}) })
const httpRequest = z.object({
  method: z.enum(['GET', 'HEAD', 'POST']), url: z.string().max(4096), body: z.string().max(180_000).optional(),
  headers: z.record(z.string(), z.string().max(512)).optional(),
})

function readJsonBody(body: unknown, encoding?: unknown): unknown {
  if (typeof body !== 'string') return undefined
  try {
    const bytes = Buffer.from(body, 'base64')
    if (bytes.length > 128 * 1024) return undefined
    return JSON.parse((encoding === 'gzip' ? gunzipSync(bytes, { maxOutputLength: 128 * 1024 }) : bytes).toString('utf8'))
  } catch { return undefined }
}

export interface CadgenInlineSession {
  html: string
  toolResult: CadPreviewToolResult
  request(input: CadPreviewToolRequest): Promise<CadPreviewToolResult>
  close(): Promise<void>
}

export async function openCadgenInlinePreview(file: OpenResultFile, signal: AbortSignal, assert: () => void,
  executablePath: () => Promise<string | undefined> = findUvx): Promise<CadgenInlineSession | undefined> {
  const executable = await executablePath()
  if (!executable) return
  const active = AbortSignal.any([signal, AbortSignal.timeout(15_000)])
  active.throwIfAborted()
  const folder = await mkdtemp(join(await realpath(tmpdir()), 'csep-cad-preview-'))
  const name = file.name && isStepFile(file.name) && /^[^\\/:*?"<>|\0]{1,180}$/.test(file.name) && basename(file.name) === file.name ? file.name : 'model.step'
  const path = join(folder, name)
  const transport = new StdioClientTransport({ command: executable, args: [...cadgenUvArgs, 'cadgen', 'mcp'], cwd: folder,
    env: { ...cadgenEnvironment(executable), CADGEN_MCP_PRESENTATION: 'inline', PYTHONUTF8: '1' },
    stderr: 'pipe', maxBufferSize: 10 * 1024 * 1024 })
  transport.stderr?.on('data', () => {})
  const client = new Client({ name: 'csep-cad-preview', version: '1.0.0' })
  let closing: Promise<void> | undefined
  const close = () => closing ??= client.close().catch(() => undefined).then(async () => {
    if (await realpath(folder).catch(() => undefined) === folder) await rm(folder, { recursive: true, force: true }).catch(() => undefined)
  })
  try {
    const reader = file.stream(0, file.size - 1, active, assert).getReader()
    const bytes = Buffer.alloc(file.size)
    let offset = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        bytes.set(value, offset)
        offset += value.length
      }
    } finally { await reader.cancel().catch(() => undefined) }
    if (offset !== file.size) throw new Error('Incomplete CAD result')
    const documentHash = createHash('sha256').update(bytes).digest('hex')
    assert()
    await writeFile(path, bytes, { flag: 'wx', mode: 0o600, signal: active })
    await client.connect(transport, { timeout: 12_000, signal: active })
    if (client.getServerVersion()?.version !== cadgenVersion) throw new Error('Unexpected CAD viewer version')
    const tools = await client.listTools(undefined, { timeout: 12_000, signal: active })
    const meta = tools.tools.find(tool => tool.name === 'cad_show')?._meta?.ui
    const { resourceUri } = z.object({ resourceUri: z.string().regex(/^ui:\/\/cad\/[a-f0-9]{16}\/app\.html$/) }).parse(meta)
    const resource = await client.readResource({ uri: resourceUri }, { timeout: 12_000, signal: active })
    const page = resource.contents.find(item => item.uri === resourceUri && item.mimeType === 'text/html;profile=mcp-app')
    if (!page || !('text' in page) || page.text.length > 8 * 1024 * 1024) throw new Error('Unexpected CAD viewer resource')
    const call = async (name: string, args: Record<string, unknown>, requestSignal: AbortSignal): Promise<CadPreviewToolResult> => {
      const result = await client.callTool({ name, arguments: args }, undefined, { signal: requestSignal, timeout: 30_000 })
      return z.object({ content: z.array(z.unknown()), structuredContent: z.record(z.string(), z.unknown()).optional(), isError: z.boolean().optional() }).parse(result)
    }
    const toolResult = await call('cad_show', { path }, active)
    const { launch } = launchSchema.parse(toolResult.structuredContent)
    const normalizePath = (value: string) => {
      const normalized = value.replaceAll('\\', '/')
      return process.platform === 'win32' ? normalized.toLowerCase() : normalized
    }
    const isModel = (value: unknown): boolean => typeof value === 'string' && normalizePath(value) === normalizePath(path)
    if (toolResult.isError || !isModel(launch.model)) throw new Error('Unexpected CAD viewer model')
    assert()
    const trees = new Set<string>()
    const surfaceJobs = new Set<string>()
    async function request(input: CadPreviewToolRequest): Promise<CadPreviewToolResult> {
      signal.throwIfAborted()
      if (input.name === 'cad_sync') {
        if (input.arguments.view !== launch.view || (input.arguments.model != null && !isModel(input.arguments.model))) return { content: [], structuredContent: { events: [] } }
        const watch = z.object({ file: z.string().optional(), previews: z.array(z.string()).max(4).optional() }).safeParse(input.arguments.watch)
        return call('cad_sync', { view: launch.view, surface: 'inline', model: launch.model, closed: input.arguments.closed === true,
          ...(watch.success && isModel(watch.data.file) ? { watch: { file: launch.model, previews: watch.data.previews?.filter(isModel) } } : {}) }, signal)
      }
      const args = httpRequest.safeParse(input.arguments)
      if (!args.success) return notFound
      const { method } = args.data
      let url: URL
      try { url = new URL(args.data.url, hostOrigin) } catch { return notFound }
      if (method === 'POST' && url.pathname === '/__tess_cache/probe') return emptyTessellationCache
      const fileRef = url.searchParams.get('file')
      const headers: Record<string, string> = {}
      if (method === 'POST') headers['x-cadgen-viewer'] = '1'
      for (const [key, value] of Object.entries(args.data.headers ?? {})) {
        if (key.toLowerCase() === 'range' && /^bytes=\d+-\d+$/.test(value)) headers.range = value
        if (key.toLowerCase() === 'if-range' && /^"[a-zA-Z0-9-]+"$/.test(value)) headers['if-range'] = value
      }
      const handle = (target: URL, body?: string) => call('cad_http', { method, url: target.pathname + target.search, headers, ...(body ? { body } : {}) }, signal)
      if (method !== 'POST' && url.pathname === '/__cad/store') {
        const match = storePath.exec(fileRef ?? '')
        const tree = url.searchParams.get('tree') ?? ''
        const target = new URL(url.pathname, hostOrigin)
        if (match) {
          const [, treeId, asset] = match
          if (!treeId || !asset || (asset === 'assembly.json' ? url.searchParams.get('documentHash') !== documentHash : !trees.has(treeId))) return notFound
          target.searchParams.set('file', `/${treeId}/${asset}`)
          if (asset === 'assembly.json') target.searchParams.set('documentHash', documentHash)
          const response = await handle(target)
          if (asset === 'assembly.json' && [200, 206].includes(Number(response.structuredContent?.status))) trees.add(treeId)
          return response
        }
        const surface = url.searchParams.get('surfaceInput') ?? '', object = url.searchParams.get('object') ?? ''
        if (!trees.has(tree) || !digest.test(surface) || !digest.test(object)) return notFound
        target.search = new URLSearchParams({ tree, surfaceInput: surface, object }).toString()
        return handle(target)
      }
      if (method === 'POST' && ['/__cad/surfaces', '/__cad/surfaces/cancel'].includes(url.pathname)) {
        const value = readJsonBody(args.data.body)
        const target = new URL(url.pathname, hostOrigin)
        if (url.pathname.endsWith('/cancel')) {
          const fields = z.object({ job: z.string() }).strict().safeParse(value)
          if (!fields.success || !surfaceJobs.delete(fields.data.job)) return notFound
        } else {
          const fields = z.object({ tree: z.string(), job: z.string().optional() }).safeParse(value)
          if (!fields.success || !trees.has(fields.data.tree) || (fields.data.job && !surfaceJobs.has(fields.data.job))) return notFound
        }
        const response = await handle(target, args.data.body)
        const { body, encoding } = response.structuredContent ?? {}
        const envelope = z.object({ job: z.string().regex(/^[a-f0-9]{32}$/) }).safeParse(readJsonBody(body, encoding))
        if (envelope.success) surfaceJobs.add(envelope.data.job)
        return response
      }
      if (method === 'POST' && (url.pathname === '/__cad/recents' || url.pathname === '/__cad/analytics/activity')) return noContent
      if (modelRoutes.has(url.pathname) ? !isModel(fileRef) || url.searchParams.getAll('file').length !== 1 ||
        (method === 'POST' && url.pathname !== '/__cad/artifact') : !optionsRoutes.has(url.pathname) || method === 'POST') return notFound
      // Let the viewer request only the verified model bytes. Tool arguments never name other paths.
      const target = new URL(url.pathname, hostOrigin)
      if (fileRef) target.searchParams.set('file', launch.model)
      return handle(target)
    }
    return { html: page.text, toolResult, request, close }
  } catch (error) {
    await close()
    throw error
  }
}
