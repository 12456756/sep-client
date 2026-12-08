import { execFile } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { SaxesParser } from 'saxes'

const exec = promisify(execFile)
const msixName = 'YuanjiAI.ShareTarget.msix'
const certificateName = 'YuanjiAI.ShareTarget.cer'
const publisher = 'CN=YuanjiAI Share Target Local Integration'
const foundation = 'http://schemas.microsoft.com/appx/manifest/foundation/windows10'

function validateWindowsShareManifest(manifest) {
  const parser = new SaxesParser({ xmlns: true })
  let depth = 0
  let identity
  parser.on('opentag', tag => {
    depth++
    if (depth !== 2 || tag.uri !== foundation || tag.local !== 'Identity') return
    if (identity) throw new Error('Duplicate Windows share target package identity')
    identity = tag.attributes
  })
  parser.on('closetag', () => { depth-- })
  parser.write(manifest).close()
  const version = identity?.Version?.value
  if (identity?.Name?.value !== 'YuanjiAI.ShareTarget.Dev' || identity.Publisher?.value !== publisher
    || identity.ProcessorArchitecture?.value !== 'x64' || !/^\d{1,5}(\.\d{1,5}){3}$/.test(version ?? '')) {
    throw new Error('Windows share target package identity, publisher or architecture does not match CSEP')
  }
  return version
}

async function inspectPackage(file, env) {
  if (process.platform !== 'win32' || !env.SystemRoot || !isAbsolute(env.SystemRoot)) throw new Error('Windows share target signing must be verified on Windows')
  const powershell = join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const childEnv = Object.fromEntries(Object.entries(env).filter(([name]) => name.toLowerCase() !== 'psmodulepath'))
  const command = `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive = [IO.Compression.ZipFile]::OpenRead($env:SEP_WECHAT_VERIFY_FILE)
    try {
      $manifests = @($archive.Entries | Where-Object FullName -CEQ 'AppxManifest.xml')
      $signatures = @($archive.Entries | Where-Object FullName -CEQ 'AppxSignature.p7x')
      if ($manifests.Count -ne 1 -or $manifests[0].Length -gt 65536 -or $signatures.Count -ne 1 -or $signatures[0].Length -le 0) {
        throw 'MSIX must contain a manifest and its own signature'
      }
      $reader = [IO.StreamReader]::new($manifests[0].Open())
      try {
        $buffer = New-Object 'char[]' 65537
        $count = $reader.ReadBlock($buffer, 0, $buffer.Length)
        if ($count -ge $buffer.Length) { throw 'MSIX manifest is too large' }
        $manifest = [string]::new($buffer, 0, $count)
      } finally { $reader.Dispose() }
    } finally { $archive.Dispose() }
    $s = Get-AuthenticodeSignature -LiteralPath $env:SEP_WECHAT_VERIFY_FILE
    $field = $s.GetType().GetField('win32Error', [Reflection.BindingFlags]'Instance,NonPublic')
    $code = if ($field) { '{0:X8}' -f $field.GetValue($s) } else { '' }
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    @{ manifest = $manifest; status = $s.Status.ToString(); code = $code; subject = $s.SignerCertificate.Subject; thumbprint = $s.SignerCertificate.Thumbprint } | ConvertTo-Json -Compress
  `
  const { stdout } = await exec(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command], {
    env: { ...childEnv, SEP_WECHAT_VERIFY_FILE: file }, windowsHide: true, timeout: 30_000, maxBuffer: 512 * 1024,
  })
  return JSON.parse(stdout)
}

export async function afterWindowsSharePack(context, { env = process.env, inspect = inspectPackage } = {}) {
  const source = env.SEP_WINDOWS_SHARE_TARGET_DIR?.trim()
  if (context.electronPlatformName !== 'win32' || context.arch !== 1 || !source) return
  if (!isAbsolute(source)) throw new Error('SEP_WINDOWS_SHARE_TARGET_DIR must be absolute')
  const sourceMsix = join(source, msixName)
  const msix = await readFile(sourceMsix)
  const signer = await inspect(sourceMsix, env)
  const version = validateWindowsShareManifest(signer.manifest)
  const certificate = await readFile(join(source, certificateName)).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return null
  })
  if (signer.subject !== publisher || !/^[0-9A-F]{40}$/.test(signer.thumbprint ?? '')) throw new Error('Missing or unexpected Windows share target signer')
  const leaf = certificate && new X509Certificate(certificate)
  if (leaf && (!leaf.raw.equals(certificate) || leaf.ca || leaf.fingerprint.replaceAll(':', '') !== signer.thumbprint)) {
    throw new Error('Windows share target certificate must be the DER public leaf used to sign the MSIX')
  }
  // Allow only the Windows untrusted-root result for a documented internal cert, never a bad digest or an unsigned file.
  if (signer.status !== 'Valid' && !(leaf && signer.code === '800B0109')) throw new Error('Windows share target signature verification failed')
  if (!(await readFile(sourceMsix)).equals(msix)) throw new Error('Windows share target changed during verification')

  const destination = join(context.appOutDir, 'resources', 'windows-share-target')
  await mkdir(destination, { recursive: true })
  await writeFile(join(destination, msixName), msix, { flag: 'wx' })
  if (certificate) await writeFile(join(destination, certificateName), certificate, { flag: 'wx' })
  await writeFile(join(destination, 'version.txt'), `${version}\n`, { flag: 'wx' })
}
