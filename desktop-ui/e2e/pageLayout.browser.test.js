import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { journey } from '../../src/testSupport/e2e/journey.js';

const PICTURES = fileURLToPath(new URL('../../.tmp/e2e/page-layout/', import.meta.url));
const at = new Date().toISOString();
const PROJECT = 'A project name that is long enough to need more than one line beside its buttons';
const OWNER = 'Someone With A Long Name';
const state = {
  projects: [{ id: 'long', name: PROJECT, summary: 'Summary', instructions: '', createdAt: at, updatedAt: at }],
  chats: [], artifacts: [],
  settings: { activeView: 'chat', selectedChatId: null, localProfile: { name: OWNER }, localPreferences: { interfaceLanguage: 'zh-CN' } },
};

// What a reader would call broken on any page: a browser default box, a select
// with another arrow, text or a button below the size floor, two lit rows.
const faults = () => {
  const found = [], seen = el => { const box = el.getBoundingClientRect(), style = getComputedStyle(el); return box.width > 1 && box.height > 1 && style.visibility !== 'hidden' && !el.closest('[aria-hidden=true],[inert],.sr-only'); };
  const name = el => `${el.tagName.toLowerCase()}.${el.className?.baseVal ?? el.className} ${el.textContent.trim().slice(0, 24)}`;
  const main = document.querySelector('.content-shell') || document.querySelector('main') || document.body;
  for (const el of main.querySelectorAll('fieldset')) if (seen(el) && getComputedStyle(el).borderTopStyle === 'groove') found.push(`default fieldset ${name(el)}`);
  for (const el of main.querySelectorAll('input[type=file]')) if (seen(el) && el.getBoundingClientRect().height > 8 && getComputedStyle(el).opacity !== '0') found.push(`default file picker ${name(el)}`);
  const arrows = new Set([...main.querySelectorAll('select:not([multiple],:disabled)')].filter(el => seen(el) && !el.closest('.composer-shell')).map(el => `${getComputedStyle(el).appearance}|${getComputedStyle(el).backgroundImage}`));
  if (arrows.size > 1) found.push(`${arrows.size} select arrows`);
  if ([...arrows].some(arrow => !arrow.startsWith('none|linear-gradient'))) found.push('default select arrow');
  for (const el of main.querySelectorAll('*')) {
    if (el.closest('svg') || !seen(el)) continue;
    const text = [...el.childNodes].some(node => node.nodeType === 3 && node.data.trim());
    if (text && parseFloat(getComputedStyle(el).fontSize) < 11) found.push(`small text ${name(el)}`);
    if (el.matches('button,summary,select') && el.getBoundingClientRect().height < 23.5) found.push(`small target ${name(el)}`);
  }
  const lit = [...document.querySelectorAll('.reading-sidebar [aria-current=page]')].filter(seen);
  if (lit.length !== 1) found.push(`${lit.length} current sidebar rows: ${lit.map(name).join(' | ')}`);
  return found;
};

test('every page keeps its padding, one set of controls and one lit sidebar row', { timeout: 120_000 }, journey({
  entry: 'src/server.js', locale: 'zh-CN', state, model: { reply: () => '好的。' },
}, async ({ openPage }) => {
  await mkdir(PICTURES, { recursive: true });
  const page = await openPage({ viewport: { width: 1080, height: 720 } });
  await page.locator('.neural-shell').waitFor();
  const open = async (group, selector) => {
    if (!await page.locator(`.neural-cluster[data-group=${group}][aria-expanded=true]`).count()) await page.locator(`[data-action=neural-group][data-group=${group}]`).click();
    await page.locator(`.rail-history ${selector}`).first().click();
  };
  const broken = {};
  const check = async name => {
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${PICTURES}${name}.png` });
    const found = await page.evaluate(faults);
    if (found.length) broken[name] = found;
  };
  const box = selector => page.locator(selector).first().boundingBox();

  const owner = page.locator('.reading-sidebar footer').getByText(OWNER);
  assert.ok(await owner.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1), 'the whole user name shows');

  await open('system', '[data-section=advanced]');
  await page.locator('.customize-layout h1').waitFor();
  await check('advanced');
  const frame = await box('.customize-layout'), title = await box('.customize-layout h1');
  assert.ok(title.x - frame.x >= 16 && title.y - frame.y >= 16, 'the tools page keeps room around its content');
  for (const section of ['safety', 'connectors', 'schedules']) { await open('system', `[data-section=${section}]`); await check(section); }
  for (const view of ['settings', 'model']) { await open('system', `[data-view=${view}]`); await check(view); }

  await open('knowledge', '[data-section=skills]');
  await page.locator('.customize-layout .detail-card').first().waitFor();
  await check('skills');
  // A card is as tall as what it says, not as tall as the window.
  const spare = await page.locator('.customize-layout .detail-card').evaluateAll(cards => cards.map(card => {
    const last = Math.max(...[...card.children].map(child => child.getBoundingClientRect().bottom));
    return card.getBoundingClientRect().bottom - last;
  }));
  assert.ok(spare.length && Math.max(...spare) < 64, `blank space under a skill card: ${spare}`);
  await open('knowledge', '[data-section=memory]'); await check('memory');
  await open('agents', '[data-action=select-agent-profile]'); await check('agent');
  await page.locator('.rail-primary [data-view=search]').click(); await check('search');

  await open('projects', '[data-action=focus-project]');
  await check('project');
  const heading = page.locator('.page h1').first();
  assert.equal((await heading.innerText()).trim(), PROJECT);
  assert.deepEqual(broken, {});
  const { width } = await heading.boundingBox();
  assert.ok(width > 400, `the project name is squeezed to ${width}px`);
}));
