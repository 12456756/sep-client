import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdir, open } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import {
  nativeJournalProofSchema, nativePlanDigest, nativePlanSchema,
  type NativePublicationBinding, type NativePublicationJournal,
} from '../domain/native-publication'
import { writeJsonAtomic } from './atomic-file'
import { ScopePath } from './scope-path'
import { WriteChain } from './write-chain'

const terminalSchema = z.object({ version: z.literal(1), proof: nativeJournalProofSchema }).strict()
type Terminal = z.infer<typeof terminalSchema>
const dispatchSchema = z.object({ version: z.literal(1), planDigest: z.string(), count: z.number().int().nonnegative() }).strict()
const slotTerminalSchema = z.object({ version: z.literal(1), binding: z.string().regex(/^[a-f0-9]{64}$/u),
  outcome: z.enum(['installed', 'conflict', 'restored', 'original']) }).strict()
const maxRecordBytes = 4 * 1024 * 1024
const writes = new WriteChain()
const stat = (path: string) => lstat(path, { bigint: true }).catch(error => {
  if (error.code !== 'ENOENT') throw error
  return undefined
})

function sameRecord(before: BigIntStats, after: BigIntStats | undefined): boolean {
  return !!after?.isFile() && after.nlink === 1n && before.ino !== 0n && before.dev === after.dev &&
    before.ino === after.ino && before.size === after.size && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs
}

/**
 * Terminal receipts only. Requires a host-controlled profile tree and a single trusted publisher process.
 * Path and record checks are defensive validation, not an OS sandbox or proof of write protection.
 */
export class NativePublicationJournalStore implements NativePublicationJournal {
  private readonly root: string
  private readonly paths: ScopePath

  constructor(userDataDir: string) {
    this.root = resolve(userDataDir)
    this.paths = new ScopePath(this.root)
  }

  batchDirectory(binding: NativePublicationBinding): string {
    return this.locate(binding).file.slice(0, -'.json'.length)
  }

  slotDirectory(binding: NativePublicationBinding, slot: number): string {
    if (!Number.isInteger(slot) || slot < 0 || slot >= binding.plan.paths.length) throw new Error('Invalid native publication slot.')
    return join(this.batchDirectory(binding), String(slot))
  }

  async createSlots(binding: NativePublicationBinding, signal: AbortSignal): Promise<void> {
    const directory = this.batchDirectory(binding)
    if (!await this.checkDirectory(dirname(directory), true, signal)) throw new Error('Native publication directory unavailable.')
    signal.throwIfAborted()
    // Exclusive creation: existing evidence must never be restaged for publication.
    await mkdir(directory, { mode: 0o700 })
    for (let i = 0; i < binding.plan.paths.length; i++) {
      signal.throwIfAborted()
      await mkdir(join(directory, String(i)), { mode: 0o700 })
    }
  }

  async readDispatch(binding: NativePublicationBinding, signal: AbortSignal): Promise<number | null> {
    return this.readDispatchAt(this.batchDirectory(binding), binding, signal)
  }

  // The batch adapter serializes transitions. No backup or missing-file replay.
  async advanceDispatch(binding: NativePublicationBinding, count: number, signal: AbortSignal): Promise<void> {
    const directory = this.batchDirectory(binding)
    if (!Number.isInteger(count) || count < 0 || count > binding.plan.paths.length ||
      !await this.checkDirectory(directory, false, signal) ||
      await this.readDispatchAt(directory, binding, signal) !== (count === 0 ? null : count - 1)) {
      throw new Error('Invalid native publication dispatch transition.')
    }
    signal.throwIfAborted()
    await writeJsonAtomic(join(directory, 'dispatch.json'), { version: 1, planDigest: binding.planDigest, count }, { backup: false, durable: true })
  }

  /** Read only after the native recover process verified the slot binding under its lock. */
  async readVerifiedSlot(binding: NativePublicationBinding, slot: number, signal: AbortSignal): Promise<z.infer<typeof slotTerminalSchema>['outcome'] | null> {
    const directory = this.slotDirectory(binding, slot)
    if (!await this.checkDirectory(directory, false, signal)) return null
    const record = await this.load(join(directory, 'terminal.json'), signal)
    return record ? slotTerminalSchema.parse(record.value).outcome : null
  }

  async isUndispatchedSlot(binding: NativePublicationBinding, slot: number, signal: AbortSignal): Promise<boolean> {
    const directory = this.slotDirectory(binding, slot)
    if (!await this.checkDirectory(directory, false, signal)) return false
    for (const name of ['intent.json', 'terminal.json', 'restore.json', 'previous']) {
      signal.throwIfAborted()
      if (await stat(join(directory, name))) return false
    }
    return true
  }

