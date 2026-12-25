import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { LANGUAGES, t } from './i18n.js';
import { nameAndNote, settingRow } from './settingRow.js';

test('a control is named by the name alone and described by its explanations, and every text is escaped', () => {
  const dom = new JSDOM(settingRow({ id: 'a"b', label: '<i>Name</i>', notes: ['<b>one</b>', false, { text: 'two', attributes: 'data-found' }], control: names => `<input type="checkbox" ${names}>` }));
  const { document } = dom.window, input = document.querySelector('input'), words = name => document.getElementById(input.getAttribute(name)).textContent;
  assert.equal(document.querySelector('label').control, input, 'the whole row belongs to the control');
  assert.equal(words('aria-labelledby'), '<i>Name</i>'); assert.equal(words('aria-describedby'), '<b>one</b>two');
  assert.equal(document.querySelectorAll('small').length, 2); assert.equal(document.querySelector('[data-found]').textContent, 'two');
  assert.equal(document.querySelector('i,b'), null);
  const plain = new JSDOM(settingRow({ id: 'x', tag: 'div', label: 'Name', notes: [''] })).window.document;
  assert.equal(plain.querySelector('label,small,[aria-describedby]'), null);
});

test('an explanation in closing brackets is split from the name in every interface language', () => {
  for (const { id } of LANGUAGES) {
    const text = t('允许内置网页检索（无需密钥，默认开启）', {}, id), { label, notes: [note] } = nameAndNote(text);
    assert.ok(label && note, text); assert.ok(!/[（(）)]/.test(label + note), text); assert.ok(text.startsWith(label) && text.includes(note), text);
  }
  assert.deepEqual(nameAndNote('Name'), { label: 'Name', notes: [] });
  assert.deepEqual(nameAndNote('Name (a) rest'), { label: 'Name (a) rest', notes: [] });
});
