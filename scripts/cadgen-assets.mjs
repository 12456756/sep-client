import { createHash } from 'node:crypto'
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { unzipSync, zipSync } from 'fflate'
import { open as openZip } from 'yauzl'
import { cadgenUvAssets } from './cadgen-uv-assets.mjs'

const execute = promisify(execFile)
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const version = '0.7.21'
const pythonVersion = '3.13.18'
const project = dirname(dirname(fileURLToPath(import.meta.url)))
const nativeCode = bytes => bytes.length >= 4 && (bytes[0] === 0x4d && bytes[1] === 0x5a ||
  [0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca]
    .includes(new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0)))

async function prepareUv(directory, platform, arch) {
  const asset = cadgenUvAssets.find(item => item.component.platform === platform && item.component.arch === arch)
  if (!asset) throw new Error(`Unsupported CAD target: ${platform}-${arch}`)
  const cache = join(project, 'node_modules', '.cache', 'csep-cadgen', 'upstream')
  await mkdir(cache, { recursive: true })
  const archive = join(cache, asset.component.archive)
  let bytes = await readFile(archive).catch(() => undefined)
  if (!bytes || digest(bytes) !== asset.component.sha256) {
    const response = await fetch(new URL(asset.component.archive, asset.origin), { signal: AbortSignal.timeout(180000) })
    if (!response.ok) throw new Error('CAD build uv download failed')
    bytes = Buffer.from(await response.arrayBuffer())
    if (bytes.length !== asset.component.bytes || digest(bytes) !== asset.component.sha256) throw new Error('CAD build uv checksum mismatch')
    await writeFile(archive, bytes)
  }
  await mkdir(directory, { recursive: true })
  const contents = unzipSync(bytes)
  for (const file of asset.component.files) {
    const bytes = contents[file.archivePath]
    if (!bytes || digest(bytes) !== file.sha256) throw new Error('CAD build uv file checksum mismatch')
    await writeFile(join(directory, file.name), bytes, { mode: file.executable ? 0o755 : 0o644 })
    if (file.executable) await chmod(join(directory, file.name), 0o755)
  }
  await writeFile(join(directory, 'LICENSE'), Buffer.concat(asset.component.files.filter(file => file.name.startsWith('LICENSE'))
    .map(file => Buffer.from(contents[file.archivePath]))))
  return join(directory, platform === 'win32' ? 'uv.exe' : 'uv')
}

