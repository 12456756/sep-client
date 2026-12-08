import { createHash, randomBytes } from 'node:crypto'
import { linkSync, lstatSync, realpathSync, renameSync } from 'node:fs'
import { chmod, lstat, mkdir, rmdir, unlink } from 'node:fs/promises'
import { basename, dirname, join, relative } from 'node:path'
import { z } from 'zod'
import type { ExternalResultReceipt } from '../../src/shared/result-files'
import { diagnoseJsonWithBackup, writeJsonAtomic } from './atomic-file'
import { copyPythonBytes, pythonDirectory, pythonErrno, pythonFileIdentity, pythonRelativePath, pythonSameFile,
  PythonFileError, pythonTreeBudget, scanPythonTree, type PythonFileErrorCode } from './python-file-tree'

const stagePrefix = '.csep-python-'
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/)
const identity = z.string().regex(/^\d+:\d+:-?\d+$/)
const previousSchema = z.object({ identity, sha256: fingerprint, size: z.number().int().nonnegative(), mode: z.number().int().nonnegative() })
type Previous = z.infer<typeof previousSchema>
const journalSchema = z.object({
  version: z.literal(1), workspace: z.string(), target: z.string(), mode: z.enum(['single', 'directory']), stage: z.string(), stageIdentity: identity,
  previous: previousSchema.optional(),
  files: z.array(z.object({
    parts: z.array(z.string()).min(1).max(16), size: z.number().int().nonnegative().max(64 * 1024 * 1024),
    sha256: fingerprint, identity, saved: z.boolean(), registered: z.boolean(),
  })).min(1).max(256),
})
type Journal = z.infer<typeof journalSchema>
type Entry = Journal['files'][number]

export interface PythonExportResult {
  status: 'not_requested' | 'saved' | 'partial' | 'failed'
  files: { path: string; size: number; sha256: string; saved: boolean; registration: 'registered' | 'pending' | 'not_required' }[]
  error?: { code: PythonFileErrorCode; message: string }
}

export function pythonExportFailure(error: unknown): NonNullable<PythonExportResult['error']> {
  if (error instanceof PythonFileError) return { code: error.code, message: error.message }
  if (pythonErrno(error, 'EEXIST')) return { code: 'OUTPUT_CONFLICT', message: 'A Python output already exists. It was not overwritten.' }
  return { code: 'OUTPUT_SAVE_FAILED', message: 'Python output could not be saved.' }
}

export interface PythonExportContext {
  workspace: string
  stateDir: string
  callId: string
  target: string
  single?: { guestName: string; external: boolean }
  requireExisting?: boolean
  requirePrivateStage?: boolean
  signal?: AbortSignal
  assertCurrent?: () => void
  validateDirectory: (path: string) => Promise<void>
  validateFile: (path: string) => void
  canReplaceExisting?: (path: string, identity: string) => boolean
  approveCreation?: (path: string, byteLength: number) => Promise<void>
  approveReplacement?: (path: string, staged: string, previous: Previous, nextSha256: string) => Promise<void>
  onSaved?: (path: string, identity: string) => void
  register?: (path: string, external?: ExternalResultReceipt) => Promise<void>
}

const conflict = () => new PythonFileError('OUTPUT_CONFLICT', 'A Python output already exists or changed. It was not overwritten.')
const denied = () => new PythonFileError('PATH_DENIED', 'Python output path denied by task policy or changed.')
const missingStat = (path: string) => lstat(path, { bigint: true }).catch(error => { if (!pythonErrno(error, 'ENOENT')) throw error })

export function pythonExportSessionKey(sessionDir: string, callId: string): string {
  return createHash('sha256').update(JSON.stringify([sessionDir, callId])).digest('hex')
}

