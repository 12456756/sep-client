import { AppError } from './app-error'

const messages = {
  'wechat-unbound': '请先在连接器中绑定微信。',
  'wechat-rebind': '微信授权已失效，请重新扫码。',
  'wechat-no-context': '请先在手机微信的 ClawBot 会话发一条消息，再从 CSEP 发送。',
} as const

export class WechatOutboundUnavailableError extends AppError {
  constructor(readonly reason: keyof typeof messages) {
    super('INVALID_STATE', { message: messages[reason] })
  }
}

export class WechatOutboundUncertainError extends AppError {
  constructor() {
    super('INVALID_STATE', { message: '无法确认微信是否收到，请先查看微信会话，不要自动重发。' })
  }
}
