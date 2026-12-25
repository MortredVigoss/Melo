import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { journey } from '../../src/testSupport/e2e/journey.js';

const PICTURES = fileURLToPath(new URL('../../.tmp/e2e/settings-rows/', import.meta.url));

// What a reader would call broken in a group of settings: a control that is not
// at the right edge, an explanation away from its name, words that run out of the card.
const faults = () => {
  const found = [], box = el => el.getBoundingClientRect(), shown = el => box(el).height > 1;
  for (const card of [...document.querySelectorAll('.settings-card,.local-settings-card')].filter(shown)) {
    const right = box(card).right - parseFloat(getComputedStyle(card).paddingRight) - 1;
    if (card.scrollWidth > card.clientWidth + 1) found.push(`the card scrolls sideways: ${card.querySelector('h2')?.textContent}`);
    for (const row of [...card.querySelectorAll('.setting-row')].filter(shown)) {
      const name = row.querySelector('.setting-row-name'), control = row.querySelector(':scope > :is(input,select)'), label = row.textContent.trim().slice(0, 30);
      if (box(row).height < 51) found.push(`low row: ${label}`);
      if (control && Math.abs(box(control).right - right) > 2) found.push(`not at the right edge (${box(control).right} / ${right}): ${label}`);
      if (control && name) {
        const beside = box(name).right <= box(control).left + 1, above = box(name).bottom <= box(control).top + 1;
        if (!beside && !above) found.push(`name and control overlap: ${label}`);
      }
      let above = name;
      for (const note of row.querySelectorAll('small')) {
        const gap = box(note).top - box(above).bottom;
        if (gap < 0 || gap > 8 || Math.abs(box(note).left - box(name).left) > 1) found.push(`explanation away from its name: ${label}`);
        above = note;
      }
    }
  }
  return found;
};

test('settings are rows with the name on the left and the control on the right, in one centred column', { timeout: 120_000 }, journey({
  entry: 'src/server.js', locale: 'zh-CN', model: { reply: () => 'ok' }, env: { MELO_TOOL_TRACE_ALWAYS: '1' },
}, async ({ melo, openPage }) => {
  await mkdir(PICTURES, { recursive: true });
  const page = await openPage({ viewport: { width: 1440, height: 1000 } }), broken = {};
  const show = async settings => { await melo.post('/api/settings', settings); await page.reload(); await page.locator('.setting-row,.local-settings').first().waitFor(); };
  const pages = {
    tools: [{ activeView: 'customize', selectedCustomizeSection: 'advanced' }, '.page-customize'],
    model: [{ activeView: 'model' }, '.page-model'],
    settings: [{ activeView: 'settings' }, '.local-settings'],
  };
  // The language with the longest texts, and the one the pages are written in.
  for (const language of ['es', 'zh-CN']) {
    await melo.post('/api/settings/local', { preferences: { interfaceLanguage: language } });
    for (const [name, [settings, selector]] of Object.entries(pages)) {
      await show(settings);
      if (name === 'settings') await page.locator('[data-action=settings-tab][data-tab=general]').click();
      for (const editing of [false, true]) {
        const closed = page.locator(`${selector} :is(.settings-card,.local-settings-card) .settings-edit-button:visible`);
        while (editing && await closed.count()) await closed.first().click();
        for (const width of [720, 1080, 1728]) {
          await page.setViewportSize({ width, height: 1000 }); await page.waitForTimeout(250);
          const found = await page.evaluate(faults);
          if (found.length) broken[`${name} ${language} ${width} ${editing ? 'editing' : 'read-only'}`] = found;
          await page.screenshot({ path: `${PICTURES}${name}-${language}-${width}-${editing}.png` });
        }
        const column = await page.locator(selector).boundingBox(), space = await page.locator('.neural-dashboard').boundingBox();
        assert.ok(column.width <= 800.5, `${name} is ${column.width}px wide`);
        assert.ok(Math.abs((column.x - space.x) - (space.x + space.width - column.x - column.width)) < 24, `${name} is not centred`);
      }
    }
  }
  assert.deepEqual(broken, {});

  await page.setViewportSize({ width: 1080, height: 900 });
  await show(pages.tools[0]);
  const card = page.locator('[data-behavior-settings]'), row = card.locator('.setting-row', { has: page.locator('[name=offlineMemory]') });
  const toggle = card.getByRole('checkbox', { name: '记忆处理仅使用本机服务', exact: true });
  const look = locator => locator.evaluate(el => { const style = getComputedStyle(el); return { fill: style.backgroundColor, outline: style.outlineStyle, dot: getComputedStyle(el, '::after').transform }; });
  assert.equal(await toggle.count(), 1, 'the name is the name alone');
  assert.match(await toggle.evaluate(el => document.getElementById(el.getAttribute('aria-describedby')).textContent), /对话模型仍按所选连接运行/);

  // Read-only looks read-only, and stays so.
  const locked = await look(toggle);
  assert.equal(locked.fill, 'rgba(0, 0, 0, 0)', 'a switch that cannot be changed has no fill');
  await row.locator('small').click({ force: true }); assert.equal(await toggle.isChecked(), false);

  await card.locator('[data-action=behavior-settings-edit]').click();
  const open = await look(toggle);
  assert.notEqual(open.fill, locked.fill);
  assert.equal((await look(card.locator('[name=toolTrace]'))).fill, locked.fill, 'a value set outside keeps the read-only look while the others are edited');
  await row.locator('small').click(); assert.equal(await toggle.isChecked(), true, 'the whole row turns the switch');
  await toggle.focus(); await page.keyboard.press('Shift+Tab'); await page.keyboard.press('Tab');
  assert.equal(await toggle.evaluate(el => el === document.activeElement), true, 'the switch is reached with the keyboard');
  await page.waitForTimeout(250);
  const on = await look(toggle);
  assert.equal(on.outline, 'solid', 'the focus is visible'); assert.notEqual(on.dot, open.dot, 'on and off differ by more than colour'); assert.notEqual(on.fill, open.fill);
  await page.keyboard.press('Space'); assert.equal(await toggle.isChecked(), false);
  await page.keyboard.press('Space');
  await card.locator('[data-action=behavior-settings-save]').click(); await card.locator('[data-edit-status=saved]').waitFor();
  assert.equal((await melo.bootstrap()).settings.config.behavior.offlineMemory, true);

  // Location: one switch for the whole app, on from the start, and off stays off after a reload.
  const general = async () => { await show(pages.settings[0]); await page.locator('[data-action=settings-tab][data-tab=general]').click(); };
  await general();
  const place = page.locator('.local-settings [data-local-pref=location]');
  assert.equal(await place.isChecked(), true, 'location is on by default');
  await page.locator('.local-settings-card .settings-edit-button').first().click();
  await place.click();
  await page.locator('.local-settings-card [data-action$=-save]').first().click(); await page.locator('.local-settings-card [data-edit-status=saved]').waitFor();
  assert.equal((await melo.bootstrap()).settings.localPreferences.location, false);
  await general(); assert.equal(await place.isChecked(), false);
}));
