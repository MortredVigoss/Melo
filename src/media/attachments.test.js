// Attachment externalization (design §2.3): large inline data URLs live on
// disk, the message keeps a local URL, and the model still gets bytes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir, stat, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  attachmentsDir, attachmentPath, externalizeAttachments, externalizeMessageAttachments, hydrateAttachments,
  hydrateMessagesForModel, isFileAttachmentUrl, migrateInlineAttachments, applyAttachmentMigration, INLINE_DATA_URL_LIMIT,
} from './attachments.js';

async function home(t) { const dir = await mkdtemp(join(tmpdir(), 'melo-attachments-')); t.after(() => rm(dir, { recursive: true, force: true })); return dir; }
const pngDataUrl = bytes => `data:image/png;base64,${Buffer.alloc(bytes, 7).toString('base64')}`;
const ID = '0f0f0f0f-1111-4222-8333-444444444444';

test('a large data URL becomes a 0o600 file under desktop/attachments and hydrates back byte-for-byte', async t => {
  const h = await home(t);
  const url = pngDataUrl(100 * 1024);
  const [stored] = await externalizeAttachments([{ id: ID, kind: 'image', url, title: 'photo.png', mimeType: 'image/png' }], { home: h });
  assert.equal(stored.url, `/api/media/attachments/${ID}.png`);
  assert.equal(stored.storage, 'file');
  assert.equal(stored.mimeType, 'image/png');
  assert.equal(stored.byteSize, 100 * 1024);
  assert.equal(stored.title, 'photo.png', 'other fields are kept');
  assert.ok(isFileAttachmentUrl(stored.url));
  const path = attachmentPath(stored.url, h);
  assert.equal(path, join(attachmentsDir(h), `${ID}.png`));
  const info = await stat(path);
  assert.equal(info.size, 100 * 1024);
  if (process.platform !== 'win32') {
    assert.equal(info.mode & 0o777, 0o600);
    assert.equal((await stat(attachmentsDir(h))).mode & 0o777, 0o700);
  }
  assert.deepEqual((await readdir(attachmentsDir(h))).sort(), [`${ID}.png`], 'no temp file left behind');
  const [hydrated] = await hydrateAttachments([stored], { home: h });
  assert.equal(hydrated.url, url);
  assert.equal(hydrated.storage, 'file', 'hydration only swaps the URL');
});

test('a data URL without a type of its own is stored under the type the attachment declares', async t => {
  const h = await home(t);
  const payload = Buffer.alloc(20 * 1024, 9).toString('base64');
  const declaredPdf = { kind: 'file', mimeType: 'application/pdf', fileName: 'report.pdf' };
  // What a browser produces for a file it could not type, and the bare form.
  for (const prefix of ['data:application/octet-stream;base64,', 'data:;base64,']) {
    const [stored] = await externalizeAttachments([{ ...declaredPdf, url: prefix + payload }], { home: h });
    assert.match(stored.url, /^\/api\/media\/attachments\/[0-9a-f-]{36}\.pdf$/, prefix);
    assert.equal(stored.mimeType, 'application/pdf', prefix);
    const [back] = await hydrateAttachments([stored], { home: h });
    assert.equal(back.url, 'data:application/pdf;base64,' + payload, 'the model gets the bytes back under the declared type');
  }
  // A type stated by the data URL itself still wins over the declaration.
  const [typed] = await externalizeAttachments([{ ...declaredPdf, url: 'data:image/png;base64,' + payload }], { home: h });
  assert.match(typed.url, /\.png$/);
  assert.equal(typed.mimeType, 'image/png');
  // Nothing usable declared: generic, as before.
  for (const mimeType of [undefined, '', 'not a type', 'application/octet-stream']) {
    const [generic] = await externalizeAttachments([{ kind: 'file', mimeType, url: 'data:;base64,' + payload }], { home: h });
    assert.match(generic.url, /\.bin$/, String(mimeType));
    assert.equal(generic.mimeType, 'application/octet-stream', String(mimeType));
  }
  // A declared type never chooses the file name freely: an unknown type is stored as .bin.
  const [html] = await externalizeAttachments([{ kind: 'file', mimeType: 'text/html', url: 'data:;base64,' + payload }], { home: h });
  assert.match(html.url, /\.bin$/);
});

