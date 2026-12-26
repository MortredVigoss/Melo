import { SdkErrorCode, SdkHttpError } from '@modelcontextprotocol/client';
import { redactSecretsInText } from '../tools/secretRedaction.js';

// Why a server is not connected, for the settings page: a `kind` the page has words for, and what the server or
// the system itself said. That text comes from outside, so whatever Melo gave the server is taken out of it.
const SHOWN_LINES = 4, SHOWN_CHARS = 400, SHORTEST_SECRET = 6;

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

const given = config => [...Object.values(config?.env || {}), ...Object.values(config?.headers || {}).flatMap(value => [value, String(value).replace(/^\S+\s+/, '')]),
  ...(config?.inheritEnv || []).map(name => process.env[name])].map(value => String(value ?? '')).filter(value => value.length >= SHORTEST_SECRET);

/** `{ kind, status?, detail }`. `printed` is the last output of a local program. */
export function connectionProblem(error, config, printed = '') {
  const kind = kindOf(error, config);
  if (kind === 'sign-in') return null; // the page asks for the sign-in instead
  const status = [...chain(error)].find(row => row instanceof SdkHttpError)?.status;
  const lines = String(printed).split(/\r?\n/).map(line => line.trimEnd()).filter(Boolean).slice(-SHOWN_LINES);
  let detail = (lines.length ? lines.join('\n') : String([...chain(error)].at(-1)?.message || error || ''));
  for (const secret of given(config)) detail = detail.replaceAll(secret, '[redacted]');
  detail = redactSecretsInText(detail).slice(-SHOWN_CHARS);
  return { kind, ...(status ? { status } : {}), ...(detail ? { detail } : {}) };
}
