import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { updateSettingsCatalog } from './generate-settings-catalog.js';

test('the delivered desktop document carries both canonical settings catalogs', async () => {
  const load = name => readFile(new URL('../desktop-ui/' + name, import.meta.url), 'utf8');
  const [html, billing, hosted] = await Promise.all([
    load('index.html'), load('billingTemplates.json'), load('hostedMcpPresets.json'),
  ]);
  const data = { billingTemplates: JSON.parse(billing), hostedMcpPresets: JSON.parse(hosted) };
  assert.equal(updateSettingsCatalog(html, data), html);
});

test('future template text can contain literal HTML and JSON line separators', () => {
  const marker = '<script id="melo-settings-catalog" type="application/json">';
  const html = marker + '{}</script><main>chat</main>';
  const data = { name: '</ScRiPt><div>&\u2028\u2029' };
  const result = updateSettingsCatalog(html, data);
  assert.equal(result.split(/<\/script>/i).length, 2);
  const contents = result.slice(marker.length, result.indexOf('</script>'));
  assert.doesNotMatch(contents, /[<>&\u2028\u2029]/u);
  assert.deepEqual(JSON.parse(contents), data);
  assert.equal(result.slice(result.indexOf('</script>')), '</script><main>chat</main>');
});