async function signWheel(path, sign) {
  const contents = unzipSync(await readFile(path))
  const attributes = new Map()
  const zip = await new Promise((resolve, reject) => openZip(path, { lazyEntries: true }, (error, value) => error ? reject(error) : resolve(value)))
  try {
    await new Promise((resolve, reject) => {
      zip.on('error', reject)
      zip.on('end', resolve)
      zip.on('entry', entry => {
        attributes.set(entry.fileName, { os: entry.versionMadeBy >>> 8, attrs: entry.externalFileAttributes, mtime: entry.getLastModDate() })
        zip.readEntry()
      })
      zip.readEntry()
    })
  } finally { zip.close() }
  const record = Object.keys(contents).find(name => name.endsWith('.dist-info/RECORD'))
  if (!record) throw new Error('CAD wheel RECORD missing')
  const temporary = await mkdtemp(join(dirname(path), '.sign-'))
  try {
    for (const [name, bytes] of Object.entries(contents)) {
      if (!nativeCode(bytes)) continue
      const file = join(temporary, 'native')
      await writeFile(file, contents[name])
      await sign(file)
      contents[name] = new Uint8Array(await readFile(file))
    }
    const csv = value => /[",\r\n]/.test(value) ? '"' + value.replaceAll('"', '""') + '"' : value
    contents[record] = Buffer.from(Object.entries(contents).map(([name, bytes]) => name === record
      ? csv(name) + ',,'
      : csv(name) + ',sha256=' + createHash('sha256').update(bytes).digest('base64url') + ',' + bytes.length).join('\n') + '\n')
    const entries = Object.fromEntries(Object.entries(contents).map(([name, bytes]) => [name, [bytes, attributes.get(name)]]))
    await writeFile(path, zipSync(entries, { level: 6 }))
  } finally { await rm(temporary, { recursive: true, force: true }) }
}

async function collectFiles(directory, sign) {
  const files = []
  const contents = {}
  const root = await realpath(directory)
  async function visit(relative = '') {
    for (const name of (await readdir(join(directory, relative))).sort()) {
      if (name === '__pycache__') continue
      const part = relative ? relative + '/' + name : name
      const path = join(directory, part)
      const resolved = await realpath(path)
      if (!resolved.startsWith(root + sep)) throw new Error('CAD build file escapes staging directory')
      const info = await stat(path)
      if (info.isDirectory()) { await visit(part); continue }
      if (!info.isFile() || files.length >= 20000) throw new Error('Unsupported CAD component file')
      // Symlink aliases become ordinary files so Windows and macOS use the same verified installer.
      if ((await lstat(path)).isSymbolicLink()) {
        const bytes = await readFile(path)
        await rm(path)
        await writeFile(path, bytes, { mode: info.mode })
      }
      if (sign && name.endsWith('.whl')) await signWheel(path, sign)
      const executable = Boolean(info.mode & 0o111) || /\.(exe|dll|pyd|dylib|so)$/.test(name)
      let bytes = await readFile(path)
      if (sign && nativeCode(bytes)) {
        await sign(path)
        bytes = await readFile(path)
      }
      files.push({ name: part, bytes: bytes.length, sha256: digest(bytes), executable })
      contents[part] = [bytes, { mtime: new Date('2026-01-01T00:00:00Z'), os: 3,
        attrs: ((executable ? 0o100755 : 0o100644) << 16) >>> 0 }]
    }
  }
  await visit()
  return { files, contents }
}

/** Build hosts fetch upstream dependencies. Installed clients consume this complete offline archive. */
export async function createCadgenBundle(directory, destination, platform, arch, sign) {
  const { files, contents } = await collectFiles(directory, sign)
  const binary = platform === 'win32' ? 'uvx.exe' : 'uvx'
  if (![binary, 'LICENSE'].every(name => files.some(file => file.name === name)) ||
      !files.some(file => file.name.startsWith('python/')) || !files.some(file => file.name.startsWith('wheels/'))) throw new Error('Incomplete CAD bundle')
  const archive = zipSync(contents, { level: 6 })
  if (archive.length > 512 * 1024 * 1024 || files.reduce((sum, file) => sum + file.bytes, 0) > 2 * 1024 * 1024 * 1024) throw new Error('CAD bundle exceeds runtime limits')
  const sha256 = digest(archive)
  const name = `cad-toolbox-${version}-${platform}-${arch}-${sha256}.zip`
  await mkdir(destination, { recursive: true })
  await writeFile(join(destination, name), archive)
  return { id: 'cad-toolbox', version, platform, arch, binary, archive: name, sha256, bytes: archive.length, files }
}

export async function prepareCadgenBundle(destination, platform = process.platform, arch = process.arch, sign) {
  const stagingParent = join(project, 'node_modules', '.cache', 'csep-cadgen', 'staging')
  await mkdir(stagingParent, { recursive: true })
  const staging = await mkdtemp(join(stagingParent, `${platform}-${arch}-`))
  try {
    const runtime = join(staging, 'runtime')
    const targetUv = await prepareUv(runtime, platform, arch)
    const hostUv = platform === process.platform && arch === process.arch ? targetUv : await prepareUv(join(staging, 'host'), process.platform, process.arch)
    const os = { win32: 'windows', darwin: 'macos', linux: 'linux' }[platform]
    const cpu = { x64: 'x86_64', arm64: 'aarch64' }[arch]
    const python = `cpython-${pythonVersion}-${os}-${cpu}-${platform === 'linux' ? 'gnu' : 'none'}`
    const env = { ...process.env, UV_CACHE_DIR: join(stagingParent, 'build-cache'),
      UV_PYTHON_INSTALL_DIR: join(runtime, 'python'), UV_PYTHON_BIN_DIR: join(staging, 'bin') }
    await execute(hostUv, ['python', 'install', python, '--no-bin', '--no-registry', '--no-config'], { env, windowsHide: true, timeout: 300000 })
    const wheels = join(runtime, 'wheels')
    await mkdir(wheels)
    const wheelPlatform = platform === 'win32' ? arch === 'x64' ? 'win_amd64' : 'win_arm64'
      : platform === 'darwin' ? `macosx_14_0_${arch === 'x64' ? 'x86_64' : 'arm64'}` : `manylinux_2_28_${cpu}`
    await execute(hostUv, ['tool', 'run', '--no-config', '--managed-python', '--python', pythonVersion,
      '--with', 'pip', 'python', '-m', 'pip', 'download', '--only-binary=:all:', '--python-version', '3.13',
      '--implementation', 'cp', '--abi', 'cp313', '--platform', wheelPlatform, '--dest', wheels, `cadgen==${version}`],
    { env, windowsHide: true, timeout: 600000, maxBuffer: 8 * 1024 * 1024 })
    return await createCadgenBundle(runtime, destination, platform, arch, sign)
  } finally { await rm(staging, { recursive: true, force: true }) }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const destination = join(project, 'node_modules', '.cache', 'csep-cadgen', 'connector-assets')
  const metadata = join(destination, 'cadgen-component.json')
  const fingerprint = digest(Buffer.concat([
    await readFile(fileURLToPath(import.meta.url)), await readFile(new URL('./cadgen-uv-assets.mjs', import.meta.url)),
  ]))
  try {
    const component = JSON.parse(await readFile(metadata, 'utf8'))
    if (component.buildFingerprint !== fingerprint || component.platform !== process.platform || component.arch !== process.arch ||
        component.version !== version || digest(await readFile(join(destination, component.archive))) !== component.sha256) throw new Error('CAD cache outdated')
  } catch {
    const component = await prepareCadgenBundle(destination)
    await writeFile(metadata, JSON.stringify({ ...component, buildFingerprint: fingerprint }))
  }
}
