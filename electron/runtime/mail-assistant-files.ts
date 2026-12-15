import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { resolve } from 'node:path'
import { isManagedReadException, managedFilePath, type ToolPolicy } from '../../pi-extension/guard'
import { ConnectorInputError, type ConnectorFileReader } from '../domain/connectors'

/** Only the mail connector receives this task-scoped reader. Nodemailer receives buffers. */
export function mailAssistantFileReader(workspaceDir: string, policy: ToolPolicy | undefined, assertCurrent?: () => void): ConnectorFileReader {
  const denied = (): never => { throw new ConnectorInputError('附件不可读取、超出本次任务权限或文件已变化，请重新检查附件。') }
  const permitted = (input: string): string => {
    if (!policy || policy.workspaceDir !== workspaceDir || !policy.allowedTools.includes('read')) return denied()
    const access = { ...policy, approvedSkillPaths: [] }
    const path = managedFilePath(input, access) ?? (isManagedReadException(input, access) ? resolve(workspaceDir, input) : null)
    if (!path) return denied()
    return path
  }
  return {
    async read(input, maxBytes, signal) {
      signal.throwIfAborted()
      assertCurrent?.()
      try {
        const path = permitted(input)
        const before = await lstat(path, { bigint: true })
        if (!before.isFile() || before.nlink !== 1n || before.ino === 0n || before.size > maxBytes) return denied()
        const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
        try {
          const info = await handle.stat({ bigint: true })
          if (!info.isFile() || info.nlink !== 1n || info.dev !== before.dev || info.ino !== before.ino ||
            info.size !== before.size || info.mtimeNs !== before.mtimeNs || info.ctimeNs !== before.ctimeNs || await realpath(path) !== path) return denied()
          signal.throwIfAborted()
          const buffer = Buffer.alloc(Number(info.size) + 1)
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
          const after = await handle.stat({ bigint: true })
          if (BigInt(bytesRead) !== info.size || after.size !== info.size || after.mtimeNs !== info.mtimeNs || after.ctimeNs !== info.ctimeNs ||
            after.nlink !== 1n || permitted(input) !== path || await realpath(path) !== path) return denied()
          signal.throwIfAborted()
          assertCurrent?.()
          return { path, bytes: buffer.subarray(0, bytesRead), displayName: policy?.attachmentNamesByPath?.get(path) }
        } finally { await handle.close() }
      } catch (error) {
        signal.throwIfAborted()
        if (error instanceof ConnectorInputError) throw error
        return denied()
      }
    },
  }
}
