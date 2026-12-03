import { it } from 'node:test'
import * as assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { BrowserModeSession } from './pi-browser-runtime'
import { createBrowserWindowController, type BrowserWindowController } from './pi-browser-window'

const execute = promisify(execFile)

interface WindowState { handle: string; title: string; visible: boolean; onScreen: boolean; minimized: boolean }

async function browserWindows(pid: number): Promise<WindowState[]> {
  assert.ok(Number.isSafeInteger(pid) && pid > 0)
  const source = String.raw`
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Text;
using System.Runtime.InteropServices;
public static class SepWindowProbe {
  delegate bool Callback(IntPtr window, IntPtr data);
  [DllImport("user32.dll")] static extern bool EnumWindows(Callback callback, IntPtr data);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr window);
  [DllImport("user32.dll")] static extern int GetClassName(IntPtr window, StringBuilder name, int length);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int length);
  [DllImport("user32.dll")] static extern IntPtr MonitorFromWindow(IntPtr window, uint flags);
  public class WindowState {
    public string handle { get; set; }
    public string title { get; set; }
    public bool visible { get; set; }
    public bool onScreen { get; set; }
    public bool minimized { get; set; }
  }
  public static WindowState[] Read(int pid) {
    var windows = new List<WindowState>();
    EnumWindows((window, data) => {
      uint owner; GetWindowThreadProcessId(window, out owner);
      var name = new StringBuilder(256); GetClassName(window, name, 256);
      if (owner == pid && name.ToString() == "Chrome_WidgetWin_1") {
        var title = new StringBuilder(256); GetWindowText(window, title, 256);
        windows.Add(new WindowState { handle = window.ToString(), title = title.ToString(),
          visible = IsWindowVisible(window), onScreen = MonitorFromWindow(window, 0) != IntPtr.Zero,
          minimized = IsIconic(window) });
      }
      return true;
    }, IntPtr.Zero);
    return windows.ToArray();
  }
}
'@
ConvertTo-Json -InputObject ([SepWindowProbe]::Read(PID_VALUE)) -Compress
`.replaceAll('PID_VALUE', String(pid))
  const result = await execute('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(source, 'utf16le').toString('base64')], { windowsHide: true, timeout: 10_000 })
  return JSON.parse(result.stdout.trim()) as WindowState[]
}

for (const profile of ['isolated', 'persistent'] as const) {
  it(`starts the first ${profile} Windows browser window off screen before the native hide runs`, { skip: process.platform !== 'win32', timeout: 40_000 }, async () => {
    const scope = profile === 'persistent' ? await mkdtemp(join(tmpdir(), 'sep-window-startup-')) : undefined
    let pid = 0
    let allowHide = false
    const session = new BrowserModeSession(processId => {
      pid = processId
      const controller = createBrowserWindowController(processId)
      return { setVisible: visible => visible || allowHide ? controller.setVisible(visible) : Promise.resolve(false),
        dispose: () => controller.dispose() }
    }, scope)
    try {
      const context = await session.getContext()
      const page = context.pages()[0] ?? await context.newPage()
      const startup = await browserWindows(pid)
      assert.ok(startup.length > 0, 'test must inspect a real window before hiding is enabled')
      assert.ok(startup.every(window => !window.onScreen))
      const title = 'CSEP startup handoff fixture'
      await page.setContent(`<title>${title}</title><input>`)
      await page.locator('input').fill('unsaved')
      const original = (await browserWindows(pid)).find(window => window.title.includes(title))
      assert.ok(original && startup.some(window => window.handle === original.handle), 'identify the original window containing the fixture tab')

      allowHide = true
      await session.setMode('background')
      assert.ok((await browserWindows(pid)).every(window => !window.visible))
      await session.setMode('visible')
      const restored = (await browserWindows(pid)).find(window => window.handle === original.handle)
      assert.ok(restored?.visible && restored.onScreen && !restored.minimized, 'handoff must restore the original window to a monitor')
      assert.equal(await session.getContext(), context)
      assert.equal(context.pages()[0], page)
      assert.equal(await page.locator('input').inputValue(), 'unsaved')
    } finally {
      await session.dispose()
      if (scope) await rm(scope, { recursive: true, force: true })
    }
  })
}

it('keeps a parked background window off screen when its controller exits', { skip: process.platform !== 'win32', timeout: 40_000 }, async () => {
  let pid = 0
  let controller: BrowserWindowController | undefined
  const session = new BrowserModeSession(processId => {
    pid = processId
    controller = createBrowserWindowController(processId)
    return controller
  })
  try {
    const context = await session.getContext()
    const page = context.pages()[0] ?? await context.newPage()
    await page.setContent('<title>CSEP controller exit fixture</title>')
    await session.setMode('background')
    const before = (await browserWindows(pid)).find(window => window.title.includes('CSEP controller exit fixture'))
    assert.ok(before && !before.visible && !before.onScreen)
    assert.equal(session.backgroundHidden, true)

    assert.ok(controller)
    await controller.dispose() // Close the helper's stdin while Chromium is still alive.
    const after = (await browserWindows(pid)).find(window => window.handle === before.handle)
    assert.ok(after && !after.visible && !after.onScreen, 'helper exit must not reveal the parked window')
    assert.equal(session.backgroundHidden, false, 'a dead helper cannot confirm that later windows stay hidden')
    assert.equal(await session.getContext(), context)
    assert.equal(page.isClosed(), false)
    await assert.rejects(session.setMode('visible'), /Browser window could not be shown/)
    await assert.rejects(session.setMode('visible'), /Browser window could not be shown/)
  } finally { await session.dispose() }
})

it('hides and restores only the dedicated Windows browser, including new windows, without losing the page', { skip: process.platform !== 'win32', timeout: 40_000 }, async () => {
  let pid = 0
  const session = new BrowserModeSession(processId => {
    pid = processId
    return createBrowserWindowController(processId)
  })
  try {
    const context = await session.getContext()
    const page = await context.newPage()
    await page.setContent('<title>Native window fixture</title><input value="original">')
    await new Promise(resolve => setTimeout(resolve, 200))
    const hidden = await browserWindows(pid)
    assert.ok(hidden.length > 0, 'test must inspect real Chromium windows')
    assert.ok(hidden.every(window => !window.visible))
    assert.equal(session.backgroundHidden, true)
    await session.setMode('visible')
    assert.ok((await browserWindows(pid)).some(window => window.visible))
    await session.setMode('background')
    await context.newPage()
    assert.ok((await browserWindows(pid)).every(window => !window.visible))
    assert.equal(await page.title(), 'Native window fixture')
    assert.equal(await session.getContext(), context)
  } finally { await session.dispose() }
})

it('rejects invalid process targets without spawning a helper', () => {
  for (const pid of [0, -1, 1.5, NaN]) assert.throws(() => createBrowserWindowController(pid), /Invalid/)
})

it('keeps unsupported platforms visible instead of pretending hiding succeeded', async () => {
  const controller = createBrowserWindowController(123, 'linux')
  assert.equal(await controller.setVisible(false), false)
  assert.equal(await controller.setVisible(true), true)
  await controller.dispose()
})