test('tiny data URLs, remote URLs and already file-backed attachments are returned by identity', async t => {
  const h = await home(t);
  const small = { id: ID, kind: 'image', url: pngDataUrl(1024) };
  const remote = { id: 'r', kind: 'link', url: 'https://example.com/a.png' };
  const text = { id: 't', kind: 'link', url: `data:text/plain,${'x'.repeat(INLINE_DATA_URL_LIMIT + 10)}` };
  const input = [small, remote, text];
  const output = await externalizeAttachments(input, { home: h });
  assert.equal(output, input, 'nothing to do → same array');
  await assert.rejects(readdir(attachmentsDir(h)), { code: 'ENOENT' }, 'no directory is created for nothing');
  const [stored] = await externalizeAttachments([{ id: ID, kind: 'image', url: pngDataUrl(8 * 1024) }], { home: h });
  const again = await externalizeAttachments([stored], { home: h });
  assert.equal(again[0], stored);
  assert.equal(await hydrateAttachments([remote], { home: h }).then(list => list[0]), remote);
});

test('attachment names are validated strictly: no traversal, no foreign names, nothing outside the prefix', async t => {
  const h = await home(t);
  for (const bad of [
    '/api/media/attachments/../../state.json',
    '/api/media/attachments/..%2F..%2Fstate.json',
    '/api/media/attachments/x.png',
    `/api/media/attachments/${ID}`,
    `/api/media/attachments/${ID}.png/extra`,
    `/api/media/attachments/${ID}.PNG`,
    `/api/media/attachments/${ID}..png`,
    `/api/media/uploads/${ID}.png`,
    `https://example.com/api/media/attachments/${ID}.png`,
    pngDataUrl(10),
    '', null, undefined,
  ]) {
    assert.equal(attachmentPath(bad, h), null, String(bad));
    assert.equal(isFileAttachmentUrl(bad), false, String(bad));
  }
  assert.ok(attachmentPath(`/api/media/attachments/${ID}.pdf`, h).startsWith(attachmentsDir(h)));
});

test('a missing file leaves the attachment untouched instead of producing a broken data URL', async t => {
  const h = await home(t);
  const orphan = { id: ID, kind: 'image', url: `/api/media/attachments/${ID}.png`, storage: 'file' };
  const [result] = await hydrateAttachments([orphan], { home: h });
  assert.equal(result, orphan);
});

test('hydrateMessagesForModel clones only messages with file-backed attachments and reads each file once', async t => {
  const h = await home(t);
  const url = pngDataUrl(20 * 1024);
  const [stored] = await externalizeAttachments([{ id: ID, kind: 'image', url }], { home: h });
  const plain = { id: 'm1', role: 'user', content: 'hello', attachments: [] };
  const assistant = { id: 'm2', role: 'assistant', content: 'hi' };
  const withFile = { id: 'm3', role: 'user', content: 'look', attachments: [stored, { id: 'l', kind: 'link', url: 'https://example.com' }] };
  const carried = { id: 'm4', role: 'user', content: 'zoom', attachments: [stored] };
  const messages = [plain, assistant, withFile, carried];
  const hydrated = await hydrateMessagesForModel(messages, { home: h });
  assert.notEqual(hydrated, messages);
  assert.equal(hydrated[0], plain); assert.equal(hydrated[1], assistant);
  assert.notEqual(hydrated[2], withFile);
  assert.equal(hydrated[2].attachments[0].url, url);
  assert.equal(hydrated[2].attachments[1].url, 'https://example.com');
  assert.equal(hydrated[3].attachments[0].url, url);
  assert.equal(withFile.attachments[0].url, stored.url, 'the persisted message is never mutated');
  const untouched = [plain, assistant];
  assert.equal(await hydrateMessagesForModel(untouched, { home: h }), untouched, 'nothing file-backed → same array');
  // Messages beyond the tail never reach the model with media, so they stay as-is.
  const old = Array.from({ length: 20 }, (_, i) => ({ id: `old-${i}`, role: 'user', content: 'x', attachments: [stored] }));
  const tailOnly = await hydrateMessagesForModel([...old, plain], { home: h, tail: 3 });
  assert.equal(tailOnly[0], old[0]);
  assert.equal(tailOnly[18].attachments[0].url, url);
});

