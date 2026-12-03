import { execFile } from 'node:child_process'
import { appendFile, lstat, mkdir, open, realpath, unlink } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { openMotionTargets, sha256, verifyOpenMotionReleaseBundle } from './openmotion-assets.mjs'

const exec = promisify(execFile)
const hex = /^[0-9a-f]{64}$/
const releaseTag = /^openmotion-assets-[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/

function names(target) {
  if (!openMotionTargets.includes(target)) throw new Error(`Unsupported OpenMotion release target: ${target}`)
  const suffix = target.toUpperCase().replaceAll('-', '_')
  return { archive: `openmotion-release-${target}.tar.gz`, pin: `OPENMOTION_${suffix}_ARCHIVE_SHA256`, manifest: `SEP_OPENMOTION_${suffix}_SHA256` }
}

export function readOpenMotionPins(env, targets = openMotionTargets) {
  const tag = env.OPENMOTION_RELEASE_TAG
  if (!tag || !releaseTag.test(tag)) throw new Error('Configure SEP_OPENMOTION_RELEASE_TAG to point to an openmotion-assets-* release')
  const digests = Object.fromEntries(targets.map(target => {
    const { pin } = names(target)
    const digest = env[pin]
    if (!digest || !hex.test(digest)) throw new Error(`Configure SEP_${pin} with the approved archive SHA-256`)
    return [target, digest]
  }))
  return { tag, digests }
}

export async function createOpenMotionArchive(target, source, output) {
  const { archive } = names(target)
  if (!isAbsolute(source) || !isAbsolute(output)) throw new Error('Use absolute source and output directories')
  const root = await realpath(source)
  const outputRoot = await realpath(output)
  const fromSource = relative(root, outputRoot)
  if (!fromSource || (!isAbsolute(fromSource) && fromSource !== '..' && !fromSource.startsWith(`..${sep}`))) {
    throw new Error('The OpenMotion archive output must be outside the source bundle')
  }
  await verifyOpenMotionReleaseBundle(root, target)
  const file = join(outputRoot, archive)
  await (await open(file, 'wx')).close()
  try {
    await exec('tar', ['-czf', file, '-C', root, '.'], { env: { ...process.env, COPYFILE_DISABLE: '1' } })
    return { file, sha256: await sha256(file) }
  } catch (error) {
    await unlink(file)
    throw error
  }
}

export async function stageOpenMotionRelease(target, directory, env = process.env, download = exec) {
  const { archive, manifest } = names(target)
  const { tag, digests } = readOpenMotionPins(env, [target])
  const repo = env.GITHUB_REPOSITORY
  if (!isAbsolute(directory) || !repo || !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repo) || !env.GH_TOKEN) {
    throw new Error('Use an absolute OpenMotion staging path and provide the GitHub repository and token')
  }
  await mkdir(directory, { recursive: true })
  const root = await realpath(directory)
  const staging = join(root, `${target}-download`)
  await mkdir(staging)
  const file = join(staging, archive)
  try {
    await download('gh', ['release', 'download', tag, '--repo', repo, '--pattern', archive, '--dir', staging], { env })
  } catch (error) {
    throw new Error(`Could not download ${archive} from ${repo} release ${tag}: ${error.stderr?.trim() || error.message}`, { cause: error })
  }
  if (!(await lstat(file)).isFile() || await sha256(file) !== digests[target]) throw new Error(`OpenMotion archive SHA-256 mismatch: ${target}`)

  // The approved archive is authenticated before tar reads its contents.
  const destination = join(root, target)
  await mkdir(destination)
  await exec('tar', ['-xzf', file, '-C', destination])
  return { [manifest]: await verifyOpenMotionReleaseBundle(destination, target) }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [command, ...args] = process.argv.slice(2)
  if (command === '--check-pins' && args.length === 0) readOpenMotionPins(process.env)
  else if (command === '--create' && args.length === 3) console.log(JSON.stringify(await createOpenMotionArchive(...args)))
  else if (command === '--download' && args.length === 2 && process.env.GITHUB_ENV) {
    const pins = await stageOpenMotionRelease(...args)
    await appendFile(process.env.GITHUB_ENV, Object.entries(pins).map(([key, value]) => `${key}=${value}\n`).join(''))
  } else {
    throw new Error('Usage: node scripts/openmotion-release.mjs --check-pins | --create <target> <absolute-source> <absolute-output> | --download <target> <absolute-staging-root> (GitHub Actions)')
  }
}
