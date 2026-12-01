import { constants, type BigIntStats } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { managedFilePath } from '../../pi-extension/guard'
import { ATTACHMENT_MAX_FILE_MIB, attachmentImportLimits } from '../../src/shared/attachment-contracts'
import { attachmentAudioVideoType } from '../../src/shared/attachment-media-formats'
import type { TaskToolPolicy } from './run-types'

const unavailable = '无法读取该素材，请检查文件是否存在、权限是否允许以及路径是否包含链接。'
const outsideWorkspace = '该文件不在当前会话可访问的工作区内。可用「+」添加文件。'
const changed = '素材在读取时发生变化，请重试。'
const imageTypes = new Map([['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.png', 'image/png'], ['.webp', 'image/webp']])

function mentioned(prompt: string, value: string): boolean {
  if (!value || value === '.' || value === '..') return false
  const literal = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  // Chinese instructions may be adjacent to a pasted path without whitespace.
  return new RegExp(String.raw`(?<![\p{Script=Latin}\d_.\\/:@?%+~-])${literal}(?![\p{Script=Latin}\d_.\\/:@?%+~-])`, 'u').test(prompt)
}

function comparisonText(text: string, windows: boolean): string {
  return windows ? text.replaceAll('\\', '/').replace(/(?<![\w:/])\/(?=[a-z]:\/)/gi, '').toLowerCase() : text
}

export function userMentionedMediaPath(prompt: string, candidate: string, windows = process.platform === 'win32'): boolean {
  const path = comparisonText(candidate, windows)
  const text = comparisonText(prompt, windows)
  if (mentioned(text, path)) return true
  const slash = path.lastIndexOf('/')
  return slash > 0 && mentioned(text, path.slice(0, slash)) && mentioned(text, path.slice(slash + 1))
}

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return b.isFile() && b.nlink === 1n && a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs &&
    a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
}

function within(root: string, target: string): boolean {
  const rest = relative(root, target)
  return !isAbsolute(rest) && rest !== '..' && !rest.startsWith(`..${sep}`)
}

export function bindConversationMediaPath(prompt: string, policy: TaskToolPolicy) {
  const { applicationDataRoot } = policy
  const taskWorkspaces = applicationDataRoot && join(applicationDataRoot, 'task-workspaces', 'v1')
  const defaultWorkspace = taskWorkspaces && relative(taskWorkspaces, policy.workspaceDir) && within(taskWorkspaces, policy.workspaceDir)
  const protectedPolicy = applicationDataRoot ? { ...policy, deniedPaths: [...policy.deniedPaths, applicationDataRoot] } : policy
  return async (candidate: string, signal: AbortSignal) => {
    signal.throwIfAborted()
    if (!userMentionedMediaPath(prompt, candidate)) throw new Error('请在本轮消息中明确给出素材路径，或同时给出所在目录和完整文件名。')
    const supplied = process.platform === 'win32' ? candidate.replace(/^\/(?=[a-z]:[\\/])/i, '') : candidate
    const ext = extname(supplied).toLowerCase()
    const mediaType = attachmentAudioVideoType(ext) ?? imageTypes.get(ext)
    if (!mediaType) throw new Error('此路径不是支持的图片或音视频文件。')
    const inWorkspace = within(policy.workspaceDir, resolve(policy.workspaceDir, supplied))
    if (!inWorkspace && policy.fileAccess !== 'local') throw new Error(outsideWorkspace)
    // Preserve the current run's file access; only its bound default workspace is exempt from app data protection.
    const pathPolicy = defaultWorkspace && inWorkspace ? policy : protectedPolicy
    const checkedPath = () => managedFilePath(supplied, pathPolicy)
    const path = checkedPath()
    if (!path) throw new Error(unavailable)
    const before = await lstat(path, { bigint: true }).catch(() => undefined)
    if (!before?.isFile() || before.nlink !== 1n || !before.ino) throw new Error(unavailable)
    if (before.size <= 0n || before.size > attachmentImportLimits.maxFileBytes) throw new Error(`路径素材为空或超过 ${ATTACHMENT_MAX_FILE_MIB} MiB，请检查文件大小。`)
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)).catch(() => undefined)
    if (!handle) throw new Error(unavailable)
    try {
      if (!sameFile(before, await handle.stat({ bigint: true })) || checkedPath() !== path) throw new Error(changed)
      const bytes = Buffer.alloc(Number(before.size))
      let offset = 0
      while (offset < bytes.length) {
        signal.throwIfAborted()
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
        if (!bytesRead) throw new Error(changed)
        offset += bytesRead
      }
      signal.throwIfAborted()
      const after = await lstat(path, { bigint: true }).catch(() => undefined)
      if (!after || !sameFile(before, after) || !sameFile(before, await handle.stat({ bigint: true })) || checkedPath() !== path) throw new Error(changed)
      return { bytes, mediaType, displayName: basename(path), ext }
    } finally { await handle.close() }
  }
}
