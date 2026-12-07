const messages = {
  unavailable: '系统安全存储不可用，请重启客户端后重试。',
  read: '无法读取本地连接凭据文件，请检查本地数据目录是否可读。',
  envelope: '本地连接凭据文件格式异常，请重新连接。',
  decrypt: '当前客户端无法解密之前保存的连接凭据，请重新连接。',
  payload: '本地连接凭据内容格式异常，请重新连接。',
  encrypt: '系统安全存储未能加密新凭据，连接未保存。',
  write: '无法写入本地连接凭据文件，请检查本地数据目录是否可写。',
} as const

export class ConnectorStorageError extends Error {
  constructor(readonly reason: keyof typeof messages) {
    super(`Secure connector storage: ${reason}`)
    this.name = 'ConnectorStorageError'
  }
}

export function connectorStorageMessage(error: unknown, fallback: string): string {
  return error instanceof ConnectorStorageError ? messages[error.reason] : fallback
}
