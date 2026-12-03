import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { writeJsonAtomic } from './atomic-file'
import type { ScopePath, TaskOwnerScope } from './scope-path'

const schema = z.object({ version: z.literal(1), enabled: z.boolean() }).strict()

export class MediaQuotePreferenceStore {
  constructor(private readonly paths: ScopePath) {}

  private file(scope: TaskOwnerScope) { return join(this.paths.ownerRoot(scope), 'media-quote-preference.json') }

  async read(scope: TaskOwnerScope): Promise<boolean> {
    try { return schema.parse(JSON.parse(await readFile(this.file(scope), 'utf8'))).enabled }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw error
    }
  }

  async write(scope: TaskOwnerScope, enabled: boolean): Promise<void> {
    await writeJsonAtomic(this.file(scope), schema.parse({ version: 1, enabled }))
  }
}
