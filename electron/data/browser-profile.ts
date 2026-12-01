import { lstat, mkdir, realpath } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { resolveUnlinkedChild } from './workspace-result-path'

async function createDirectory(path: string): Promise<void> {
  await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error
  })
}

/** Only a host-derived account directory is accepted, never a tool-supplied path. */
export async function prepareBrowserProfileScope(scopeDir: string): Promise<string> {
  const base = dirname(scopeDir)
  await createDirectory(base)
  const info = await lstat(base)
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Invalid browser profile storage.')
  const root = await realpath(base)
  const name = basename(scopeDir)
  await createDirectory(join(root, name))
  return (await resolveUnlinkedChild(root, name, 'directory')).path
}

export async function prepareBrowserProfile(scopeRoot: string, channel: 'chrome' | 'msedge'): Promise<string> {
  await createDirectory(join(scopeRoot, channel))
  return (await resolveUnlinkedChild(scopeRoot, channel, 'directory')).path
}
