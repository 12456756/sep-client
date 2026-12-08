import { execFile } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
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
  let packageRoot = false
  let identity
  parser.on('doctype', () => { throw new Error('Unexpected Windows share target manifest DTD') })
  parser.on('opentag', tag => {
    depth++
    if (depth === 1) packageRoot = tag.uri === foundation && tag.local === 'Package'
    if (depth !== 2 || tag.uri !== foundation || tag.local !== 'Identity') return
    if (identity) throw new Error('Duplicate Windows share target package identity')
    identity = tag.attributes
  })
  parser.on('closetag', () => { depth-- })
  parser.write(manifest).close()
  const version = identity?.Version?.value
  if (!packageRoot || identity?.Name?.value !== 'YuanjiAI.ShareTarget.Dev' || identity.Publisher?.value !== publisher
    || identity.ProcessorArchitecture?.value !== 'x64' || !/^\d{1,5}(\.\d{1,5}){3}$/.test(version ?? '')) {
    throw new Error('Windows share target package identity, publisher or architecture does not match CSEP')
  }
  return version
}

async function inspectPackage(file, env, unsigned = false) {
  if (process.platform !== 'win32' || !env.SystemRoot || !isAbsolute(env.SystemRoot)) throw new Error('Windows share target package must be verified on Windows')
  const powershell = join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const childEnv = Object.fromEntries(Object.entries(env).filter(([name]) => name.toLowerCase() !== 'psmodulepath'))
  const command = `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive = [IO.Compression.ZipFile]::OpenRead($env:SEP_WECHAT_VERIFY_FILE)
    try {
      $manifests = @($archive.Entries | Where-Object FullName -CEQ 'AppxManifest.xml')
      $signatures = @($archive.Entries | Where-Object FullName -CEQ 'AppxSignature.p7x')
      if ($manifests.Count -ne 1 -or $manifests[0].Length -gt 65536 -or
        ${unsigned ? `$signatures.Count -ne 0 -or @($archive.Entries | Where-Object FullName -IEQ 'AppxSignature.p7x').Count -ne 0` : '$signatures.Count -ne 1 -or $signatures[0].Length -le 0'}) {
        throw '${unsigned ? 'Expected an unsigned MSIX with exactly one manifest' : 'MSIX must contain a manifest and its own signature'}'
      }
      ${unsigned ? `foreach ($name in @('AppxBlockMap.xml', '[Content_Types].xml', 'YuanjiAI.ShareTarget.exe')) {
        if (@($archive.Entries | Where-Object { $_.FullName -ceq $name -and $_.Length -gt 0 }).Count -ne 1) { throw 'Missing unsigned share target package part' }
      }` : ''}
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
  const unsigned = env.SEP_WINDOWS_SHARE_TARGET_UNSIGNED_MSIX?.trim()
  if (context.electronPlatformName !== 'win32' || context.arch !== 1 || (!source && !unsigned)) return
  if (source && unsigned) throw new Error('Choose exactly one Windows share target signing mode')
  const destination = join(context.appOutDir, 'resources', 'windows-share-target')
  if (unsigned) {
    if (!isAbsolute(unsigned) || !unsigned.toLowerCase().endsWith('.msix')) throw new Error('SEP_WINDOWS_SHARE_TARGET_UNSIGNED_MSIX must be an absolute MSIX path')
    const msix = await readFile(unsigned)
    if (!msix.length || msix.length > 2 * 1024 * 1024) throw new Error('Unexpected unsigned Windows share target size')
    const details = await inspect(unsigned, env, true)
    if (details.status !== 'NotSigned' || details.subject) throw new Error('Local signing requires a genuinely unsigned Windows share target')
    const version = validateWindowsShareManifest(details.manifest)
    if (!(await readFile(unsigned)).equals(msix)) throw new Error('Windows share target changed during verification')
    await mkdir(destination, { recursive: true })
    await writeFile(join(destination, 'YuanjiAI.ShareTarget.unsigned.msix'), msix, { flag: 'wx' })
    await writeFile(join(destination, 'unsigned-sha256.txt'), `${createHash('sha256').update(msix).digest('hex')}\n`, { flag: 'wx' })
    await writeFile(join(destination, 'version.txt'), `${version}\n`, { flag: 'wx' })
    return
  }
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

  await mkdir(destination, { recursive: true })
  await writeFile(join(destination, msixName), msix, { flag: 'wx' })
  if (certificate) await writeFile(join(destination, certificateName), certificate, { flag: 'wx' })
  await writeFile(join(destination, 'version.txt'), `${version}\n`, { flag: 'wx' })
}