test('lazy migration externalizes every inline attachment once, patches extractedMedia, and is idempotent', async t => {
  const h = await home(t);
  const big = pngDataUrl(30 * 1024), small = pngDataUrl(500);
  const chat = { id: 'chat-1', messages: [
    { id: 'u1', role: 'user', content: 'a', attachments: [{ id: ID, kind: 'image', url: big }],
      extractedMedia: [{ kind: 'caption', text: 'ocr', metadata: { source: 'tesseract-ocr', url: big } }] },
    { id: 'a1', role: 'assistant', content: 'b', attachments: [] },
    { id: 'u2', role: 'user', content: 'c', attachments: [{ id: 's', kind: 'image', url: small }, { id: 'l', kind: 'link', url: 'https://example.com' }] },
  ] };
  const first = chat.messages[0];
  const migration = await migrateInlineAttachments(chat, { home: h });
  assert.equal(migration.migrated, 1); assert.equal(migration.failed, 0); assert.equal(migration.complete, true);
  assert.equal(chat.attachmentsExternalized, true);
  assert.equal(chat.messages[0], first, 'messages are patched in place');
  assert.equal(first.attachments[0].url, `/api/media/attachments/${ID}.png`);
  assert.equal(first.extractedMedia[0].metadata.url, `/api/media/attachments/${ID}.png`, 'extractedMedia follows the attachment');
  assert.equal(chat.messages[2].attachments[0].url, small, 'small inline stays inline');
  assert.deepEqual(migration.patches.map(p => p.messageId), ['u1']);

  // Replay onto another copy of the same chat (what the state write queue sees).
  const copy = { id: 'chat-1', messages: [{ id: 'u1', role: 'user', content: 'a', attachments: [{ id: ID, kind: 'image', url: big }] }, { id: 'u2', attachments: [] }] };
  applyAttachmentMigration(copy, migration);
  assert.equal(copy.messages[0].attachments[0].url, `/api/media/attachments/${ID}.png`);
  assert.equal(copy.attachmentsExternalized, true);
  applyAttachmentMigration({ id: 'other', messages: [] }, migration);

  const second = await migrateInlineAttachments(chat, { home: h });
  assert.equal(second.migrated, 0); assert.deepEqual(second.patches, []); assert.equal(second.complete, true);
  assert.deepEqual((await readdir(attachmentsDir(h))).sort(), [`${ID}.png`]);
});

test('a failed write keeps the inline data URL and leaves the chat unmarked so the next turn retries', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async t => {
  const h = await home(t);
  const big = pngDataUrl(30 * 1024);
  await (await import('node:fs/promises')).mkdir(attachmentsDir(h), { recursive: true });
  await chmod(attachmentsDir(h), 0o500);
  t.after(() => chmod(attachmentsDir(h), 0o700).catch(() => {}));
  const chat = { id: 'chat-2', messages: [{ id: 'u1', role: 'user', content: 'a', attachments: [{ id: ID, kind: 'image', url: big }] }] };
  const migration = await migrateInlineAttachments(chat, { home: h });
  assert.equal(migration.failed, 1); assert.equal(migration.complete, false);
  assert.equal(chat.attachmentsExternalized, undefined);
  assert.equal(chat.messages[0].attachments[0].url, big);
  const message = { id: 'u2', attachments: [{ id: ID, kind: 'image', url: big }] };
  assert.equal(await externalizeMessageAttachments(message, { home: h }), message);
});

test('the same upload re-attached later maps onto one file; a different payload under a reused id gets its own name', async t => {
  const h = await home(t);
  const url = pngDataUrl(12 * 1024);
  const [a] = await externalizeAttachments([{ id: ID, kind: 'image', url }], { home: h });
  const [b] = await externalizeAttachments([{ id: ID, kind: 'image', url }], { home: h });
  assert.equal(a.url, b.url);
  const [c] = await externalizeAttachments([{ id: ID, kind: 'image', url: pngDataUrl(13 * 1024) }], { home: h });
  assert.notEqual(c.url, a.url);
  assert.ok(isFileAttachmentUrl(c.url));
  assert.equal((await readdir(attachmentsDir(h))).length, 2);
  // Non-UUID ids never leak into file names.
  const [d] = await externalizeAttachments([{ id: '../evil', kind: 'image', url }], { home: h });
  assert.ok(isFileAttachmentUrl(d.url));
  assert.equal(d.id, '../evil', 'the attachment id itself is left alone');
});

// ─── 2026-10-18 bug audit (section 2) ────────────────────────────────────────

