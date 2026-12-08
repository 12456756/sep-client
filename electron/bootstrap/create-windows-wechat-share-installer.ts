import { execFile } from 'node:child_process'
import { lstat, readFile } from 'node:fs/promises'
import { X509Certificate } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import type { App } from 'electron'
import type { WindowsWechatShareInstallerPort } from '../service/windows-wechat-share-service'
import type { WindowsWechatShareStatus } from '../../src/shared/windows-wechat-share-contracts'

const execFileAsync = promisify(execFile)
const packageName = 'YuanjiAI.ShareTarget.Dev'
const publisher = 'CN=YuanjiAI Share Target Local Integration'
const protocol = 'yuanji-wechat-share'
const getPackage = `$p = Get-AppxPackage -Name '${packageName}' -Publisher '${publisher}' | Where-Object { -not $_.IsResourcePackage }`
const appxVersion = /^\d{1,5}(\.\d{1,5}){3}$/

function newerVersion(candidate: string, installed: string): boolean {
  const current = installed.split('.').map(Number)
  for (const [index, segment] of candidate.split('.').map(Number).entries()) {
    if (segment !== current[index]) return segment > current[index]
  }
  return false
}

type ProtocolClient = Pick<App, 'isDefaultProtocolClient' | 'setAsDefaultProtocolClient' | 'removeAsDefaultProtocolClient'>
const messages: Record<WindowsWechatShareStatus['status'], string> = {
  enabled: '微信分享入口已启用。', disabled: '微信分享入口尚未启用。', unavailable: '当前客户端未包含可选的微信分享组件。',
  repair: '微信分享组件已安装，但入口注册未完成，请重试。', busy: '正在处理微信分享入口，请稍候。', error: '微信分享入口操作失败，主客户端不受影响。',
  update: '客户端包含新版微信分享组件，可在此处更新。',
  untrusted: 'Windows 未信任分享组件的签名。请联系管理员确认并信任内测证书后重试，或继续使用主客户端。', conflict: '检测到其他程序已注册微信分享唤起入口，未覆盖原注册。',
}
const result = (status: WindowsWechatShareStatus['status'], installed = false, packageVersion?: string, certificateAvailable = false): WindowsWechatShareStatus => ({ status, installed, certificateAvailable, message: messages[status], ...(packageVersion ? { packageVersion } : {}) })

async function powershell(script: string, msix: string): Promise<string> {
  const root = process.env.SystemRoot
  if (!root || !isAbsolute(root)) throw new Error('Windows system directory not available')
  const executable = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const childEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== 'psmodulepath'))
  const { stdout } = await execFileAsync(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference = 'Stop'; ${script}`], {
    env: { ...childEnv, YUANJI_WECHAT_SHARE_MSIX: msix }, windowsHide: true, timeout: 60_000, maxBuffer: 64 * 1024,
  })
  return stdout.trim()
}

export function createWindowsWechatShareInstaller(application: ProtocolClient, resourcesRoot: string, supported: boolean, openPath: (path: string) => Promise<string>, runPowerShell = powershell): WindowsWechatShareInstallerPort {
  const msix = join(resourcesRoot, 'windows-share-target', 'YuanjiAI.ShareTarget.msix')
  const certificate = join(resourcesRoot, 'windows-share-target', 'YuanjiAI.ShareTarget.cer')
  const bundledVersion = async () => {
    if (!(await lstat(msix).catch(() => undefined))?.isFile()) return ''
    const version = (await readFile(join(resourcesRoot, 'windows-share-target', 'version.txt'), 'utf8').catch(() => '')).trim()
    return appxVersion.test(version) ? version : ''
  }
  const hasCertificate = async () => (await lstat(certificate).catch(() => undefined))?.isFile() === true
  const run = (script: string) => runPowerShell(script, msix)
  const certificateMatches = async () => {
    if (!supported || !await bundledVersion() || !await hasCertificate()) return false
    const bytes = await readFile(certificate)
    const cert = new X509Certificate(bytes)
    if (cert.ca || !cert.raw.equals(bytes)) return false
    const signer = await run(`$c = (Get-AuthenticodeSignature -LiteralPath $env:YUANJI_WECHAT_SHARE_MSIX).SignerCertificate; if ($c -and $c.Subject -ceq '${publisher}') { $c.Thumbprint }`)
    return cert.fingerprint.replaceAll(':', '') === signer.toUpperCase()
  }
  const packageVersion = async () => {
    const version = await run(`${getPackage}; if ($p) { $p.Version.ToString() }`)
    if (version && !appxVersion.test(version)) throw new Error('Invalid installed share target version')
    return version
  }
  const userChoice = `Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\${protocol}\\UserChoice`
  const hasForeignProtocol = async () => {
    const registration = await run(`
      if ([Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('${userChoice}')) { 'override' }
      elseif ([Microsoft.Win32.Registry]::ClassesRoot.OpenSubKey('${protocol}')) { 'present' }
    `)
    return registration === 'override' || (registration === 'present' && !application.isDefaultProtocolClient(protocol))
  }
  return {
    async inspect() {
      if (!supported) return result('unavailable')
      try {
        const version = await packageVersion()
        const candidate = await bundledVersion()
        if ((version || candidate) && await hasForeignProtocol()) return result('conflict', !!version, version)
        if (version) {
          const status = candidate && newerVersion(candidate, version) ? 'update' : application.isDefaultProtocolClient(protocol) ? 'enabled' : 'repair'
          return result(status, true, version)
        }
        return result(candidate ? 'disabled' : 'unavailable')
      } catch { return result('error') }
    },
    async install() {
      if (!supported) return result('unavailable')
      let installed = false
      let version: string | undefined
      try {
        version = await packageVersion()
        installed = !!version
        const candidate = await bundledVersion()
        if (!version && !candidate) return result('unavailable')
        if (await hasForeignProtocol()) return result('conflict', installed, version)
        if (candidate && (!version || newerVersion(candidate, version))) {
          await run('Add-AppxPackage -Path $env:YUANJI_WECHAT_SHARE_MSIX')
          version = await packageVersion()
          installed = !!version
          if (!version || newerVersion(candidate, version)) return result('error', installed, version)
        }
        if (await hasForeignProtocol()) return result('conflict', installed, version)
        if (!application.isDefaultProtocolClient(protocol)) {
          if (!application.setAsDefaultProtocolClient(protocol) || !application.isDefaultProtocolClient(protocol)) return result('repair', true)
        }
        return result('enabled', true, version)
      } catch (error) {
        const failure = error as { stderr?: unknown; stdout?: unknown } | null
        const untrusted = [failure?.stderr, failure?.stdout].some(text => typeof text === 'string' && /\b0x800b010[9a]\b/i.test(text))
        return result(untrusted ? 'untrusted' : 'error', installed, version, untrusted && await certificateMatches().catch(() => false))
      }
    },
    async uninstall() {
      if (!supported) return result('unavailable')
      try {
        await run(`${getPackage}; foreach ($package in $p) { Remove-AppxPackage -Package $package.PackageFullName }`)
        const remaining = await packageVersion()
        if (remaining) return result('error', true, remaining)
        if (application.isDefaultProtocolClient(protocol) && !application.removeAsDefaultProtocolClient(protocol)) return result('error')
        return result(await bundledVersion() ? 'disabled' : 'unavailable')
      } catch { return result('error', !!await packageVersion().catch(() => '')) }
    },
    async openCertificate() {
      try { return await certificateMatches() && (await openPath(certificate)) === '' }
      catch { return false }
    },
  }
}
