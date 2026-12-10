import type { WindowsWechatShareStatus } from '../../src/shared/windows-wechat-share-contracts'
import { requireScope, type ScopeSource } from './scope-guard'

const busyStatus: WindowsWechatShareStatus = { status: 'busy', installed: false, certificateAvailable: false, message: '正在处理微信分享入口，请稍候。' }

export interface WindowsWechatShareInstallerPort {
  inspect(): Promise<WindowsWechatShareStatus>
  install(finishLocalSigning?: boolean): Promise<WindowsWechatShareStatus>
  uninstall(): Promise<WindowsWechatShareStatus>
  openCertificate(): Promise<boolean>
  cancelSigning?(): Promise<WindowsWechatShareStatus>
}

/** Explicit opt-in only. Construction and status reads never install or trust anything. */
export class WindowsWechatShareService {
  private busy = false

  constructor(private readonly scope: ScopeSource, private readonly installer: WindowsWechatShareInstallerPort) {}

  status(): Promise<WindowsWechatShareStatus> {
    requireScope(this.scope)
    return this.busy ? Promise.resolve(busyStatus) : this.installer.inspect()
  }

  async enable(finishLocalSigning?: boolean): Promise<WindowsWechatShareStatus> {
    return this.change(() => this.installer.install(finishLocalSigning))
  }

  async disable(): Promise<WindowsWechatShareStatus> {
    return this.change(() => this.installer.uninstall())
  }

  async openCertificate(): Promise<boolean> {
    requireScope(this.scope)
    if (this.busy) return false
    this.busy = true
    try { return await this.installer.openCertificate() }
    finally { this.busy = false }
  }

  async cancelSigning(): Promise<WindowsWechatShareStatus> {
    return this.change(() => this.installer.cancelSigning?.() ?? this.installer.inspect())
  }

  private async change(action: () => Promise<WindowsWechatShareStatus>): Promise<WindowsWechatShareStatus> {
    requireScope(this.scope)
    if (this.busy) return busyStatus
    this.busy = true
    try { return await action() }
    finally { this.busy = false }
  }
}
