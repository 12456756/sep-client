/* global window */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { after, before, test } from 'node:test'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'

let server, browser, base, entry
before(async () => {
  const executablePath = [process.env.SEP_PREVIEW_BROWSER, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium'].find(path => path && existsSync(path))
  assert.ok(executablePath, 'Set SEP_PREVIEW_BROWSER to an installed Chromium executable')
  server = await createServer({ configFile: resolve('vite.preview.config.ts'), server: { port: 0, strictPort: false } })
  await server.listen()
  base = server.resolvedUrls.local[0]
  const original = await (await fetch(new URL('main.tsx', base))).text()
  entry = original.slice(0, original.indexOf('import App from'))
  browser = await chromium.launch({ executablePath, headless: true })
})
after(async () => { await browser?.close(); await server?.close() })

async function openPage(t, { models = ['gpt-5.6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra'], modelId = 'gpt-5.6-luna', conversation = true, dark = false, width = 1100, catalog = [] } = {}) {
  const page = await browser.newPage({ viewport: { width, height: 850 } })
  t.after(() => page.close())
  await page.route(/\/main\.tsx(?:\?.*)?$/, route => route.fulfill({ contentType: 'text/javascript', body: `${entry}
    import '/index.css';
    import '/styles/enterprise.css';
    import '/styles/arrange.css';
    import { RunSettingsBar } from '/components/enterprise/arrange/RunSettingsDrawer.tsx';
    import { ModelCatalogProvider } from '/components/enterprise/ModelCatalogContext.tsx';
    function Fixture() {
      const [settings, setSettings] = React.useState({ modelId: ${JSON.stringify(modelId)} });
      return React.createElement(ModelCatalogProvider, { models: ${JSON.stringify(catalog)} }, React.createElement('main', { className: ${JSON.stringify(dark ? 'ent-shell dark' : '')}, style: { position: 'absolute', left: 32, right: 32, bottom: 32, height: 80, display: 'flex', alignItems: 'flex-end', transform: 'translateZ(0)', overflow: 'hidden' } },
        React.createElement(RunSettingsBar, { settings, models: ${JSON.stringify(models)}, conversation: ${conversation}, onChange: patch => setSettings(current => ({ ...current, ...patch })) }),
        React.createElement('output', { id: 'selected-model' }, settings.modelId)));
    }
    ReactDOM.createRoot(document.getElementById('root')).render(React.createElement(Fixture));` }))
  await page.goto(base)
  return page
}

test('model catalog shows SEP display names and billing labels without widening authorization', async t => {
  const page = await openPage(t, {
    models: ['model-authorized'], modelId: 'model-authorized', catalog: [
      { modelId: 'model-authorized', displayName: '可用模型', billingMultiplier: '1', discountLabel: '按中转倍率计费', isFree: false },
      { modelId: 'model-not-authorized', displayName: '未授权模型', billingMultiplier: '0', discountLabel: '活动免费', isFree: true },
    ],
  })
  const trigger = page.getByRole('combobox', { name: '模型', exact: true })
  assert.equal(await trigger.textContent(), '可用模型1×')
  await trigger.click()
  assert.equal(await page.getByRole('option').count(), 1)
  assert.equal(await page.getByRole('option', { name: '可用模型', exact: true }).textContent(), '可用模型1×')
  assert.equal(await page.getByText('未授权模型', { exact: true }).count(), 0)
})

test('the model selector hides the compute platform billing notice in the trigger, tooltip, and list', async t => {
  const page = await openPage(t, {
    models: ['model-authorized'], modelId: 'model-authorized', catalog: [
      { modelId: 'model-authorized', displayName: '可用模型', billingMultiplier: null, discountLabel: '费用由算力平台确认', isFree: false },
    ],
  })
  const trigger = page.getByRole('combobox', { name: '模型', exact: true })
  assert.equal(await trigger.textContent(), '可用模型')
  assert.equal(await page.locator('.ent-model-picker').getAttribute('title'), '可用模型')
  await trigger.click()
  const option = page.getByRole('option', { name: '可用模型', exact: true })
  assert.equal(await option.textContent(), '可用模型')
  await option.click()
  assert.equal(await page.locator('#selected-model').textContent(), 'model-authorized')
})

test('skill adjustments and scheduled creation submit the saved default until explicitly overridden', async t => {
  const page = await browser.newPage({ viewport: { width: 1200, height: 1000 } })
  t.after(() => page.close())
  await page.route(/\/main\.tsx(?:\?.*)?$/, route => route.fulfill({ contentType: 'text/javascript', body: `${entry}
    import '/index.css';
    import '/styles/enterprise.css';
    import '/styles/arrange.css';
    import '/styles/scheduled-tasks.css';
    import '/styles/skills.css';
    import '/styles/skill-detail.css';
    import { DefaultModelSettings } from '/components/enterprise/DefaultModelSettings.tsx';
    import { ModelCatalogProvider } from '/components/enterprise/ModelCatalogContext.tsx';
    import { ModelPreferenceProvider } from '/components/workspace/model-preference-scope.tsx';
    import { ScheduledTaskHome } from '/components/enterprise/scheduled/ScheduledTaskHome.tsx';
    import { SkillRewriteComposer } from '/components/enterprise/skills/SkillRewriteComposer.tsx';
    import { SkillRewriteSession } from '/features/enterprise/skill-rewrite-session.ts';
    const models = ['first', 'preferred', 'next-default', 'manual'];
    const catalog = models.map(modelId => ({ modelId, displayName: modelId, billingMultiplier: '1', discountLabel: '', isFree: false }));
    const employees = [{ id: 'employee', assignedToMe: true, availability: 'ready', allowedModels: models }];
    const workspace = { myEmployees: employees, route: { name: 'scheduled' }, chooseFolder: async () => 'D:/reports' };
    const session = new SkillRewriteSession();
    const noop = () => {};
    window.electronAPI = { getDefaultWorkspaceDirectory: async () => ({ success: false }) };
    window.testModels = { scheduled: [], skill: [] };
    const scheduled = { submitCreation: async input => { window.testModels.scheduled.push(input.modelId); } };
    const skill = { content: '# Skill', revision: 1, disabled: false, session, manualEdits: [], onCancel: noop, onApply: noop, onUndo: noop,
      onRewrite: async input => { window.testModels.skill.push(input.modelId); return { requestId: input.requestId, content: '# Updated', summary: 'Updated', changes: [] }; } };
    const h = React.createElement;
    ReactDOM.createRoot(document.getElementById('root')).render(h(ModelPreferenceProvider, { scope: { enterpriseId: 'test', memberId: 'member' } },
      h(ModelCatalogProvider, { models: catalog }, h('main', { className: 'ent-shell', style: { display: 'block', overflow: 'auto' } },
        h(DefaultModelSettings, { models }),
        h('section', { id: 'schedule', className: 'ent-sch-main-pane' }, h(ScheduledTaskHome, { workspace, model: scheduled, onCreate: noop })),
        h('section', { id: 'skill', className: 'skill-detail' }, h(SkillRewriteComposer, skill))))));` }))
  await page.goto(base)
  const settings = page.getByLabel('默认模型', { exact: true })
  const schedule = page.locator('#schedule'), skill = page.locator('#skill')
  const scheduleModel = schedule.getByRole('combobox', { name: '模型', exact: true })
  const skillModel = skill.getByRole('combobox', { name: '模型', exact: true })
  await settings.selectOption('preferred')
  assert.match(await scheduleModel.textContent(), /preferred/)
  assert.match(await skillModel.textContent(), /preferred/)
  for (const width of [1200, 420]) {
    await page.setViewportSize({ width, height: 1000 })
    for (const [section, toolbar, model, inputName, sendName] of [
      [schedule, '.ent-sch-composer-tools-inline', scheduleModel, '定时任务工作内容', '创建并启用定时任务'],
      [skill, '.skill-rewrite-tools', skillModel, '技能调整要求', '发送调整要求'],
    ]) {
      const trigger = section.locator(toolbar).getByRole('button', { name: '引用文件', exact: true })
      const send = section.locator(toolbar).getByRole('button', { name: sendName, exact: true })
      const [atBox, modelBox, sendBox] = await Promise.all([trigger, model, send].map(control => control.boundingBox()))
      const centerY = box => box.y + box.height / 2
      assert.ok(Math.abs(centerY(atBox) - centerY(modelBox)) <= 1)
      assert.ok(Math.abs(centerY(atBox) - centerY(sendBox)) <= 1)
      assert.ok(atBox.x >= 0 && atBox.x + atBox.width <= modelBox.x && modelBox.x + modelBox.width <= sendBox.x && sendBox.x + sendBox.width <= width)
      const input = section.getByLabel(inputName)
      await trigger.click()
      const picker = page.getByRole('listbox', { name: '可引用文件' })
      await picker.waitFor()
      assert.equal(await input.inputValue(), '@')
      await input.press('Escape')
      await picker.waitFor({ state: 'hidden' })
      await input.fill('')
    }
  }
  await page.setViewportSize({ width: 1200, height: 1000 })
  await schedule.getByRole('button', { name: '选择目录' }).click()
  await schedule.getByLabel('定时任务工作内容').fill('Create a report')
  await schedule.getByRole('button', { name: '创建并启用定时任务' }).click()
  await skill.getByLabel('技能调整要求').fill('Update the skill')
  await skill.getByRole('button', { name: '发送调整要求' }).click()
  assert.deepEqual(await page.evaluate(() => window.testModels), { scheduled: ['preferred'], skill: ['preferred'] })

  await settings.selectOption('next-default')
  assert.match(await scheduleModel.textContent(), /next-default/)
  assert.match(await skillModel.textContent(), /next-default/)
  for (const model of [scheduleModel, skillModel]) {
    await model.click()
    await page.getByRole('dialog', { name: '选择模型' }).getByRole('option', { name: 'manual', exact: true }).click()
  }
  await settings.selectOption('first')
  assert.match(await scheduleModel.textContent(), /manual/)
  assert.match(await skillModel.textContent(), /manual/)
  await schedule.getByRole('button', { name: '创建并启用定时任务' }).click()
  await skill.getByLabel('技能调整要求').fill('Adjust the output')
  await skill.getByRole('button', { name: '发送调整要求' }).click()
  assert.deepEqual(await page.evaluate(() => window.testModels), { scheduled: ['preferred', 'manual'], skill: ['preferred', 'manual'] })
})

test('model selection opens a searchable popover above the trigger with the knowledge picker style', async t => {
  const page = await openPage(t)
  const trigger = page.getByRole('combobox', { name: '模型', exact: true })
  assert.equal(await trigger.evaluate(element => element.tagName), 'BUTTON')
  await trigger.click()
  const dialog = page.getByRole('dialog', { name: '选择模型' })
  await dialog.waitFor()
  assert.deepEqual(await page.getByRole('textbox', { name: '搜索模型', exact: true }).evaluate(element => {
    const style = window.getComputedStyle(element)
    return [style.outlineStyle, style.boxShadow]
  }), ['none', 'none'])
  const button = await trigger.boundingBox(), popup = await dialog.boundingBox()
  assert.ok(Math.abs(popup.y + popup.height - (button.y - 8)) <= 2)
  assert.ok(Math.abs(popup.x - button.x) <= 2)
  assert.deepEqual(await dialog.evaluate(element => {
    const style = window.getComputedStyle(element)
    return [style.position, style.borderRadius, style.backgroundColor]
  }), ['fixed', '10px', 'rgb(255, 255, 255)'])
  assert.equal(await page.getByRole('option', { name: 'gpt-5.6-luna', exact: true }).getAttribute('aria-selected'), 'true')
  await page.getByRole('textbox', { name: '搜索模型', exact: true }).fill('SOL')
  assert.equal(await page.getByRole('option').count(), 1)
  await page.getByRole('option', { name: 'gpt-5.6-sol', exact: true }).click()
  assert.equal(await page.locator('#selected-model').textContent(), 'gpt-5.6-sol')
  assert.equal(await dialog.count(), 0)
  assert.equal(await trigger.textContent(), 'gpt-5.6-sol')
  await trigger.click()
  assert.equal(await page.getByRole('textbox', { name: '搜索模型', exact: true }).inputValue(), '')
  mkdirSync('output/playwright', { recursive: true })
  await page.screenshot({ path: 'output/playwright/model-selector.png' })
})

test('model search has an empty state and supports keyboard selection and dismissal', async t => {
  const page = await openPage(t)
  const trigger = page.getByRole('combobox', { name: '模型', exact: true })
  await trigger.focus()
  await page.keyboard.press('Enter')
  const search = page.getByRole('textbox', { name: '搜索模型', exact: true })
  await search.fill('missing-model')
  assert.equal(await page.getByText('没有匹配的模型', { exact: true }).count(), 1)
  await search.fill('')
  await search.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  assert.equal(await page.locator('#selected-model').textContent(), 'gpt-5.6-sol')
  await trigger.click()
  await page.keyboard.press('Escape')
  assert.equal(await trigger.getAttribute('aria-expanded'), 'false')
  assert.equal(await trigger.evaluate(element => element === window.document.activeElement), true)
  await trigger.click()
  await page.mouse.click(800, 80)
  assert.equal(await trigger.getAttribute('aria-expanded'), 'false')
})

test('a long model list fits a narrow window and keeps the dark theme', async t => {
  const page = await openPage(t, { models: Array.from({ length: 40 }, (_, index) => `model-${index}`), modelId: 'model-0', dark: true, width: 390 })
  await page.getByRole('combobox', { name: '模型', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '选择模型' })
  const popup = await dialog.boundingBox()
  assert.ok(popup.x >= 16 && popup.x + popup.width <= 374 && popup.y >= 16)
  assert.equal(await dialog.evaluate(element => window.getComputedStyle(element).backgroundColor), 'rgb(26, 29, 38)')
  await page.getByRole('option', { name: 'model-39', exact: true }).click()
  assert.equal(await page.locator('#selected-model').textContent(), 'model-39')
})

test('empty and unavailable model catalogs preserve the existing selection rules', async t => {
  const empty = await openPage(t, { models: [], modelId: '' })
  assert.equal(await empty.getByRole('combobox', { name: '模型', exact: true }).isDisabled(), true)
  const conversation = await openPage(t, { models: ['available'], modelId: 'revoked' })
  await conversation.getByRole('combobox', { name: '模型', exact: true }).click()
  assert.equal(await conversation.getByRole('option', { name: 'available', exact: true }).getAttribute('aria-selected'), 'true')
  assert.equal(await conversation.locator('#selected-model').textContent(), 'revoked')
  const arrangement = await openPage(t, { models: ['available'], modelId: '', conversation: false })
  const trigger = arrangement.getByRole('combobox', { name: '模型', exact: true })
  assert.equal(await trigger.textContent(), '模型')
  await trigger.click()
  await arrangement.getByRole('option', { name: 'available', exact: true }).click()
  await trigger.click()
  await arrangement.getByRole('option', { name: '暂不选择', exact: true }).click()
  assert.equal(await arrangement.locator('#selected-model').textContent(), '')
})
