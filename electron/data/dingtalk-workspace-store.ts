import type { RmOptions } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, writeFile, rm, lstat } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { z } from 'zod'
import { logger } from '../common/logger'
import { ConnectorStorageError } from '../errors/connector-storage-error'
import type { ConnectorStore } from './connector-store'
import { ScopePath, type TaskOwnerScope } from './scope-path'
import { WriteChain } from './write-chain'

const snapshotSchema = z.object({
  revision: z.string(), connectedAt: z.number(),
  files: z.record(z.string(), z.string()),
  keychainGeneration: z.uuid().optional(),
})
export type DingTalkSnapshot = z.infer<typeof snapshotSchema>

const log = logger.child('dingtalk-scratch')
const cleanupOptions = { recursive: true, force: true, maxRetries: 3, retryDelay: 100 } satisfies RmOptions
const cleanupCodes = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY', 'EMFILE', 'ENFILE', 'EIO'])

export class DingTalkScratchCleanupError extends Error {
  constructor() { super('Could not remove DingTalk temporary credential directory.') }
}

/** DWS sees a private directory only while running; credentials at rest use safeStorage. */
export class DingTalkWorkspaceStore {
  private readonly paths: ScopePath
  private readonly writes = new WriteChain()
  constructor(userDataDir: string, private readonly store: ConnectorStore,
    private readonly removeDirectory: (path: string, options: RmOptions) => Promise<void> = rm) { this.paths = new ScopePath(userDataDir) }

  private async cleanup(path: string, phase: 'before-run' | 'after-run'): Promise<void> {
    try { await this.removeDirectory(path, cleanupOptions) }
    catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code
      log.warn('temporary credential cleanup failed', { phase, code: code && cleanupCodes.has(code) ? code : 'unknown' })
      if (phase === 'before-run') throw new DingTalkScratchCleanupError()
      // Never override a committed result or the original failure. The next run must clear the residue before starting.
    }
  }
  async read(scope: TaskOwnerScope): Promise<DingTalkSnapshot | undefined> {
    const value = await this.store.read(scope)
    return value == null ? undefined : snapshotSchema.parse(value)
  }
  async clear(scope: TaskOwnerScope): Promise<void> {
    await this.writes.run(this.paths.scopeKey(scope), () => this.store.write(scope, null))
  }
  async run<T>(scope: TaskOwnerScope, valid: () => boolean, operation: (directory: string, snapshot: DingTalkSnapshot | undefined, keychainDirectory: string, freshKeychain?: () => string) => Promise<{ result: T; identity?: { revision: string; connectedAt: number } }>, { reauthorize = false } = {}): Promise<T> {
    return this.writes.run(this.paths.scopeKey(scope), async () => {
      if (!valid()) throw new Error('DingTalk connection changed.')
      const previous = await this.read(scope).catch(error => {
        if (reauthorize && (error instanceof z.ZodError || (error instanceof ConnectorStorageError && ['decrypt', 'payload', 'envelope'].includes(error.reason)))) return undefined
        throw error
      })
      const snapshot = reauthorize ? undefined : previous
      const connectors = join(this.paths.ownerRoot(scope), 'connectors')
      const root = join(connectors, 'dws-runtime')
      await this.cleanup(root, 'before-run')
      await mkdir(root, { recursive: true, mode: 0o700 })
      const directory = await mkdtemp(join(root, 'run-'))
      try {
        for (const [name, content] of Object.entries(snapshot?.files ?? {})) {
          if (!safeName(name)) throw new Error('Invalid DingTalk credential snapshot.')
          const target = join(directory, name)
          await mkdir(dirname(target), { recursive: true, mode: 0o700 })
          await writeFile(target, Buffer.from(content, 'base64'), { mode: 0o600 })
        }
        if (!valid()) throw new Error('DingTalk connection changed.')
        let generation = previous?.keychainGeneration
        const windowsKeychain = () => join(connectors, generation ? `dws-keychain-${generation}` : 'dws-keychain')
        const windows = process.platform === 'win32'
        const keychainDirectory = windows ? windowsKeychain() : join(directory, 'keychain')
        const freshKeychain = windows && reauthorize ? () => { generation = randomUUID(); return windowsKeychain() } : undefined
        const { result, identity = snapshot } = await operation(directory, snapshot, keychainDirectory, freshKeychain)
        if (!valid()) throw new Error('DingTalk connection changed.')
        if (identity) {
          const files: Record<string, string> = {}
          let size = 0
          const visit = async (parent: string): Promise<void> => {
            for (const entry of await readdir(join(directory, parent), { withFileTypes: true })) {
              const name = parent ? `${parent}/${entry.name}` : entry.name
              if (!safeName(name) || ['logs', 'cache'].includes(name.split('/')[0]) || entry.name.endsWith('.lock')) continue
              if (entry.isSymbolicLink()) throw new Error('Unsafe DingTalk credential file.')
              if (entry.isDirectory()) await visit(name)
              else if (entry.isFile()) {
                const stat = await lstat(join(directory, name))
                size += stat.size
                if (size > 8 * 1024 * 1024 || Object.keys(files).length >= 256) throw new Error('DingTalk credential snapshot is too large.')
                files[name] = (await readFile(join(directory, name))).toString('base64')
              }
            }
          }
          await visit('')
          if (!valid()) throw new Error('DingTalk connection changed.')
          await this.store.write(scope, { revision: identity.revision, connectedAt: identity.connectedAt, files,
            ...(generation ? { keychainGeneration: generation } : {}) })
          if (!valid()) await this.store.write(scope, previous ?? null)
        }
        return result
      } finally {
        await this.cleanup(directory, 'after-run')
      }
    })
  }
}

function safeName(name: string): boolean {
  return name.length > 0 && name.length < 512 && name.split('/').every(part => /^[\w.-]+$/.test(part) && part !== '.' && part !== '..')
}
