import { lstat, mkdir, open, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import type { ConnectorStore } from './connector-store'
import { ScopePath, type TaskOwnerScope } from './scope-path'

const maxFile = 64 * 1024
const maxFiles = 12
const segment = /^(?!\.{1,2}$)(?!(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$))[a-z0-9_.-]{1,80}(?<!\.)$/i
const cliLockName = /^[a-f0-9]{64}\.lock$/
const base64 = /^[a-z0-9+/]+={0,2}$/i
const entries = z.array(z.object({
  path: z.array(z.string().regex(segment)).min(1).max(3),
  bytes: z.string().max(Math.ceil(maxFile / 3) * 4).regex(base64),
})).min(1).max(maxFiles).superRefine((files, ctx) => {
  const names = files.map(file => file.path.join('/').toLowerCase())
  if (names.some((name, index) => names.some((other, i) => i !== index && (other === name || other.startsWith(`${name}/`)))) ||
    files.some(file => Buffer.from(file.bytes, 'base64').length > maxFile)) ctx.addIssue({ code: 'custom', message: 'Invalid CLI credential state' })
})
const stored = z.object({ revision: z.uuid(), connectedAt: z.number().int().positive(), files: entries })
export type DouyinCredential = z.infer<typeof stored>
export type DouyinScratch = { root: string; auth: string; config: string }
export class DouyinScratchCleanupError extends Error {
  constructor() { super('Cannot remove temporary Douyin authorization state') }
}

const samePath = (a: string, b: string): boolean => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b)
const exists = async (path: string) => lstat(path).catch((error: NodeJS.ErrnoException) => {
  if (error.code !== 'ENOENT') throw error
  return undefined
})

async function readLocal(root: string, path: string, limit: number): Promise<Buffer> {
  const rel = relative(root, path)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel) || !samePath(await realpath(path), path)) throw new Error('Invalid CLI state path')
  const before = await lstat(path)
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || !before.size || before.size > limit) throw new Error('Invalid CLI state file')
  const handle = await open(path, 'r')
  try {
    const after = await handle.stat()
    if (after.ino !== before.ino || after.dev !== before.dev || after.nlink !== 1 || after.size !== before.size) throw new Error('CLI state file changed')
    const bytes = Buffer.alloc(after.size + 1)
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0)
    if (bytesRead !== after.size) throw new Error('CLI state file changed')
    return bytes.subarray(0, bytesRead)
  } finally { await handle.close() }
}

export class DouyinCredentials {
  private readonly paths: ScopePath
  constructor(private readonly userDataDir: string, private readonly store: ConnectorStore) { this.paths = new ScopePath(userDataDir) }
  async read(scope: TaskOwnerScope): Promise<DouyinCredential | undefined> {
    const value = await this.store.read(scope)
    return value == null ? undefined : stored.parse(value)
  }
  write(scope: TaskOwnerScope, credential: DouyinCredential | null): Promise<void> { return this.store.write(scope, credential && stored.parse(credential)) }

  private async scratchRoot(scope: TaskOwnerScope, create: true): Promise<string>
  private async scratchRoot(scope: TaskOwnerScope, create: false): Promise<string | undefined>
  private async scratchRoot(scope: TaskOwnerScope, create: boolean): Promise<string | undefined> {
    const parent = resolve(this.paths.ownerRoot(scope), 'connectors')
    const base = await realpath(this.userDataDir)
    let current = base
    for (const part of relative(resolve(this.userDataDir), parent).split(sep)) {
      if (!part || part === '..' || isAbsolute(part)) throw new Error('Invalid CLI state directory')
      current = join(current, part)
      if (create) await mkdir(current, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error })
      const stat = await exists(current)
      if (!stat && !create) return undefined
      if (!stat?.isDirectory() || stat.isSymbolicLink() || !samePath(await realpath(current), current)) throw new Error('Unsafe CLI state directory')
    }
    return join(current, 'douyin-scratch')
  }

  private async clearScratch(root: string): Promise<void> {
    try {
      const old = await exists(root)
      if (!old) return
      if (!old.isDirectory() || old.isSymbolicLink() || !samePath(await realpath(root), root)) throw new DouyinScratchCleanupError()
      await rm(root, { recursive: true, force: true })
    } catch { throw new DouyinScratchCleanupError() }
  }

  async recover(scope: TaskOwnerScope): Promise<void> {
    const root = await this.scratchRoot(scope, false)
    if (root) await this.clearScratch(root)
  }

  // The runtime serializes every use of this stable, owner-scoped path, including recovery.
  async run<T>(scope: TaskOwnerScope, files: DouyinCredential['files'] | undefined, operation: (scratch: DouyinScratch) => Promise<T>): Promise<T> {
    const root = await this.scratchRoot(scope, true)
    await this.clearScratch(root)
    await mkdir(root, { mode: 0o700 })
    const auth = join(root, 'auth')
    const config = join(root, 'config')
    try {
      await mkdir(auth, { mode: 0o700 })
      await mkdir(config, { mode: 0o700 })
      for (const file of files ? entries.parse(files) : []) {
        const path = join(auth, ...file.path)
        await mkdir(dirname(path), { recursive: true, mode: 0o700 })
        await writeFile(path, Buffer.from(file.bytes, 'base64'), { flag: 'wx', mode: 0o600 })
      }
      return await operation({ root, auth, config })
    } finally { await this.clearScratch(root) }
  }

  async snapshot(scratch: DouyinScratch): Promise<DouyinCredential['files']> {
    const files: DouyinCredential['files'] = []
    let visited = 0
    const visit = async (path: string[], depth: number): Promise<void> => {
      const directory = join(scratch.auth, ...path)
      if (!samePath(await realpath(directory), directory)) throw new Error('Unsafe CLI credential directory')
      const names = await readdir(directory, { withFileTypes: true })
      for (const item of names.sort((a, b) => a.name.localeCompare(b.name))) {
        if (++visited > maxFiles || !segment.test(item.name) || item.isSymbolicLink()) throw new Error('Unsafe CLI credential entry')
        const child = [...path, item.name]
        if (depth === 2 && path[0] === 'locks') {
          // The Windows CLI leaves empty lock files behind. They are recreated as needed, not credentials.
          if (!item.isFile() || !cliLockName.test(item.name)) throw new Error('Unexpected CLI lock entry')
          const lock = await lstat(join(directory, item.name))
          if (!lock.isFile() || lock.isSymbolicLink() || lock.nlink !== 1 || lock.size !== 0) throw new Error('Unexpected CLI lock entry')
        } else if (item.isDirectory() && depth < 3) await visit(child, depth + 1)
        else if (item.isFile()) files.push({ path: child, bytes: (await readLocal(scratch.auth, join(scratch.auth, ...child), maxFile)).toString('base64') })
        else throw new Error('Unsafe CLI credential entry')
      }
    }
    await visit([], 1)
    return entries.parse(files)
  }

  async qr(scratch: DouyinScratch, path: string): Promise<string> {
    if (!isAbsolute(path) || !path.toLowerCase().endsWith('.png')) throw new Error('Invalid CLI QR code path')
    const bytes = await readLocal(scratch.root, resolve(path), 128 * 1024)
    if (bytes.length < 45 || bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' ||
      bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR' ||
      bytes.readUInt32BE(16) < 32 || bytes.readUInt32BE(16) > 1024 || bytes.readUInt32BE(20) !== bytes.readUInt32BE(16)) throw new Error('Invalid CLI QR image')
    return bytes.toString('base64')
  }
}
