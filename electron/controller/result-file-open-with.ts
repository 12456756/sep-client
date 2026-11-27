import { execFile } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { extname, isAbsolute, win32 } from 'node:path'
import { promisify } from 'node:util'
import { dialog, type BrowserWindow } from 'electron'
import { AppError } from '../errors/app-error'

const exec = promisify(execFile)

const openWithScript = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class ResultOpenWith {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct OpenAsInfo {
        [MarshalAs(UnmanagedType.LPWStr)] public string File;
        public IntPtr Class;
        public uint Flags;
    }
    [DllImport("shell32.dll", ExactSpelling = true)]
    public static extern int SHOpenWithDialog(IntPtr owner, ref OpenAsInfo info);
    public static int Open(long owner, string path) {
        const uint OAIF_EXEC = 0x4, OAIF_HIDE_REGISTRATION = 0x20;
        var info = new OpenAsInfo { File = path, Flags = OAIF_EXEC | OAIF_HIDE_REGISTRATION };
        return SHOpenWithDialog(new IntPtr(owner), ref info);
    }
}
'@
$status = [ResultOpenWith]::Open([long]$env:SEP_OPEN_WITH_OWNER, $env:SEP_OPEN_WITH_FILE)
if ($status -eq 0) { [Console]::Write('opened') }
elseif ($status -eq 1 -or $status -eq -2147023673 -or $status -eq -2147467260) { [Console]::Write('cancelled') }
else { exit 1 }
`

const cannotOpen = () => new AppError('INTERNAL_ERROR', { message: '无法用所选应用打开文件，请重试或改用系统默认应用。' })

export async function openResultWithApplication(window: BrowserWindow, path: string, signal: AbortSignal, recheck: () => Promise<void>): Promise<boolean> {
  signal.throwIfAborted()
  if (process.platform === 'win32') {
    const root = process.env.SystemRoot ?? 'C:/Windows'
    const system = win32.join(root, 'System32')
    const powershell = win32.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const handle = window.getNativeWindowHandle()
    const owner = handle.length === 8 ? handle.readBigUInt64LE() : BigInt(handle.readUInt32LE())
    // Windows selects and launches the app in the same native call.
    await recheck()
    signal.throwIfAborted()
    try {
      const { stdout } = await exec(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', Buffer.from(openWithScript, 'utf16le').toString('base64')], {
        cwd: system, windowsHide: true, signal,
        // Keep the authorized file path out of the command line and the PowerShell source.
        env: { SystemRoot: root, TEMP: process.env.TEMP, TMP: process.env.TMP, SEP_OPEN_WITH_OWNER: String(owner), SEP_OPEN_WITH_FILE: path },
      })
      if (stdout.trim() === 'cancelled') return false
      if (stdout.trim() === 'opened') return true
    } catch { signal.throwIfAborted() }
    throw cannotOpen()
  }
  if (process.platform === 'darwin') {
    const { canceled, filePaths } = await dialog.showOpenDialog(window, {
      title: '选择打开应用', buttonLabel: '用此应用打开', defaultPath: '/Applications',
      properties: ['openFile'], filters: [{ name: '应用程序', extensions: ['app'] }],
    })
    if (canceled) return false
    const app = filePaths[0]
    if (!app || !isAbsolute(app) || extname(app).toLowerCase() !== '.app' || !(await stat(app).catch(() => null))?.isDirectory()) {
      throw new AppError('INVALID_ARGUMENT', { message: '请选择一个 macOS 应用程序。' })
    }
    await recheck()
    signal.throwIfAborted()
    try { await exec('/usr/bin/open', ['-a', app, path], { signal }) }
    catch { signal.throwIfAborted(); throw cannotOpen() }
    return true
  }
  throw new AppError('INVALID_STATE', { message: '当前系统不支持选择其他应用。' })
}
