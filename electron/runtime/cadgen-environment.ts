import { constants } from 'node:fs'
import { access, mkdtemp, realpath, rm, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { logger } from '../common/logger'
import { ConnectorInputError } from '../domain/connectors'
import { runPythonProcess } from './python-runtime'
import { createCadgenAssets } from './cadgen-assets'

export const cadgenVersion = '0.7.21'
const uvArgs = ['--no-config', '--managed-python', '--python', '3.13', '--from', `cadgen==${cadgenVersion}`]
export const cadgenUvArgs = ['--offline', ...uvArgs]
const checkPackage = ['python', '-I', '-c', `from importlib.metadata import version; assert version('cadgen') == '${cadgenVersion}'`]
const log = logger.child('cadgen-environment')

export function cadgenEnvironment(executable?: string): Record<string, string> {
  const env: Record<string, string> = { CADGEN_TELEMETRY: '0', CADGEN_UPDATE_CHECK: '0', PYTHONDONTWRITEBYTECODE: '1' }
  for (const name of ['PATH', 'SystemRoot', 'WINDIR', 'USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA',
    'XDG_CACHE_HOME', 'XDG_DATA_HOME']) {
    const value = process.env[name]
    if (value) env[name] = value
  }
  for (const name of ['UV_CACHE_DIR', 'UV_PYTHON_INSTALL_DIR']) {
    const value = process.env[name]
    if (value) env[name] = resolve(value)
  }
  if (executable) {
    const root = dirname(executable)
    env.UV_PYTHON_INSTALL_DIR = join(root, 'python')
    env.UV_FIND_LINKS = pathToFileURL(join(root, 'wheels')).href
    env.UV_NO_INDEX = '1'
    env.UV_PYTHON_DOWNLOADS = 'never'
    env.UV_OFFLINE = '1'
  }
  return env
}

export async function findUvx(userDataDir?: string): Promise<string | undefined> {
  if (userDataDir) {
    const asset = createCadgenAssets(userDataDir)
    if (asset) {
      try {
        await access(asset.binary, constants.X_OK)
        return asset.binary
      } catch { /* The explicit connection prepares the server component. */ }
    }
    return undefined
  }
  const program = process.platform === 'win32' ? 'uvx.exe' : 'uvx'
  const roots = [join(homedir(), '.local', 'bin'), join(homedir(), '.cargo', 'bin'), ...(process.env.PATH ?? '').split(delimiter)]
  for (const root of new Set(roots.filter(isAbsolute))) {
    try {
      const executable = await realpath(join(root, program))
      if (!(await stat(executable)).isFile()) continue
      await access(executable, constants.X_OK)
      return executable
    } catch { /* Try another installation directory. */ }
  }
}

export async function prepareCadgenEnvironment(uvx: string, signal: AbortSignal, run = runPythonProcess): Promise<void> {
  let cwd: string | undefined
  let phase = 'check'
  try {
    signal.throwIfAborted()
    cwd = await mkdtemp(join(await realpath(tmpdir()), 'csep-cad-setup-'))
    const options = { cwd, env: cadgenEnvironment(uvx), signal }
    const cached = await run(uvx, [...cadgenUvArgs, ...checkPackage], { ...options, timeoutMs: 120_000 })
    signal.throwIfAborted()
    if (cached.status === 'timed-out') throw new ConnectorInputError('检查本地 CAD 环境超时，请重试连接。')
    if (cached.exitCode === 0) return

    phase = 'prepare'
    throw new ConnectorInputError('CAD 组件中的 Python 或建模依赖未准备完成，请重新连接以下载并校验组件。')
  } catch (error) {
    signal.throwIfAborted()
    log.warn('CAD environment check failed', { phase })
    if (error instanceof ConnectorInputError) throw error
    throw new ConnectorInputError('无法运行 uvx 或访问 CAD 临时目录，请检查 uv 安装及本地磁盘权限后重试。')
  } finally {
    if (cwd && await realpath(cwd).catch(() => undefined) === cwd) await rm(cwd, { recursive: true, force: true }).catch(() => undefined)
  }
}
