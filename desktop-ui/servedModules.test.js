import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// The browser loads these files one by one. An import the server does not
// serve leaves the whole window empty, and no other unit test loads them so.
test('a shared module served to the browser only imports modules that are served as well', async () => {
  const server = await readFile(new URL('../src/server.js', import.meta.url), 'utf8');
  const served = new Set(server.match(/"\/shared\/agent\/[\w/.-]+\.js"/gu).map(path => path.slice(1, -1)));
  assert.ok(served.size > 5);
  for (const path of served) {
    const source = await readFile(new URL('..' + path, import.meta.url), 'utf8');
    for (const [, target] of source.matchAll(/^(?:import|export)[^;]*?from\s*'([^']+)'/gmu)) assert.ok(served.has(new URL(target, 'http://melo' + path).pathname), `${path} imports ${target}`);
  }
});