test('L16: a different payload of the same length under a reused id gets its own file; identical bytes reuse it', async t => {
  const { mkdtemp, rm, readFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { externalizeAttachments, attachmentsDir } = await import('./attachments.js');
  const home = await mkdtemp(join(tmpdir(), 'melo-attach-hash-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const id = '22222222-3333-4444-8555-666666666666';
  const a = Buffer.alloc(6000, 1), b = Buffer.alloc(6000, 2);
  const [first] = await externalizeAttachments([{ id, kind: 'image', url: `data:image/png;base64,${a.toString('base64')}` }], { home });
  const [same] = await externalizeAttachments([{ id, kind: 'image', url: `data:image/png;base64,${a.toString('base64')}` }], { home });
  const [other] = await externalizeAttachments([{ id, kind: 'image', url: `data:image/png;base64,${b.toString('base64')}` }], { home });
  assert.equal(first.url, `/api/media/attachments/${id}.png`);
  assert.equal(same.url, first.url, 'identical bytes map onto the same file');
  assert.notEqual(other.url, first.url, 'same length, different content → new file');
  assert.match(other.url, /^\/api\/media\/attachments\/[0-9a-f-]{36}\.png$/, 'names keep the <uuid>.<ext> shape');
  assert.ok((await readFile(join(attachmentsDir(home), `${id}.png`))).equals(a), 'the original file is untouched');
  assert.ok((await readFile(join(attachmentsDir(home), other.url.split('/').pop()))).equals(b));
});

test('L17: video keyframes are externalized with the message, migrated for old threads and hydrated back for the model', async t => {
  const { mkdtemp, rm, readdir } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { externalizeMessageAttachments, migrateInlineAttachments, hydrateMessagesForModel, attachmentsDir, isFileAttachmentUrl } = await import('./attachments.js');
  const home = await mkdtemp(join(tmpdir(), 'melo-keyframes-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const frame = n => `data:image/jpeg;base64,${Buffer.alloc(9000, n).toString('base64')}`;
  const tiny = 'data:image/jpeg;base64,AAAA';
  const message = { id: 'v1', role: 'user', content: 'look at this clip', attachments: [], extractedMedia: [{ kind: 'video', text: 'transcript', attachmentId: 'x', metadata: { source: 'video-keyframes-only', keyframes: [frame(1), frame(2), tiny] } }] };
  const stored = await externalizeMessageAttachments(message, { home });
  assert.notEqual(stored, message);
  const keyframes = stored.extractedMedia[0].metadata.keyframes;
  assert.ok(isFileAttachmentUrl(keyframes[0]) && isFileAttachmentUrl(keyframes[1]), 'large frames become file URLs');
  assert.equal(keyframes[2], tiny, 'tiny frames stay inline');
  assert.equal(stored.extractedMedia[0].text, 'transcript');
  assert.ok(!JSON.stringify(stored).includes(frame(1).slice(0, 60)));
  assert.equal((await readdir(attachmentsDir(home))).filter(name => name.endsWith('.jpg')).length, 2);
  // Model window: frames come back as data URLs, the stored message is untouched.
  const [hydrated] = await hydrateMessagesForModel([stored], { home });
  assert.deepEqual(hydrated.extractedMedia[0].metadata.keyframes, [frame(1), frame(2), tiny]);
  assert.ok(isFileAttachmentUrl(stored.extractedMedia[0].metadata.keyframes[0]));
  // Lazy migration of an older thread that still inlines keyframes.
  const chat = { id: 'c', messages: [{ ...message, id: 'old' }, { id: 'plain', role: 'assistant', content: 'ok' }] };
  const migration = await migrateInlineAttachments(chat, { home });
  assert.equal(migration.complete, true);
  assert.equal(migration.patches.length, 1);
  assert.ok(isFileAttachmentUrl(chat.messages[0].extractedMedia[0].metadata.keyframes[0]));
  assert.equal(chat.attachmentsExternalized, true);
});

test('stored image bytes are pinned by a host receipt, including cache hits and re-selection', async t => {
  const { writeFile, truncate } = await import('node:fs/promises');
  const { createHash } = await import('node:crypto');
  const { normalizeMessageAttachments } = await import('../shared/helpers.js');
  const base = await home(t);
  const options = { home:base };
  const image = n => ({id:ID,kind:'image',url:'data:image/png;base64,'+Buffer.alloc(8192,n).toString('base64')});
  const [stored] = await externalizeAttachments([image(1)],options);
  const path = attachmentPath(stored.url,base);
  const restored = normalizeMessageAttachments(JSON.parse(JSON.stringify([stored])));
  const cache = new Map();
  assert.equal((await hydrateAttachments(restored,{...options,cache}))[0].url,image(1).url);
  const changed = {code:'ATTACHMENT_SNAPSHOT_UNVERIFIED'};
  await assert.rejects(hydrateAttachments([{...stored,id:'other'}],{...options,cache}),changed);
  const replacement = Buffer.alloc(8192,2);
  await writeFile(path,replacement);
  await assert.rejects(hydrateAttachments([stored],options),changed);
  const forged = {...stored,contentSha256:createHash('sha256').update(replacement).digest('hex')};
  await assert.rejects(hydrateAttachments([forged],options),changed);
  const [fresh] = await externalizeAttachments([image(2)],options);
  assert.notEqual(fresh.url,stored.url);
  assert.equal((await hydrateAttachments([fresh],options))[0].url,image(2).url);
  await assert.rejects(hydrateAttachments([stored],options),changed);
  await truncate(path,128 * 1024 * 1024);
  await assert.rejects(hydrateAttachments([stored],options),changed);
});

test('old local images remain displayable but cannot be credited to a new upload or an unsourced client digest', async t => {
  const { mkdir, writeFile } = await import('node:fs/promises');
  const { createHash } = await import('node:crypto');
  const base = await home(t);
  const options = {home:base};
  await mkdir(attachmentsDir(base),{recursive:true});
  const payload = Buffer.alloc(8192,7);
  const old = {id:ID,kind:'image',storage:'file',byteSize:payload.length,url:`/api/media/attachments/${ID}.png`};
  const path = attachmentPath(old.url,base);
  await writeFile(path,payload);
  const changed = {code:'ATTACHMENT_SNAPSHOT_UNVERIFIED'};
  await assert.rejects(hydrateAttachments([old],options),changed);
  await assert.rejects(hydrateAttachments([{...old,contentSha256:createHash('sha256').update(payload).digest('hex')}],options),changed);
  const [next] = await externalizeAttachments([{id:ID,kind:'image',url:pngDataUrl(8192)}],options);
  assert.notEqual(next.url,old.url);
  assert.equal((await hydrateAttachments([next],options))[0].url,pngDataUrl(8192));
  assert.equal((await stat(path)).size,payload.length);
  await assert.rejects(hydrateAttachments([old],options),changed);
});

test('unused legacy media stays display-only and cannot block newer work, while a missing selected file stops delivery',async t=>{
  const {mkdir,writeFile,unlink}=await import('node:fs/promises');
  const base=await home(t), options={home:base};
  await mkdir(attachmentsDir(base),{recursive:true});
  const old={id:ID,kind:'video',storage:'file',url:`/api/media/attachments/${ID}.mp4`};
  await writeFile(attachmentPath(old.url,base),Buffer.alloc(8100,9));
  const [next]=await externalizeAttachments([{id:ID,kind:'image',url:pngDataUrl(9000)}],options);
  const history=[{role:'user',attachments:[old]},{role:'user',attachments:[next]}];
  const model=await hydrateMessagesForModel(history,options);
  assert.equal(model[0].attachments[0].url,old.url);
  assert.equal(model[1].attachments[0].url,pngDataUrl(9000));
  await unlink(attachmentPath(next.url,base));
  await assert.rejects(hydrateMessagesForModel(history,options),{code:'ATTACHMENT_SNAPSHOT_UNVERIFIED'});
});

test('concurrent uploads sharing a name never change each other and a selected keyframe cannot be swapped',async t=>{
  const {writeFile}=await import('node:fs/promises');
  const base=await home(t), options={home:base};
  const originals=Array.from({length:4},(_,n)=>({kind:'image',id:ID,url:pngDataUrl(9000+n)}));
  const stored=await Promise.all(originals.map(a=>externalizeAttachments([a],options).then(rows=>rows[0])));
  const back=await hydrateAttachments(stored,options);
  assert.deepEqual(back.map(a=>a.url),originals.map(a=>a.url));
  const imageFrame={role:'user',attachments:[],extractedMedia:[{kind:'video',metadata:{keyframes:[pngDataUrl(9200)]}}]};
  const record=await externalizeMessageAttachments(imageFrame,options);
  const url=record.extractedMedia[0].metadata.keyframes[0];
  await writeFile(attachmentPath(url,base),Buffer.alloc(9200,6));
  await assert.rejects(hydrateMessagesForModel([record],options),{code:'ATTACHMENT_SNAPSHOT_UNVERIFIED'});
});
