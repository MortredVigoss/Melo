import { createHash, randomBytes } from 'node:crypto';
import { spawn } from '../../runtime/childProcess.js';

const SERVICE = 'Melo MCP sign-ins';
const NOT_FOUND = 44;

// `security -i` reads its commands from standard input, so the key never appears in the list of running programs.
function security(args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn('/usr/bin/security', args, { stdio: ['pipe', 'pipe', 'ignore'] });
    const timer = setTimeout(() => child.kill(), 60_000);
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => { clearTimeout(timer); resolve({ code, output: output.trim() }); });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

/**
 * The key that encrypts the sign-ins of one Melo home, kept in the user's macOS Keychain.
 * `read()` resolves to a Buffer, or null when there is none; it throws when the Keychain does not answer.
 */
export function keychainKey(home, { keychain } = {}) {
  const account = createHash('sha256').update(home).digest('hex').slice(0, 24), where = keychain ? [keychain] : [];
  const read = async () => {
    const { code, output } = await security(['find-generic-password', '-a', account, '-s', SERVICE, '-w', ...where]);
    if (code === NOT_FOUND) return null;
    if (code !== 0 || !/^[0-9a-f]{64}$/.test(output)) throw new Error('The macOS Keychain did not give Melo the key for saved sign-ins.');
    return Buffer.from(output, 'hex');
  };
  return {
    read,
    async create() {
      await security(['-i'], `add-generic-password -U -a ${account} -s "${SERVICE}" -w ${randomBytes(32).toString('hex')} ${where.map(path => `"${path}"`).join('')}\n`);
      const key = await read();
      if (!key) throw new Error('The macOS Keychain did not save the key for sign-ins.');
      return key;
    },
  };
}
