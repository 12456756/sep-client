import { lstat, readFile } from 'node:fs/promises'
import { z } from 'zod'
import { nativeOutcomesSchema, nativePlanDigest, nativePlanSchema, nativeReceiptDigest, type NativePublicationPlan, type NativePublicationReceipt } from '../domain/native-publication'
import { writeJsonAtomic } from './atomic-file'
import { ScopePath, type TaskOwnerScope } from './scope-path'
import { WriteChain } from './write-chain'

const maxBytes = 4 * 1024 * 1024
const writes = new WriteChain()
const entrySchema = z.object({ plan: nativePlanSchema, outcomes: nativeOutcomesSchema.optional() }).strict()
  .refine(entry => !entry.outcomes || entry.outcomes.length === entry.plan.paths.length)
const indexSchema = z.object({ version: z.literal(1), entries: z.array(entrySchema) }).strict()
type Entry = z.infer<typeof entrySchema>

// The caller and directory must be host-controlled. A JSON document is not proof that publication occurred.
export class NativePublicationIndex {
  private readonly paths: ScopePath

  constructor(userDataDir: string) { this.paths = new ScopePath(userDataDir) }

  async prepare(scope: TaskOwnerScope, plan: NativePublicationPlan): Promise<void> {
    this.assertOwner(scope, plan)
    await this.update(scope, entries => {
      const prior = entries.find(entry => entry.plan.batchId === plan.batchId)
      if (prior) {
        if (prior.outcomes || !this.matches(prior.plan, plan)) throw new Error('Native publication batch already registered.')
        return false
      }
      entries.push({ plan })
      return true
    })
  }

  async seal(scope: TaskOwnerScope, receipt: NativePublicationReceipt): Promise<void> {
    this.assertOwner(scope, receipt.plan)
    await this.update(scope, entries => {
      const entry = entries.find(item => item.plan.batchId === receipt.plan.batchId)
      if (!entry || !this.matches(entry.plan, receipt.plan)) throw new Error('Native publication index binding not found.')
      if (entry.outcomes) {
        if (this.key({ plan: entry.plan, outcomes: entry.outcomes }) !== this.key(receipt)) throw new Error('Native publication index receipt changed.')
        return false
      }
      entry.outcomes = receipt.outcomes
      return true
    })
  }

  async finalized(scope: TaskOwnerScope): Promise<NativePublicationReceipt[]> {
    const entries = await this.load(scope)
    return entries.flatMap(({ plan, outcomes }) => outcomes ? [{ plan, outcomes }] : [])
  }

  async recoverable(scope: TaskOwnerScope): Promise<Entry[]> {
    return this.load(scope)
  }

  async acknowledge(scope: TaskOwnerScope, settled: readonly NativePublicationReceipt[]): Promise<void> {
    const keys = new Set(settled.map(receipt => this.key(receipt)))
    if (!keys.size) return
    await this.update(scope, entries => {
      const keep = entries.filter(({ plan, outcomes }) => !outcomes || !keys.has(this.key({ plan, outcomes })))
      if (keep.length === entries.length) return false
      entries.splice(0, entries.length, ...keep)
      return true
    })
  }

  private async load(scope: TaskOwnerScope): Promise<Entry[]> {
    const file = this.paths.nativePublicationIndexFile(scope)
    const info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (!info) return []
    if (!info.isFile() || info.size > maxBytes) throw new Error('Native publication index unavailable.')
    const data = await readFile(file, 'utf8')
    // No backup replay: an older index could contain a superseded or retired batch.
    let value: unknown
    try { value = JSON.parse(data) } catch { throw new Error('Invalid native publication index.') }
    const parsed = indexSchema.safeParse(value)
    if (!parsed.success) throw new Error('Invalid native publication index.')
    const { entries } = parsed.data
    if (new Set(entries.map(entry => entry.plan.batchId)).size !== entries.length) throw new Error('Duplicate native publication batch.')
    for (const entry of entries) this.assertOwner(scope, entry.plan)
    return entries
  }

  private async update(scope: TaskOwnerScope, mutate: (entries: Entry[]) => boolean): Promise<void> {
    const file = this.paths.nativePublicationIndexFile(scope)
    await writes.run(file, async () => {
      const entries = await this.load(scope)
      if (!mutate(entries)) return
      const value = { version: 1, entries }
      const reserved = entries.map(entry => ({ plan: entry.plan, outcomes: entry.outcomes ?? entry.plan.paths.map(() => 'not-started') }))
      if (Buffer.byteLength(JSON.stringify({ version: 1, entries: reserved })) > maxBytes) throw new Error('Native publication index capacity exceeded.')
      await writeJsonAtomic(file, value, { backup: false, durable: true })
    })
  }

  private assertOwner(scope: TaskOwnerScope, plan: NativePublicationPlan): void {
    if (scope.memberId !== plan.memberId || scope.enterpriseId !== plan.enterpriseId) throw new Error('Native publication index owner mismatch.')
  }

  private matches(a: NativePublicationPlan, b: NativePublicationPlan): boolean {
    return nativePlanDigest(a, '') === nativePlanDigest(b, '')
  }

  private key(receipt: NativePublicationReceipt): string {
    return nativeReceiptDigest(nativePlanDigest(receipt.plan, ''), receipt.outcomes)
  }
}
