import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { logger } from '../common/logger'
import { ConnectorInputError } from '../domain/connectors'
import { PYTHON_CODE_LIMIT, readPythonFile, runPythonProcess } from './python-runtime'

export const cadgenVersion = '0.7.21'
export const cadgenUvArgs = ['--offline', '--no-config', '--managed-python', '--python', '3.13', '--from', 'cadgen==' + cadgenVersion]
const outputLimit = 24 * 1024 * 1024
const outputFiles = {
  step: { name: 'model.step', header: 'ISO-10303-21;' },
  pdf: { name: 'drawing.pdf', header: '%PDF-' },
} as const

export const cadgenJobSchema = z.object({
  name: z.string().trim().min(1).max(56).regex(/^[\p{L}\p{N}][\p{L}\p{N}_ -]*$/u)
    .refine(name => !/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(name)),
  code: z.string().min(1).max(PYTHON_CODE_LIMIT)
    .refine(code => !code.includes('\0') && Buffer.byteLength(code) <= PYTHON_CODE_LIMIT),
  formats: z.array(z.enum(['step', 'pdf'])).min(1).max(2),
}).strict()
export type CadgenJob = z.infer<typeof cadgenJobSchema>
export type CadgenArtifact = { format: keyof typeof outputFiles; bytes: Buffer }

// Some Windows system fonts use a .ttf extension for a bitmap font that FontTools cannot open.
const windowsBootstrap = String.raw`
import glob
import runpy
import sys

original_glob = glob.glob

def readable_fonts(pattern, *args, **kwargs):
    matches = original_glob(pattern, *args, **kwargs)
    if not str(pattern).lower().endswith(("ttf", "otf", "ttc")):
        return matches
    result = []
    for candidate in matches:
        try:
            with open(candidate, "rb") as font:
                if font.read(4) in (b"\x00\x01\x00\x00", b"OTTO", b"true", b"ttcf", b"typ1"):
                    result.append(candidate)
        except OSError:
            pass
    return result

glob.glob = readable_fonts
try:
    import build123d
finally:
    glob.glob = original_glob
sys.argv = ["source.py"]
runpy.run_path("source.py", run_name="__main__")
`

export async function runCadgenPython(job: CadgenJob, signal: AbortSignal, uvx: string): Promise<CadgenArtifact[]> {
  signal.throwIfAborted()
  const cwd = await mkdtemp(join(await realpath(tmpdir()), 'csep-cadgen-'))
  try {
    await writeFile(join(cwd, 'source.py'), job.code, { flag: 'wx', signal })
    const env: NodeJS.ProcessEnv = { TEMP: cwd, TMP: cwd, TMPDIR: cwd, CADGEN_TELEMETRY: '0', CADGEN_UPDATE_CHECK: '0' }
    for (const name of ['PATH', 'SystemRoot', 'WINDIR', 'USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'XDG_CACHE_HOME', 'XDG_DATA_HOME']) {
      if (process.env[name]) env[name] = process.env[name]
    }
    const script = process.platform === 'win32' ? ['-c', windowsBootstrap] : ['source.py']
    const result = await runPythonProcess(uvx, [...cadgenUvArgs, 'python', '-I', '-B', '-X', 'utf8', ...script],
      { cwd, env, signal, timeoutMs: 120_000 }).catch(() => {
      signal.throwIfAborted()
      throw new ConnectorInputError('无法启动 uvx CAD 环境。请重新连接 CAD 建模工具箱。')
    })
    signal.throwIfAborted()
    if (result.status === 'timed-out') throw new ConnectorInputError('CAD 脚本运行超过两分钟。')
    if (result.exitCode !== 0) {
      const detail = (result.stderr.trim() || result.stdout.trim()).slice(-1800)
      throw new ConnectorInputError(detail ? `CAD 脚本执行失败。\n${detail}` : 'CAD 脚本执行失败。')
    }
    if (await realpath(cwd) !== cwd) throw new ConnectorInputError('CAD 临时目录已改变。')
    const artifacts: CadgenArtifact[] = []
    for (const format of job.formats) {
      signal.throwIfAborted()
      const { name, header } = outputFiles[format]
      const invalid = () => new ConnectorInputError(`CAD 脚本未生成有效的 ${name}。请检查输出路径、文件格式及 24 MB 的大小限制。`)
      const bytes = await readPythonFile(join(cwd, name), outputLimit).catch(() => { throw invalid() })
      if (!bytes.subarray(0, 32).toString('utf8').trimStart().startsWith(header)) throw invalid()
      artifacts.push({ format, bytes })
    }
    signal.throwIfAborted()
    return artifacts
  } finally {
    if (await realpath(cwd).catch(() => undefined) === cwd) {
      await rm(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
        .catch(() => logger.child('cadgen-python').warn('Could not remove the temporary CAD job directory'))
    }
  }
}
