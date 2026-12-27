import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { SignInStore, SignInStorageError } from './signInStore.js';

async function folder(t) {
  const home = await mkdtemp(join(tmpdir(), 'melo-sign-store-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}
const store = home => new SignInStore(home, { keys: null });

test('invalid, truncated and future sign-in files are preserved, not replaced by the next update', async t => {
  const home = await folder(t), file = join(home, 'mcp-sign-ins.json'), db = store(home);
  assert.equal(await db.get('unused'), null);
  for (const bad of ['{"version":1,"servers":{"saved":{"plain":{"label":"private-data"}},',
    '{"version":1}', '{"version":1,"servers":[]}', '{"version":1,"servers":{"saved":null}}',
    '{"version":2,"servers":{}}', 'null']) {
    await writeFile(file,bad);
    await assert.rejects(db.get('saved'), e => e instanceof SignInStorageError && !e.message.includes('private-data'));
    await assert.rejects(db.set('other', { label:'safe' }), SignInStorageError);
    await assert.rejects(db.set('saved', null), SignInStorageError);
    assert.equal(await readFile(file,'utf8'), bad);
  }
  await writeFile(file,'{"version":1,"servers":{}}');
  await db.set('recovered', { ok: true });
  assert.deepEqual(await db.get('recovered'), { ok: true });
});

test('different store instances merge under a single lock even when their writes overlap', async t => {
  const home = await folder(t);
  const rows = Array.from({length:12}, (_, i) => ['service-' + i, { index: i }]);
  await Promise.all(rows.map(([id,row]) => store(home).set(id,row)));
  const db = store(home);
  for (const [id, row] of rows) assert.deepEqual(await db.get(id), row);
  await Promise.all([db.set(rows[0][0],null),store(home).set('other',{ok:true})]);
  assert.equal(await db.get(rows[0][0]),null);
  assert.deepEqual(await db.get('other'),{ok:true});
  assert.equal((await stat(join(home,'mcp-sign-ins.json'))).mode & 0o777,0o600);
});

test('two independent processes retain every server while updating the same home', async t => {
  const home = await folder(t);
  const script = `
    import {SignInStore} from '${new URL('./signInStore.js', import.meta.url).href}';
    const db = new SignInStore(process.argv[1], { keys:null });
    for (let i=0; i<12; i++) await db.set(process.argv[2]+i, {i});
  `;
  await Promise.all(['a','b'].map(async id => {
    const child = spawn(process.execPath, ['--input-type=module','-e',script,home,id], {stdio:'ignore'});
    const [code] = await once(child,'exit');
    assert.equal(code,0);
  }));
  const db = store(home);
  for(const id of ['a','b']) for(let i=0;i<12;i++) assert.deepEqual(await db.get(id+i),{i});
});

test('a delayed write cannot republish the sign-in another instance has removed', async t => {
  const home=await folder(t), a=store(home), b=store(home);
  const before={url:'https://fixture.invalid/',tokens:{access_token:'old'}};
  await a.set('item',before);
  await b.set('item',null);
  await assert.rejects(a.set('item',{...before,tokens:{access_token:'late'}},{expected:before}),/changed/);
  assert.equal(await b.get('item'),null);
  await a.set('item',before,{expected:null});
  assert.deepEqual(await b.get('item'),before);
});
