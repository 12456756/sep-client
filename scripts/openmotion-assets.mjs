import { createHash } from 'node:crypto'
import { createReadStream, constants } from 'node:fs'
import { execFile } from 'node:child_process'
import { chmod, copyFile, lstat, mkdir, open, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

export const openMotionTargets = Object.freeze(['win-x64', 'mac-x64', 'mac-arm64'])
const hex = /^[0-9a-f]{64}$/
const maxFiles = 20_000
const maxBytes = 1024 ** 3
const guard = 'shared/csep-render-guard.mjs'
const fixedInputs = ['shared/hyperframes-capture-fix.mjs', 'node_modules/hyperframes/bin/hyperframes.mjs',
  'node_modules/hyperframes/dist/chunk-IAZ2A7D6.js', 'node_modules/gsap/dist/gsap.min.js', 'notices/THIRD-PARTY-NOTICES.txt']
const packages = [['node_modules/hyperframes/package.json', '0.9.7'], ['node_modules/gsap/package.json', '3.15.0']]
const guardSource = fileURLToPath(new URL('./openmotion-render-guard.mjs', import.meta.url))
const exec = promisify(execFile)

function targetFor({ electronPlatformName, arch }) {
  const cpu = typeof arch === 'string' ? arch : { 1: 'x64', 3: 'arm64' }[arch]
  const target = `${electronPlatformName === 'darwin' ? 'mac' : electronPlatformName === 'win32' ? 'win' : 'unsupported'}-${cpu}`
  return openMotionTargets.includes(target) ? target : undefined
}

function executablePaths(target) {
  const suffix = target.startsWith('win-') ? '.exe' : ''
  return [`node/node${suffix}`, `browser/chrome-headless-shell${suffix}`]
}

function macSignable(path) {
  return executablePaths('mac-x64').includes(path) || /\.(?:dylib|node)$/.test(path)
}

async function verifyArchitecture(path, target) {
  const file = await open(path, 'r')
  try {
    const header = Buffer.alloc(64)
    const { bytesRead } = await file.read(header, 0, header.length, 0)
    if (target === 'win-x64') {
      if (bytesRead === 64 && header.readUInt16LE(0) === 0x5a4d) {
        const pe = Buffer.alloc(6)
        if ((await file.read(pe, 0, pe.length, header.readUInt32LE(0x3c))).bytesRead === pe.length &&
          pe.readUInt32LE(0) === 0x4550 && pe.readUInt16LE(4) === 0x8664) return
      }
    } else if (bytesRead >= 32 && header.readUInt32LE(0) === 0xfeedfacf &&
      header.readUInt32LE(4) === (target === 'mac-arm64' ? 0x0100000c : 0x01000007)) return
    throw new Error(`Unexpected OpenMotion binary architecture (${target}): ${path}`)
  } finally { await file.close() }
}

function validPath(path) {
  return typeof path === 'string' && path.length <= 240 && path.split('/').every(part => part.length &&
    !Array.from(part).some(char => char.charCodeAt(0) < 0x20) &&
    !/[<>:"|?*\\]|[. ]$|^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/iu.test(part))
}

export async function sha256(path) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

async function scan(root, staged) {
  const entries = new Map()
  let size = 0
  let count = 0
  const seen = new Set()
  async function walk(prefix = '') {
    for (const file of await readdir(join(root, prefix), { withFileTypes: true })) {
      const path = prefix ? `${prefix}/${file.name}` : file.name
      if (++count > maxFiles || !validPath(path) || seen.has(path.toLowerCase())) throw new Error('Invalid OpenMotion resource path')
      seen.add(path.toLowerCase())
      if (file.isDirectory()) {
        if (/\.(?:app|framework)$/i.test(file.name)) throw new Error('Use the standalone headless-shell distribution')
        await walk(path)
        continue
      }
      if (!file.isFile()) throw new Error(`OpenMotion resources must be regular files: ${path}`)
      if (path === 'manifest.json' || (staged && path === guard)) continue
      if (path === guard) throw new Error('The renderer guard is provided by CSEP')
      const info = await lstat(join(root, path))
      size += info.size
      if (!info.isFile() || info.nlink !== 1 || size > maxBytes) throw new Error('Invalid OpenMotion resource size or link')
      entries.set(path, await sha256(join(root, path)))
    }
  }
  await walk()
  return entries
}

async function validateContents(root, target, entries) {
  for (const file of [...executablePaths(target), ...fixedInputs, ...packages.map(([path]) => path)]) {
    if (!entries.has(file) || (await lstat(join(root, file))).size === 0) throw new Error(`Missing OpenMotion resource: ${file}`)
  }
  for (const file of target.startsWith('mac-') ? [...entries.keys()].filter(macSignable) : executablePaths(target)) {
    await verifyArchitecture(join(root, file), target)
  }
  for (const [file, version] of packages) {
    if (JSON.parse(await readFile(join(root, file), 'utf8')).version !== version) throw new Error(`Unexpected OpenMotion package version: ${file}`)
  }
}

export async function recordOpenMotionBundle(directory, target) {
  if (!isAbsolute(directory) || !openMotionTargets.includes(target)) throw new Error('Use an absolute OpenMotion bundle path and a supported target')
  const root = await realpath(directory)
  const entries = await scan(root, false)
  await validateContents(root, target, entries)
  const path = join(root, 'manifest.json')
  await writeFile(path, `${JSON.stringify({ schema: 1, target, files: [...entries].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0) })}\n`, { flag: 'wx' })
  return sha256(path)
}

async function verify(root, target, digest, staged = false) {
  const path = join(root, 'manifest.json')
  const info = await lstat(path)
  if (!info.isFile() || info.nlink !== 1 || info.size > 4 * 1024 ** 2) throw new Error('Invalid OpenMotion manifest file')
  const bytes = await readFile(path)
  const actualDigest = createHash('sha256').update(bytes).digest('hex')
  if (digest !== undefined && actualDigest !== digest) throw new Error(`OpenMotion manifest SHA-256 mismatch: ${target}`)
  const receipt = JSON.parse(bytes)
  if (receipt?.schema !== 1 || receipt.target !== target || !Array.isArray(receipt.files) || receipt.files.length > maxFiles) {
    throw new Error(`Invalid OpenMotion manifest or architecture: ${target}`)
  }
  const entries = await scan(root, staged)
  const declared = new Set()
  for (const line of receipt.files) {
    if (!Array.isArray(line) || line.length !== 2 || !validPath(line[0]) || !hex.test(line[1]) || declared.has(line[0]) || entries.get(line[0]) !== line[1]) {
      throw new Error(`OpenMotion resource mismatch: ${target} ${JSON.stringify(line?.[0])}`)
    }
    declared.add(line[0])
  }
  if (declared.size !== entries.size) throw new Error(`Undeclared OpenMotion resource: ${target}`)
  await validateContents(root, target, entries)
  if (staged && (!(await lstat(join(root, guard))).isFile() ||
    await sha256(join(root, guard)) !== await sha256(guardSource))) throw new Error('OpenMotion renderer guard mismatch')
  return { entries, digest: actualDigest }
}

export async function verifyOpenMotionReleaseBundle(root, target) {
  if (!openMotionTargets.includes(target) || !isAbsolute(root)) throw new Error('Use an absolute OpenMotion bundle path and a supported target')
  return (await verify(root, target)).digest
}

async function bundle(context, env, fullCheck) {
  const target = targetFor(context)
  if (!target || env.SEP_OPENMOTION_RELEASE_DISABLED === '1') return undefined
  const source = env.SEP_OPENMOTION_RELEASE_DIR
  const digest = env[`SEP_OPENMOTION_${target.toUpperCase().replaceAll('-', '_')}_SHA256`]
  if (!source || !isAbsolute(source) || !digest || !hex.test(digest)) throw new Error(`Configure the approved OpenMotion bundle path and manifest SHA-256 for ${target}`)
  const path = join(await realpath(source), target)
  const root = await realpath(path)
  if (path !== root) throw new Error('An OpenMotion bundle must not redirect outside the build inputs')
  const { entries } = await verify(root, target, digest)
  return fullCheck ? { target, digest, root, entries } : undefined
}

export async function beforeOpenMotionPack(context, env = process.env) { await bundle(context, env, false) }

function stagedRoot(context, target) {
  return target.startsWith('mac-')
    ? join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, 'Contents', 'Resources', 'openmotion')
    : join(context.appOutDir, 'resources', 'openmotion')
}

export async function afterOpenMotionPack(context, env = process.env) {
  const source = await bundle(context, env, true)
  if (!source) return
  const { target, digest, root, entries } = source
  const destination = stagedRoot(context, target)
  await mkdir(destination)
  for (const path of [...entries.keys(), 'manifest.json']) {
    const to = join(destination, path)
    await mkdir(dirname(to), { recursive: true })
    await copyFile(join(root, path), to, constants.COPYFILE_EXCL)
  }
  await copyFile(guardSource, join(destination, guard), constants.COPYFILE_EXCL)
  if (target.startsWith('mac-')) for (const path of executablePaths(target)) await chmod(join(destination, path), 0o755)
  await verify(destination, target, digest, true)
}

export async function afterOpenMotionSign(context, env = process.env) {
  const target = targetFor(context)
  if (!target?.startsWith('mac-') || env.SEP_OPENMOTION_RELEASE_DISABLED === '1') return
  const root = stagedRoot(context, target)
  const receipt = JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8'))
  if (receipt?.schema !== 1 || receipt.target !== target || !Array.isArray(receipt.files)) throw new Error('Missing signed OpenMotion resources')
  // codesign changes Mach-O bytes; verify signatures rather than the pre-sign hashes here.
  const binaries = new Set([...executablePaths(target), ...receipt.files.map(([path]) => path).filter(path => validPath(path) && macSignable(path))])
  for (const file of binaries) {
    const path = join(root, file)
    await verifyArchitecture(path, target)
    await exec('/usr/bin/codesign', ['--verify', '--strict', path])
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [target, directory] = process.argv.slice(2)
  if (process.argv.length !== 4) throw new Error('Usage: node scripts/openmotion-assets.mjs <target> <absolute-bundle-directory>')
  console.log(await recordOpenMotionBundle(directory, target))
}
