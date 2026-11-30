import { constants, lstatSync, realpathSync } from 'node:fs'
import { access } from 'node:fs/promises'
import { isAbsolute, join, parse, relative, sep } from 'node:path'
import type { WechatWorkspaceLocation } from '../domain/wechat-inbox'
import { AppError } from '../errors/app-error'
import { ScopePath } from './scope-path'

function contains(parent: string, child: string): boolean {
  const path = relative(parent, child)
  return path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path)
}

function directoryIdentity(path: string): string {
  const info = lstatSync(path, { bigint: true })
  if (!info.isDirectory() || info.isSymbolicLink() || info.ino === 0n || realpathSync(path) !== path) throw new AppError('WORKSPACE_INVALID')
  return `${info.dev}:${info.ino}:${info.birthtimeNs}`
}

export async function captureWechatWorkspace(selected: string, applicationDataRoot: string, managedTaskId?: string): Promise<WechatWorkspaceLocation> {
  try {
    const path = realpathSync(selected)
    const privateRoot = realpathSync(applicationDataRoot)
    const managedRoot = new ScopePath(privateRoot).workspaceBaseRoot()
    const parts = relative(managedRoot, path).split(sep)
    const managed = managedTaskId !== undefined && parts.length === 3 && parts[2] === managedTaskId &&
      contains(managedRoot, path) && path === join(managedRoot, ...parts) && realpathSync(selected) === selected
    if (path === parse(path).root || contains(path, privateRoot) || (contains(privateRoot, path) && !managed) ||
        path.split(sep).some(part => /^(?:\.csep.*|\.git|\.ssh|\.aws|\.azure|\.gnupg|\.codex|\.agents|\.pi-runs|\.pi-sessions)$/iu.test(part))) {
      throw new Error('Restricted folder.')
    }
    const identity = directoryIdentity(path)
    await access(path, constants.R_OK | constants.W_OK)
    const location = { path, identity }
    assertWechatWorkspace(location)
    return location
  } catch {
    throw new AppError('WORKSPACE_INVALID', { message: '请选择一个可读写的专用工作目录，不能选择磁盘根目录、客户端数据目录或其上级。' })
  }
}

export function assertWechatWorkspace(location: WechatWorkspaceLocation): void {
  try { if (directoryIdentity(location.path) === location.identity) return } catch { /* Require a fresh grant. */ }
  throw new AppError('WORKSPACE_INVALID', { message: '微信工作区已移动、替换或不可用，请在 CSEP 重新授权。' })
}
