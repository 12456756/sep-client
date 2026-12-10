import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import { NativePublicationJournalStore } from '../data/native-publication-journal'
import { WriteChain } from '../data/write-chain'
import type { NativePublicationBinding, NativePublicationJournal, NativePublicationPlan, NativePublicationReceipt } from '../domain/native-publication'
import type { TaskManager } from './task-manager'

type Verb = 'capture' | 'publish' | 'recover'
type Args = readonly [Verb, string, string, string, string]
type RunPublisher = (executable: string, args: Args, signal: AbortSignal) => Promise<boolean>
const batches = new WriteChain()

const runPublisher: RunPublisher = (executable, args, signal) => {
  signal.throwIfAborted()
  return new Promise(resolve => {
    const child = spawn(executable, args, { shell: false, windowsHide: true, stdio: 'ignore', signal })
    let failed = false
    child.on('error', () => { failed = true })
    // An AbortError is not process exit. Wait for close before releasing the batch chain.
    child.once('close', code => resolve(!failed && code === 0))
  })
}

/** Only for a single trusted app owner, a trusted exe and a host-writable-only control tree. */
export class WindowsPublicationBatch implements NativePublicationJournal {
  private readonly journal: NativePublicationJournalStore

  constructor(userDataDir: string, private readonly executable: string, private readonly run: RunPublisher = runPublisher) {
    if (process.platform !== 'win32' || !isAbsolute(executable)) throw new Error('An absolute Windows publisher executable is required.')
    this.journal = new NativePublicationJournalStore(userDataDir)
  }

  /** Capture the approved originals. Only the trusted host may stage candidates at the returned paths. */
  capture(binding: NativePublicationBinding, signal: AbortSignal): Promise<string[]> {
    binding = structuredClone(binding)
    return this.serialize(binding, async () => {
      await this.journal.createSlots(binding, signal)
      const candidates: string[] = []
      for (const slot of binding.plan.paths.keys()) {
        if (!await this.invoke('capture', binding, slot, signal)) throw new Error('Native publication capture failed.')
        candidates.push(join(this.journal.slotDirectory(binding, slot), 'candidate'))
      }
      return candidates
    })
  }

  /** Requires a previously captured/staged batch. Returns null for an incomplete batch; it cannot be re-dispatched. */
  async publish(manager: Pick<TaskManager, 'prepareNativePublication'>, plan: NativePublicationPlan, signal: AbortSignal): Promise<NativePublicationReceipt | null> {
    const { binding, assertActive } = await manager.prepareNativePublication(plan, signal)
    return this.serialize(binding, async () => {
      assertActive()
      if (await this.journal.readTerminal(binding, signal)) throw new Error('Native publication batch already settled.')
      await this.journal.advanceDispatch(binding, 0, signal)
      for (const slot of binding.plan.paths.keys()) {
        assertActive()
        await this.journal.advanceDispatch(binding, slot + 1, signal)
        assertActive()
        if (!await this.invoke('publish', binding, slot, signal)) break
      }
      const proof = await this.settle(binding, signal, assertActive)
      return proof ? { plan: binding.plan, outcomes: proof.outcomes } : null
    })
  }

  async readTerminal(binding: NativePublicationBinding, signal: AbortSignal): ReturnType<NativePublicationJournalStore['readTerminal']> {
    binding = structuredClone(binding)
    return this.serialize(binding, () => this.settle(binding, signal))
  }

  private async settle(binding: NativePublicationBinding, signal: AbortSignal, assertActive?: () => void) {
    const stored = await this.journal.readTerminal(binding, signal)
    if (stored) return stored
    const dispatched = await this.journal.readDispatch(binding, signal)
    if (dispatched === null) return null
    const outcomes: NativePublicationReceipt['outcomes'] = []
    for (const slot of binding.plan.paths.keys()) {
      assertActive?.()
      if (slot >= dispatched) {
        if (!await this.journal.isUndispatchedSlot(binding, slot, signal)) return null
        outcomes.push('not-started')
        continue
      }
      // Only the native publisher can prove an outcome; a busy slot or inconclusive evidence stays pending.
      if (!await this.invoke('recover', binding, slot, signal)) return null
      const outcome = await this.journal.readVerifiedSlot(binding, slot, signal)
      if (outcome === null) return null
      outcomes.push(outcome)
    }
    assertActive?.()
    signal.throwIfAborted()
    await this.journal.recordTerminal(binding, outcomes)
    return { planDigest: binding.planDigest, outcomes }
  }

  private serialize<T>(binding: NativePublicationBinding, operation: () => Promise<T>): Promise<T> {
    return batches.run(this.journal.batchDirectory(binding).toLowerCase(), operation)
  }

  private async invoke(verb: Verb, binding: NativePublicationBinding, slot: number, signal: AbortSignal): Promise<boolean> {
    const path = binding.plan.paths[slot]
    const digest = createHash('sha256').update(JSON.stringify(['csep-native-slot-v1', binding.planDigest, slot, path])).digest('hex')
    const processSignal = AbortSignal.any([signal, AbortSignal.timeout(30_000)])
    processSignal.throwIfAborted()
    const completed = await this.run(this.executable, [verb, this.journal.slotDirectory(binding, slot), binding.workspace, path, digest], processSignal)
    signal.throwIfAborted()
    return !processSignal.aborted && completed
  }
}
