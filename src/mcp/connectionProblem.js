import { SdkErrorCode, SdkHttpError } from '@modelcontextprotocol/client';
import { redactSecretsInText } from '../tools/secretRedaction.js';

// Why a server is not connected, for the settings page: a `kind` the page has words for, and what the server or
// the system itself said. That text comes from outside, so whatever Melo gave the server is taken out of it.
const SHOWN_LINES = 4, SHOWN_CHARS = 400, SHORTEST_SECRET = 6, HIDDEN = '[redacted]';

function* chain(error, depth = 0) {
  if (!error || depth > 6) return;
  yield error;
  yield* chain(error.cause, depth + 1);
  for (const inner of Array.isArray(error.errors) ? error.errors : []) yield* chain(inner, depth + 1);
}

function kindOf(error, config) {
  if (error?.name === 'SignInRequired') return 'sign-in';
  const all = [...chain(error)], has = (...codes) => all.some(row => codes.includes(row.code));
  const status = all.find(row => row instanceof SdkHttpError)?.status;
  if (status === 401 || status === 403) return 'refused';
  if (status === 404 || status === 405) return 'no-service';
  if (status) return 'http';
  if (has(SdkErrorCode.RequestTimeout, 'UND_ERR_CONNECT_TIMEOUT', 'ETIMEDOUT')) return 'silent';
  if (!config?.url && has('ENOENT', 'EACCES')) return 'no-program';
  if (has('ENOTFOUND', 'EAI_AGAIN')) return 'no-address';
  if (has('ECONNREFUSED')) return 'not-running';
  if (all.some(row => /^(CERT_|ERR_TLS|DEPTH_ZERO|SELF_SIGNED|UNABLE_TO)/.test(String(row.code || '')))) return 'certificate';
  if (config?.url) return has(SdkErrorCode.InvalidResult) || error instanceof SyntaxError ? 'no-service' : 'unreachable';
  return 'stopped';
}

const oneLineEnd = text => String(text ?? '').replace(/\r\n?/g, '\n');
const decoded = text => { try { return decodeURIComponent(text); } catch { return text; } };

/** The parts of an address that can hold a key: the sign-in in it, the steps of its path and what it asks for. The host stays readable. */
function addressParts(address) {
  if (!URL.canParse(address ?? '')) return [];
  const url = new URL(address);
  // A step that is one plain word ("connect") is part of the address of a service, and such words stand in any message.
  const steps = url.pathname.split('/').filter(step => !/^[a-z]{1,15}$/.test(step));
  const asked = url.search.slice(1).split('&').map(pair => pair.slice(pair.indexOf('=') + 1));
  return [url.username, url.password, ...steps, ...asked, ...asked.map(part => part.replaceAll('+', ' '))].flatMap(part => [part, decoded(part)]);
}

/**
 * Everything Melo gave this server that may be secret, whole and in the parts a server repeats by themselves: one line
 * of a value of several, what follows a name (`--key=…`, `Bearer …`, `X-Key: …`), a single word that looks like a key.
 */
function given(config) {
  const found = new Set(), add = part => { if (part.trim().length >= SHORTEST_SECRET) found.add(part.trim()); };
  const values = [...Object.values(config?.env || {}), ...(config?.inheritEnv || []).map(name => process.env[name]), ...Object.values(config?.headers || {}),
    // The name of an option is no secret, and says what the program did not like.
    ...(config?.args || []).filter(argument => !/^--?[a-z][a-z-]*$/.test(argument))].map(oneLineEnd);
  for (const value of values) {
    for (const part of [value, ...value.split('\n')]) {
      add(part);
      add(part.trim().replace(/^-*[\w-]+\s*[=:\s]\s*/, ''));
      const words = part.split(/[\s=:;,&"']+/).filter(Boolean);
      words.forEach((word, index) => { if (/\d/.test(word) || index === words.length - 1) add(word); });
    }
    for (const address of value.match(/[a-z][a-z\d+.-]*:\/\/[^\s"']+/gi) || []) addressParts(address).forEach(add);
  }
  addressParts(config?.url).forEach(add);
  return found;
}

/**
 * Text from a server without what Melo gave it. Every place of every value is found first and taken out afterwards,
 * so values that begin alike or overlap leave nothing of each other. It takes the whole text: a value that was cut
 * is not recognized any more, so shortening comes after this.
 */
export function withoutGiven(text, config) {
  const whole = oneLineEnd(text), hidden = new Uint8Array(whole.length);
  for (const value of given(config)) for (let at = whole.indexOf(value); at >= 0; at = whole.indexOf(value, at + 1)) hidden.fill(1, at, at + value.length);
  let shown = '';
  for (let at = 0; at < whole.length;) {
    let end = at + 1;
    while (end < whole.length && hidden[end] === hidden[at]) end++;
    shown += hidden[at] ? HIDDEN : whole.slice(at, end);
    at = end;
  }
  return redactSecretsInText(shown);
}

/** `{ kind, status?, detail }`. `printed` is the last output of a local program. */
export function connectionProblem(error, config, printed = '') {
  const kind = kindOf(error, config);
  if (kind === 'sign-in') return null; // the page asks for the sign-in instead
  const status = [...chain(error)].find(row => row instanceof SdkHttpError)?.status;
  const lines = withoutGiven(printed, config).split('\n').map(line => line.trimEnd()).filter(Boolean).slice(-SHOWN_LINES);
  const detail = (lines.length ? lines.join('\n') : withoutGiven([...chain(error)].at(-1)?.message || error || '', config)).slice(-SHOWN_CHARS);
  return { kind, ...(status ? { status } : {}), ...(detail ? { detail } : {}) };
}
