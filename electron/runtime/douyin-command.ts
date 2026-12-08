import { ConnectorInputError } from '../domain/connectors'
import { runConnectorProcess, type ConnectorProcessOptions } from './connector-process'

const times = '--min-time --max-time'
const commands: ReadonlyMap<string, string> = new Map([
  ['video list', `--count ${times} --output`], ['user favorites', `--count ${times} --output`],
  ['video text', '--video-id --output'], ['video parse', '--video-id --output'],
])
const int64 = 9223372036854775807n

function fail(message: string): never { throw new ConnectorInputError(message) }
export function douyinSchemaArgs(path: string): string[] {
  const parts = path.trim().split(/\s+/)
  if (!commands.has(parts.join(' '))) fail('仅支持 video list、user favorites、video text、video parse。')
  return [...parts, '--help']
}

export function validateDouyinArgs(args: string[]): string[] {
  if (!Array.isArray(args) || args.length < 2 || args.length > 10 || args.some(arg => typeof arg !== 'string' || arg.length > 32)) fail('抖音连接器调用参数无效。')
  const command = args.slice(0, 2).join(' ')
  const allowed = commands.get(command)?.split(' ')
  if (!allowed || !commands.has(`${args[0]} ${args[1]}`)) fail('仅支持抖音连接器提供的只读作品或收藏命令。')
  const fields = new Map<string, string>()
  for (let index = 2; index < args.length; index += 2) {
    const [flag, value] = [args[index], args[index + 1]]
    if (!allowed.includes(flag) || fields.has(flag) || !value) fail('抖音查询参数不受支持、重复或缺少值。')
    if (flag === '--output') { if (value !== 'json') fail('抖音连接器仅支持 JSON 输出。') }
    else if (flag === '--count') { if (!/^(?:[1-9]|[12]\d|30)$/.test(value)) fail('数量必须是 1 至 30。') }
    else if (!/^(?:0|[1-9]\d{0,18})$/.test(value) || BigInt(value) > int64 || flag === '--video-id' && value === '0') fail('作品 ID 或时间戳无效。')
    fields.set(flag, value)
  }
  if (allowed.includes('--video-id') && !fields.has('--video-id')) fail('请提供作品 ID。')
  const max = BigInt(fields.get('--max-time') ?? '0')
  if (max && max <= BigInt(fields.get('--min-time') ?? '0')) fail('查询结束时间须大于开始时间。')
  return args.slice()
}

export interface DouyinProcessOptions extends Omit<ConnectorProcessOptions, 'environment'> { authDirectory: string; configDirectory: string }
export type DouyinRunner = (options: DouyinProcessOptions) => ReturnType<typeof runConnectorProcess>
export const runDouyin: DouyinRunner = options => runConnectorProcess({ ...options, preferStdout: true, preserveLongIntegers: true,
  timeoutMs: options.timeoutMs ?? 90000, environment: {
    DOUYIN_OPEN_CLI_AUTH_DIR: options.authDirectory,
    DOUYIN_OPEN_CLI_CONFIG_DIR: options.configDirectory,
    DOUYIN_OPEN_CLI_TELEMETRY: '0',
    TEMP: options.directory, TMP: options.directory,
  },
})
