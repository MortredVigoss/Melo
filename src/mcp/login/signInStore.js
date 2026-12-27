// Where sign-ins to remote MCP servers are kept: tokens, and the application they belong to.
//
// One file in Melo's home, readable by the user alone and hidden from sandboxed commands. On macOS every entry
// is encrypted with a key from the Keychain, so a copy or a backup of the folder gives nothing away. Other
// systems have no such place yet; there the file's permissions are the protection, as for the API keys.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { keychainKey } from './keychain.js';

const seal = (key, name, value) => {
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv).setAAD(Buffer.from(name));
  const data = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return { sealed: Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64') };
};
const open = (key, name, { sealed }) => {
  const bytes = Buffer.from(sealed, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12)).setAAD(Buffer.from(name)).setAuthTag(bytes.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8'));
};

/** The place for sign-ins cannot be used now. Nothing of it was thrown away. */
export class SignInStorageError extends Error {}
const storage = work => work.catch(error => { throw new SignInStorageError(error.message, { cause: error }); });

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const validEntry = entry => isObject(entry) && (isObject(entry.plain) && entry.sealed === undefined ||
  typeof entry.sealed === 'string' && entry.sealed.length > 0 && entry.plain === undefined);

// As in serverLock.js, the OS releases this SQLite lock even on a crash.
// The database contains no login data. Do not block the event loop waiting
// for another writer that may itself be waiting for an async file write.
async function withWriter(path, update) {
  await mkdir(dirname(path), { recursive: true });
  const lock = new DatabaseSync(path + '.lock.sqlite', { timeout: 0 });
  try {
    const deadline = Date.now() + 30_000;
    for (;;) {
      try { lock.exec('BEGIN IMMEDIATE'); break; }
      catch (error) {
        if (![5, 6].includes(error.errcode) || Date.now() >= deadline) throw error;
        await wait(20);
      }
    }
    return await update();
  } finally { lock.close(); }
}

export class SignInStore {
  #path; #keys; #key = null; #queue = Promise.resolve();
  constructor(home, { keys = process.platform === 'darwin' && process.env.MELO_KEYCHAIN !== '0' ? keychainKey(home) : null } = {}) {
    this.#path = join(home, 'mcp-sign-ins.json');
    this.#keys = keys;
  }
  async #read() {
    let raw, document;
    try { raw = await readFile(this.#path, 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
    // Parse errors can include a fragment of a credential. Never surface it.
    try { document = JSON.parse(raw); } catch { /* reject below */ }
    if (document?.version !== 1 || !isObject(document.servers) || !Object.values(document.servers).every(validEntry)) {
      throw new SignInStorageError('Unreadable MCP sign-ins. The existing file was preserved.');
    }
    return document.servers;
  }
  /** What was saved for a server, or null. A record that no longer opens (another Mac, a new Keychain) counts as none. */
  get(name) { return storage(this.#get(name)); }
  async #get(name) {
    const entry = Object.entries(await this.#read()).find(([id]) => id === name)?.[1];
    return this.#decode(name, entry);
  }
  async #decode(name, entry) {
    if (!entry) return null;
    if (!entry.sealed) return entry.plain ?? null;
    this.#key ??= await this.#keys?.read() ?? null;
    if (!this.#key) return null;
    try { return open(this.#key, name, entry); } catch { return null; }
  }
  /** Saves `value`, or forgets the server when it is null. */
  set(name, value, { expected } = {}) {
    const work = this.#queue.then(() => withWriter(this.#path, async () => {
      const servers = new Map(Object.entries(await this.#read()));
      // Compare inside the existing interprocess lock. A late OAuth response
      // cannot recreate a session that was cleared while the request ran.
      if (expected !== undefined) {
        const current = await this.#decode(name, servers.get(name));
        if ((servers.has(name) && !current) || !isDeepStrictEqual(current, expected))
          throw new SignInStorageError('The sign-in changed. Read its current state before retrying.');
      }
      if (value === null) { if (!servers.delete(name)) return; }
      else {
        if (this.#keys) this.#key ??= await this.#keys.read() ?? await this.#keys.create();
        servers.set(name, this.#keys ? seal(this.#key, name, value) : { plain: value });
      }
      const temporary = `${this.#path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
      try {
        await writeFile(temporary, JSON.stringify({ version: 1, servers: Object.fromEntries(servers) }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
        await rename(temporary, this.#path);
      } finally { await rm(temporary, { force: true }); }
    }));
    this.#queue = work.catch(() => {});
    return storage(work);
  }
}
