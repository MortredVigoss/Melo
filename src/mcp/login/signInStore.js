// Where sign-ins to remote MCP servers are kept: tokens, and the application they belong to.
//
// One file in Melo's home, readable by the user alone and hidden from sandboxed commands. On macOS every entry
// is encrypted with a key from the Keychain, so a copy or a backup of the folder gives nothing away. Other
// systems have no such place yet; there the file's permissions are the protection, as for the API keys.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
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

export class SignInStore {
  #path; #keys; #key = null; #queue = Promise.resolve();
  constructor(home, { keys = process.platform === 'darwin' && process.env.MELO_KEYCHAIN !== '0' ? keychainKey(home) : null } = {}) {
    this.#path = join(home, 'mcp-sign-ins.json');
    this.#keys = keys;
  }
  async #read() {
    try { return JSON.parse(await readFile(this.#path, 'utf8')).servers || {}; }
    catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return {}; throw error; }
  }
  /** What was saved for a server, or null. A record that no longer opens (another Mac, a new Keychain) counts as none. */
  get(name) { return storage(this.#get(name)); }
  async #get(name) {
    const entry = Object.entries(await this.#read()).find(([id]) => id === name)?.[1];
    if (!entry) return null;
    if (!entry.sealed) return entry.plain ?? null;
    this.#key ??= await this.#keys?.read() ?? null;
    if (!this.#key) return null;
    try { return open(this.#key, name, entry); } catch { return null; }
  }
  /** Saves `value`, or forgets the server when it is null. */
  set(name, value) {
    const work = this.#queue.then(async () => {
      const servers = new Map(Object.entries(await this.#read()));
      if (value === null) { if (!servers.delete(name)) return; }
      else {
        if (this.#keys) this.#key ??= await this.#keys.read() ?? await this.#keys.create();
        servers.set(name, this.#keys ? seal(this.#key, name, value) : { plain: value });
      }
      await mkdir(join(this.#path, '..'), { recursive: true });
      const temporary = `${this.#path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
      try {
        await writeFile(temporary, JSON.stringify({ version: 1, servers: Object.fromEntries(servers) }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
        await rename(temporary, this.#path);
      } finally { await rm(temporary, { force: true }); }
    });
    this.#queue = work.catch(() => {});
    return storage(work);
  }
}
