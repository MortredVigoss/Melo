import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { visualColor, visualRgb } from '../src/shared/visualTokens.js';
test('visual defaults match the authored theme and browser overrides reach canvas colors',()=>{
 execFileSync(process.execPath,['scripts/generate-visual-tokens.js','--check']);
 assert.equal(visualColor('chat'),'#c49a59');assert.equal(visualRgb('chat'),'196,154,89');
 assert.equal(visualColor('execution-files'),visualColor('chat'));
 assert.equal(visualColor('execution-compute'),'#804ba1');
 assert.equal(visualColor('execution-create'),'#e28242');
 const previous=[globalThis.document,globalThis.getComputedStyle];
 globalThis.document={documentElement:{}};globalThis.getComputedStyle=()=>({getPropertyValue:()=> 'rgb(1, 2, 3)'});
 try{assert.equal(visualColor('chat'),'rgb(1, 2, 3)');assert.equal(visualRgb('chat'),'1,2,3');}
 finally{[globalThis.document,globalThis.getComputedStyle]=previous;}
});

test('the file-scoped opening resolves every scene and figure color from the desktop palette', async () => {
  const read = path => readFile(new URL('../desktop-ui/' + path, import.meta.url), 'utf8');
  const [tokens, page, scene, figure] = await Promise.all([
    read('tokens.css'), read('opening/index.html'), read('opening/scene.css'), read('opening/figure.css'),
  ]);
  const declarations = text => new Map([...text.matchAll(/(--opening-[\w-]+):\s*(#[a-f\d]+);/g)]
    .map(([, name, color]) => [name, color]));
  const standalone = declarations(page.match(/<style id="opening-palette">([^<]+)<\/style>/)[1]);
  assert.deepEqual(standalone, declarations(tokens));
  const references = [...(scene + figure).matchAll(/var\((--opening-[\w-]+)\)/g)].map(match => match[1]);
  assert.deepEqual(new Set(references), new Set(standalone.keys()));
});