  private async readDispatchAt(directory: string, binding: NativePublicationBinding, signal: AbortSignal): Promise<number | null> {
    if (!await this.checkDirectory(directory, false, signal)) return null
    const record = await this.load(join(directory, 'dispatch.json'), signal)
    if (!record) return null
    const { planDigest, count } = dispatchSchema.parse(record.value)
    if (planDigest !== binding.planDigest || count > binding.plan.paths.length) throw new Error('Invalid native publication dispatch record.')
    return count
  }

  /** Call only after the trusted publisher has settled all slots and durably recorded the outcomes. */
  async recordTerminal(binding: NativePublicationBinding, outcomes: unknown): Promise<void> {
    const { file, planDigest, slots } = this.locate(binding)
    const value = this.validateTerminal({ version: 1, proof: { planDigest, outcomes } }, planDigest, slots)
    if (Buffer.byteLength(JSON.stringify(value)) > maxRecordBytes) throw new Error('Native publication journal record too large.')
    const key = process.platform === 'win32' ? file.toLowerCase() : file
    await writes.run(key, async () => {
      if (!await this.checkDirectory(dirname(file), true)) throw new Error('Native publication journal directory unavailable.')
      const prior = await this.load(file)
      if (prior) {
        const verified = this.validateTerminal(prior.value, planDigest, slots)
        if (verified.proof.outcomes.some((outcome, i) => outcome !== value.proof.outcomes[i])) {
          throw new Error('Native publication journal receipt changed.')
        }
        return
      }
      await writeJsonAtomic(file, value, { backup: false, durable: true })
    })
  }

  async readTerminal(binding: NativePublicationBinding, signal: AbortSignal): Promise<Terminal['proof'] | null> {
    signal.throwIfAborted()
    const { file, planDigest, slots } = this.locate(binding)
    if (!await this.checkDirectory(dirname(file), false, signal)) return null
    const value = await this.load(file, signal)
    signal.throwIfAborted()
    return value ? this.validateTerminal(value.value, planDigest, slots).proof : null
  }

  private locate({ plan: input, workspace, planDigest }: NativePublicationBinding) {
    const plan = nativePlanSchema.parse(input)
    if (!workspace || nativePlanDigest(plan, workspace) !== planDigest) throw new Error('Invalid native publication journal binding.')
    return { file: this.paths.nativePublicationTerminalFile(plan, plan.batchId), planDigest, slots: plan.paths.length }
  }

  private validateTerminal(input: unknown, planDigest: string, slots: number): Terminal {
    const result = terminalSchema.safeParse(input)
    if (!result.success || result.data.proof.planDigest !== planDigest || result.data.proof.outcomes.length !== slots) {
      throw new Error('Invalid native publication journal receipt.')
    }
    return result.data
  }

  private async checkDirectory(directory: string, create: boolean, signal?: AbortSignal): Promise<boolean> {
    let current = this.root
    const base = await stat(current)
    if (!base) return false
    if (!base.isDirectory()) throw new Error('Unsafe native publication journal directory.')
    for (const part of relative(this.root, directory).split(sep)) {
      signal?.throwIfAborted()
      current = join(current, part)
      let info = await stat(current)
      if (!info && create) {
        await mkdir(current, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error })
        info = await stat(current)
      }
      if (!info) return false
      if (!info.isDirectory() || info.dev !== base.dev) throw new Error('Unsafe native publication journal directory.')
    }
    return true
  }

  private async load(file: string, signal?: AbortSignal): Promise<{ value: unknown } | null> {
    signal?.throwIfAborted()
    const before = await stat(file)
    if (!before) return null
    if (!sameRecord(before, before) || before.size < 1n || before.size > BigInt(maxRecordBytes)) {
      throw new Error('Unsafe native publication journal record.')
    }
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      if (!sameRecord(before, await handle.stat({ bigint: true }))) throw new Error('Native publication journal record changed.')
      const buffer = Buffer.alloc(Number(before.size))
      for (let offset = 0; offset < buffer.length;) {
        signal?.throwIfAborted()
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
        if (!bytesRead) throw new Error('Native publication journal record changed.')
        offset += bytesRead
      }
      if (!sameRecord(before, await handle.stat({ bigint: true })) || !sameRecord(before, await stat(file))) {
        throw new Error('Native publication journal record changed.')
      }
      try { return { value: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer)) as unknown } }
      catch { throw new Error('Invalid native publication journal record.') }
    } finally { await handle.close() }
  }
}