export async function openPythonExport(context: PythonExportContext) {
  const { stateDir, target, workspace, signal, single } = context
  const checkActive = () => { context.assertCurrent?.(); signal?.throwIfAborted() }
  checkActive()
  const directory = await pythonDirectory(stateDir, true)
  const targetBase = single?.external ? dirname(target) : workspace
  const sameVolume = directory.dev === (await pythonDirectory(targetBase)).dev
  if (!sameVolume && context.approveCreation) {
    throw new PythonFileError('OUTPUT_SAVE_FAILED', 'Read-only Python export cannot stage files on a different volume without writing to the destination before approval.')
  }
  if (!sameVolume && context.requirePrivateStage) {
    throw new PythonFileError('OUTPUT_SAVE_FAILED', 'Cannot stage an existing file on a different volume without writing to the destination before approval.')
  }
  const base = sameVolume ? stateDir : targetBase
  const key = context.callId
  if (!fingerprint.safeParse(key).success) throw denied()
  const journalPath = join(stateDir, `${key}.json`)
  const save = async (journal: Journal) => {
    if (!pythonSameFile(directory, await pythonDirectory(stateDir))) throw denied()
    await writeJsonAtomic(journalPath, journal, { durable: true })
  }
  const targetFor = (parts: string[]) => single ? target : join(target, ...parts)
  const resultFor = (journal: Journal, error?: PythonExportResult['error']): PythonExportResult => ({
    status: error ? journal.files.some(file => file.saved) ? 'partial' : 'failed' : 'saved',
    files: journal.files.map(file => {
      const path = targetFor(file.parts)
      return { path: single?.external ? path : relative(workspace, path).replaceAll('\\', '/'), size: file.size, sha256: file.sha256,
        saved: file.saved, registration: !context.register ? 'not_required' : file.registered ? 'registered' : 'pending' }
    }), ...(error ? { error } : {}),
  })
  const stagePath = (journal: Journal, index: number) => join(journal.stage, `${index}.part`)
  const verifyStage = async (journal: Journal) => {
    if (dirname(journal.stage) !== base || !basename(journal.stage).startsWith(stagePrefix + key + '-')) throw denied()
    const actual = await pythonDirectory(journal.stage)
    if (pythonFileIdentity(actual) !== journal.stageIdentity) throw denied()
  }
  const verifyFile = async (file: Pick<Entry, 'identity' | 'size' | 'sha256'>, path: string) => {
    const stat = await missingStat(path)
    if (!stat) return undefined
    if (!stat.isFile() || stat.ino === 0n || stat.nlink > 2n || file.identity !== pythonFileIdentity(stat) || BigInt(file.size) !== stat.size) throw conflict()
    if (await copyPythonBytes({ path, parts: [], stat }, undefined, signal) !== file.sha256) throw conflict()
    return stat
  }
  const inspectParent = async (path: string) => {
    for (;;) {
      try { return { path, stat: await pythonDirectory(path) } }
      catch (error) {
        if (single?.external || path === workspace || dirname(path) === path || !pythonErrno(error, 'ENOENT')) throw error
        path = dirname(path)
      }
    }
  }
  const finish = async (journal: Journal): Promise<PythonExportResult> => {
    try {
      for (const [index, file] of journal.files.entries()) {
        checkActive()
        const path = targetFor(file.parts), staged = stagePath(journal, index), destinationDir = dirname(path)
        context.validateFile(path)
        await context.validateDirectory(destinationDir)
        const previous = journal.previous
        const current = await missingStat(path)
        const mayReplace = previous && current && !file.saved && pythonFileIdentity(current) === previous.identity
        let published = mayReplace ? undefined : await verifyFile(file, path)
        if (!published) {
          if (file.saved) throw conflict()
          await verifyStage(journal)
          if (!await verifyFile(file, staged)) throw new PythonFileError('OUTPUT_SAVE_FAILED', 'Python staged output is missing. It was not regenerated.')
          const approvalParent = !previous && context.approveCreation ? await inspectParent(destinationDir) : undefined
          let approvedStage
          if (approvalParent && context.approveCreation) {
            await context.approveCreation(path, file.size)
            signal?.throwIfAborted()
            await verifyStage(journal)
            approvedStage = await verifyFile(file, staged)
            if (!approvedStage) throw conflict()
          }
          await context.validateDirectory(destinationDir)
          if (approvalParent) {
            const actual = await inspectParent(destinationDir)
            if (actual.path !== approvalParent.path || !pythonSameFile(actual.stat, approvalParent.stat)) throw denied()
            if (await missingStat(path)) throw conflict()
          }
          checkActive()
          const parent = await pythonDirectory(destinationDir, !single?.external)
          let approvedCurrent
          if (previous) {
            if (!mayReplace || !context.canReplaceExisting?.(path, previous.identity) || !context.approveReplacement ||
              !await verifyFile(previous, path)) throw conflict()
            await context.approveReplacement(path, staged, previous, file.sha256)
            approvedCurrent = await verifyFile(previous, path)
            if (!approvedCurrent || !await verifyFile(file, staged)) throw conflict()
            await chmod(staged, previous.mode)
          }
          await context.validateDirectory(destinationDir)
          await verifyStage(journal)
          context.validateFile(path)
          checkActive()
          if (realpathSync(destinationDir) !== destinationDir || !pythonSameFile(parent, lstatSync(destinationDir, { bigint: true }))) throw denied()
          if (approvalParent && (realpathSync(approvalParent.path) !== approvalParent.path ||
            !pythonSameFile(approvalParent.stat, lstatSync(approvalParent.path, { bigint: true })))) throw denied()
          if (realpathSync(journal.stage) !== journal.stage || pythonFileIdentity(lstatSync(journal.stage, { bigint: true })) !== journal.stageIdentity) throw denied()
          const stagedNow = lstatSync(staged, { bigint: true })
          if (pythonFileIdentity(stagedNow) !== file.identity) throw denied()
          if (approvedStage && (stagedNow.size !== approvedStage.size || stagedNow.mtimeNs !== approvedStage.mtimeNs ||
            stagedNow.ctimeNs !== approvedStage.ctimeNs || stagedNow.nlink !== approvedStage.nlink)) throw conflict()
          // Only the legacy single-file text route can replace an approved existing file.
          if (approvedCurrent) {
            const now = lstatSync(path, { bigint: true })
            if (!pythonSameFile(now, approvedCurrent) || now.ctimeNs !== approvedCurrent.ctimeNs || now.mtimeNs !== approvedCurrent.mtimeNs || now.size !== approvedCurrent.size) throw conflict()
            renameSync(staged, path)
          } else linkSync(staged, path)
          file.saved = true
          await context.validateDirectory(destinationDir)
          published = await verifyFile(file, path)
          if (!published) throw conflict()
        } else file.saved = true
        context.onSaved?.(path, file.identity)
        await save(journal)
        if (await missingStat(staged)) {
          await verifyStage(journal)
          if (!await verifyFile(file, staged)) throw conflict()
          await unlink(staged)
        }
        if (!file.registered && context.register) {
          checkActive()
          try { await context.register(path, single?.external ? { identity: file.identity, size: file.size, sha256: file.sha256 } : undefined) }
          catch { throw new PythonFileError('OUTPUT_REGISTRATION_FAILED', 'File saved, but result registration failed. Resume the export instead of rerunning Python.') }
          file.registered = true
          await save(journal)
        }
      }
      if (await missingStat(journal.stage)) { await verifyStage(journal); await rmdir(journal.stage) }
      return resultFor(journal)
    } catch (error) { return resultFor(journal, pythonExportFailure(error)) }
  }
  return {
    async resume(): Promise<PythonExportResult | undefined> {
      checkActive()
      const stored = await diagnoseJsonWithBackup(journalPath, value => {
        const parsed = journalSchema.safeParse(value)
        return parsed.success ? parsed.data : null
      })
      checkActive()
      if (stored.state === 'missing') return undefined
      if (stored.state !== 'found') throw new PythonFileError('OUTPUT_SAVE_FAILED', 'Python export receipt is unavailable; the script was not rerun.')
      const journal = stored.value
      if (journal.workspace !== workspace || journal.target !== target || journal.mode !== (single ? 'single' : 'directory') ||
        (journal.previous && !single) || dirname(journal.stage) !== base ||
        !basename(journal.stage).startsWith(stagePrefix + key + '-') || journal.files.some(file => !pythonRelativePath(file.parts.join('/'))) ||
        (single && (journal.files.length !== 1 || journal.files[0]?.parts.join('/') !== single.guestName))) throw denied()
      return finish(journal)
    },
    async collect(root: string): Promise<PythonExportResult> {
      checkActive()
      const entries = await scanPythonTree(root, { signal, account: pythonTreeBudget('output'), files: single ? [single.guestName] : undefined })
        .catch((error: unknown) => { if (pythonErrno(error, 'ENOENT')) throw new PythonFileError('NO_OUTPUT', 'Python produced no requested output file.'); throw error })
      if (!entries.length) throw new PythonFileError('NO_OUTPUT', 'Python produced no output files.')
      let previous: Previous | undefined
      for (const { parts } of entries) {
        const path = targetFor(parts)
        await context.validateDirectory(dirname(path))
        context.validateFile(path)
        const existing = await missingStat(path)
        if (!existing && context.requireExisting) throw conflict()
        if (existing) {
          const id = pythonFileIdentity(existing)
          if (!single || !context.canReplaceExisting?.(path, id) || !existing.isFile() || existing.nlink !== 1n ||
            existing.size > 128n * 1024n || existing.ino === 0n) throw conflict()
          previous = { identity: id, size: Number(existing.size), mode: Number(existing.mode & 0o777n),
            sha256: await copyPythonBytes({ path, parts, stat: existing }, undefined, signal) }
        }
      }
      await pythonDirectory(base)
      checkActive()
      // Windows mkdtemp can reject long paths before creating the directory.
      const stage = join(base, `${stagePrefix}${key}-${randomBytes(12).toString('hex')}`)
      await mkdir(stage, { mode: 0o700 })
      const stageStat = await pythonDirectory(stage)
      const journal: Journal = { version: 1, workspace, target, mode: single ? 'single' : 'directory', stage,
        stageIdentity: pythonFileIdentity(stageStat), previous, files: [] }
      let recorded = false
      try {
        for (const [index, source] of entries.entries()) {
          const path = stagePath(journal, index)
          const sha256 = await copyPythonBytes(source, path, signal)
          const stat = await lstat(path, { bigint: true })
          journal.files.push({ parts: source.parts, size: Number(stat.size), sha256, identity: pythonFileIdentity(stat), saved: false, registered: false })
        }
        checkActive()
        await save(journal)
        recorded = true
        return await finish(journal)
      } finally {
        if (!recorded && await verifyStage(journal).then(() => true, () => false)) {
          for (const index of entries.keys()) await unlink(stagePath(journal, index)).catch(() => undefined)
          await rmdir(stage).catch(() => undefined)
        }
      }
    },
  }
}
