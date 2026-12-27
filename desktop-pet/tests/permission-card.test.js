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

test('task approvals expose scope, schedule and commands without expanding details and retire on close', async () => {
  const dom = new JSDOM((await file('index.html')).replace(/<script.*?<\/script>/gs, ''), { runScripts: 'outside-only' });
  try {
    let emit;
    dom.window.meloPet = { onSnapshot() {}, onEvent: listener => { emit = listener; }, onFocus() {}, state: () => new Promise(() => {}) };
    dom.window.eval(await file('dialog.js'));
    const row = (id, props={}, language='zh-CN') => {
      emit({event:'tool_permission', language, payload:{requestId:id,kind:'task_scope', toolIds:['scheduled_task'], ...props}});
      const shown=dom.window.document.querySelector('[data-request-id="'+id+'"]').cloneNode(true);
      shown.querySelector('details').remove();
      return shown;
    };
    const schedule={title:'digest',prompt:'local only',when:{kind:'weekly',days:[1,5],time:'11:15',timeZone:'Australia/Sydney'},commands:['node day.js']};
    const creation=row('create',{schedule});
    for(const part of ['创建','digest','11:15','Australia/Sydney','周','local only','node day.js','自动']) assert.ok(creation.textContent.includes(part),part);
    assert.match(creation.querySelector('.allow').textContent,/创建/);
    const deletion=row('delete',{schedule:{...schedule,action:'delete'}},'en');
    assert.match(deletion.querySelector('.allow').textContent,/Delete/);
    const tool=row('scope',{toolIds:['read-a','read-b'],task:'look up',label:'analyst'});
    for(const part of ['read-a','read-b','本次任务','analyst','look up']) assert.ok(tool.textContent.includes(part),part);
    const unknown=row('unknown',{schedule:{...schedule,action:'future-action'}});
    assert.equal(unknown.querySelector('.allow'),null);
    emit({event:'tool_permission_closed',payload:{requestId:'scope'}});
    assert.equal(dom.window.document.querySelector('[data-request-id=scope]'),null);
    assert.ok(dom.window.document.querySelector('[data-request-id=create]'));
  } finally { dom.window.close(); }
});
