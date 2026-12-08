import '../common/undici-polyfill'
import { app } from 'electron'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { logger } from '../common/logger'

declare const __SEP_NATIVE_CHAT_SCRIPT_IMAGES__: unknown

// Only the dedicated internal package enters here; the normal main and IPC never load.
const log = logger.child('scheduled-native-smoke')
if (!app.isPackaged || process.platform !== 'win32' || process.arch !== 'x64' || !__SEP_NATIVE_CHAT_SCRIPT_IMAGES__) {
  throw new Error('The scheduled smoke test requires a pinned internal Windows package.')
}
const temp = app.getPath('temp')
if (!isAbsolute(temp)) throw new Error('Expected an absolute temporary directory.')
const root = mkdtempSync(join(realpathSync(temp), 'csep-scheduled-electron-'))
const profile = join(root, 'electron-profile')
const session = join(profile, 'chromium')
mkdirSync(profile)
mkdirSync(session)
app.setPath('userData', profile)
app.setPath('sessionData', session)

async function run(): Promise<void> {
  const receipt = join(root, 'receipt.json')
  try {
    await app.whenReady()
    const { runScheduledNativeFixture } = await import('../runtime/scheduled-native-fixture')
    const result = await runScheduledNativeFixture(root, { packaged: app.isPackaged,
      resourcesPath: process.resourcesPath, imagePins: __SEP_NATIVE_CHAT_SCRIPT_IMAGES__ })
    writeFileSync(receipt, JSON.stringify({ step: 'done', electron: process.versions.electron, ...result }) + '\n', { flag: 'wx' })
    app.exit(0)
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown scheduled smoke failure.'
    log.error('Scheduled smoke failed', { error })
    try { writeFileSync(receipt, JSON.stringify({ step: 'failed', error: message }) + '\n', { flag: 'wx' }) }
    finally { app.exit(1) }
  }
}

void run()
