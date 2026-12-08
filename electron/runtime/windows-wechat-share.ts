import { Buffer } from 'node:buffer'
import { createConnection } from 'node:net'
import { attachmentImportLimits } from '../../src/shared/attachment-contracts'

const activation = /^--yuanji-wechat-share=([a-f0-9]{32})$|^yuanji-wechat-share:\/\/receive\/([a-f0-9]{32})\/?$/

export function parseWindowsWechatShareArg(arg: string): string | undefined {
  const match = activation.exec(arg)
  return match?.[1] ?? match?.[2]
}

export function windowsWechatSharePipe(id: string): string {
  if (!/^[a-f0-9]{32}$/.test(id)) throw new Error('WECHAT_TRANSCRIPT_INVALID')
  return `\\\\.\\pipe\\YuanjiAI.WechatShare.v1.${id}`
}

/** One length-prefixed ZIP, one status byte. No paths or open-ended streams. */
export async function receiveWindowsWechatShare(id: string, consume: (archive: Buffer, signal: AbortSignal) => Promise<boolean>): Promise<boolean> {
  const socket = createConnection(windowsWechatSharePipe(id))
  const controller = new AbortController()
  const header = Buffer.alloc(4)
  let bytes: Buffer | undefined
  let offset = 0
  let headerOffset = 0
  let completed = false
  const accepted = await new Promise<boolean>(resolve => {
    const timeout = setTimeout(() => finish(false), 20_000)
    const finish = (ok: boolean) => {
      clearTimeout(timeout)
      if (!ok) controller.abort()
      resolve(ok)
    }
    socket.on('error', () => finish(false))
    socket.once('close', () => finish(false))
    socket.on('data', (chunk: Buffer) => {
      if (controller.signal.aborted) return
      if (completed) { finish(false); return }
      let remainder = chunk
      if (headerOffset < 4) {
        const read = chunk.copy(header, headerOffset)
        headerOffset += read
        if (headerOffset < 4) return
        remainder = chunk.subarray(read)
        const size = header.readUInt32LE()
        if (size < 22 || size > attachmentImportLimits.maxFileBytes) { finish(false); return }
        bytes = Buffer.alloc(size)
      }
      if (!bytes || remainder.length > bytes.length - offset) { finish(false); return }
      offset += remainder.copy(bytes, offset)
      if (offset !== bytes.length) return
      completed = true
      void Promise.resolve().then(() => consume(bytes!, controller.signal)).then(finish, () => finish(false))
    })
  })
  if (!socket.destroyed) {
    socket.end(Buffer.from([accepted ? 1 : 0]), () => socket.destroy())
  }
  return accepted
}
