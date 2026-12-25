import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';

const file = name => readFile(new URL(`../dialog/${name}`, import.meta.url), 'utf8');

test('the card shows the whole command, how long it is and that it runs outside the sandbox', async () => {
  const dom = new JSDOM((await file('index.html')).replace(/<script.*?<\/script>/gs, ''), { runScripts: 'outside-only' });
  let emit;
  dom.window.meloPet = { onSnapshot() {}, onEvent: listener => { emit = listener; }, onFocus() {}, state: () => new Promise(() => {}) };
  dom.window.eval(await file('dialog.js'));
  const command = `${'one line of a long command\n'.repeat(400)}the last line`;
  emit({ event: 'tool_permission', payload: { requestId: 'one', kind: 'file_safety', operation: 'bash_outside_sandbox', command } });
  const card = dom.window.document.querySelector('.permission');
  assert.equal(card.querySelector('pre').textContent, command);
  assert.match(card.textContent, new RegExp(`沙箱外[\\s\\S]*共 401 行、${command.length} 个字符`));
  dom.window.close();
});
