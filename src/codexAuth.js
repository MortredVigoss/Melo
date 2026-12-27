import { AsyncLocalStorage } from 'node:async_hooks';
import { access, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { execFile as execFileCallback } from './runtime/childProcess.js';
import { constants } from 'node:fs';
import { promisify } from 'node:util';

const execFile = promisify(execFileCallback);
const CREDENTIAL_CACHE_TTL_MS = 60_000;
const NEGATIVE_CREDENTIAL_CACHE_TTL_MS = 5_000;
const MIN_TOKEN_VALIDITY_MS = 5 * 60_000;
// Codex CLI candidates, first one that actually starts wins. The Codex
// desktop app has been merged into ChatGPT.app, which bundles the CLI under
// Contents/Resources/codex-cli (kept current by the app); the old Codex.app
// paths stay as a fallback for machines that have not updated. An npm global
// `codex` launcher can lose its native binary and still be "executable"
// (2026-10-19: spawn ENOENT), so every candidate must answer --version.
export function codexExecutableCandidates(env = process.env, home = homedir()) {
  return [
    env.MELO_CODEX_PATH,
    env.CODEX_CLI_PATH,
    env.CODEX_BIN,
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
    join(home, 'Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex'),
    '/Applications/Codex.app/Contents/Resources/codex-cli/bin/codex',
    '/Applications/Codex.app/Contents/Resources/codex',
    '/usr/local/bin/codex',
    '/opt/homebrew/bin/codex',
    'codex',
  ];
}
let cachedCredential = null;
let cachedCredentialResolvedAt = 0;

function escapeForAppleScript(value) {
  return String(value || '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"');
}

function getCodexHome() {
  return process.env.CODEX_HOME || join(homedir(), '.codex');
}

export function getCodexAuthPath() {
  return join(getCodexHome(), 'auth.json');
}

function decodeJwtPayload(token) {
  if (!token || typeof token !== 'string') {
    return null;
  }

  const parts = token.split('.');
  if (parts.length < 2) {
    return null;
  }

  try {
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

function isExpired(expiresAt) {
  return typeof expiresAt === 'number' && Number.isFinite(expiresAt) && expiresAt <= Date.now();
}

async function readCodexAuthFile() {
  try {
    const raw = await readFile(getCodexAuthPath(), 'utf8');
    return JSON.parse(raw);
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'ENOENT') {
      return null;
    }

    throw new Error(`Failed to read Codex auth file: ${error.message}`);
  }
}

function canUseCachedCredential(now = Date.now()) {
  if (!cachedCredential) {
    return false;
  }

  const ttlMs = cachedCredential.loggedIn
    ? CREDENTIAL_CACHE_TTL_MS
    : NEGATIVE_CREDENTIAL_CACHE_TTL_MS;
  if (now - cachedCredentialResolvedAt > ttlMs) {
    return false;
  }

  if (
    typeof cachedCredential.expiresAt === 'number' &&
    Number.isFinite(cachedCredential.expiresAt) &&
    cachedCredential.expiresAt - now <= MIN_TOKEN_VALIDITY_MS
  ) {
    return false;
  }

  return true;
}

function cacheResolvedCredential(credential) {
  cachedCredential = credential;
  cachedCredentialResolvedAt = Date.now();
  return credential;
}

export function invalidateCodexCredentialCache() {
  cachedCredential = null;
  cachedCredentialResolvedAt = 0;
}

function resolveAuthStateShape({
  source,
  authPath,
  authMode,
  accessToken,
  accountId,
  email,
  plan,
  expiresAt,
}) {
  const expired = isExpired(expiresAt);
  return {
    source,
    loggedIn: Boolean(accessToken) && !expired,
    authMode: authMode || null,
    email: email || null,
    plan: plan || null,
    accountId: accountId || null,
    expiresAt: expiresAt || null,
    expired,
    authPath,
    accessToken: accessToken || null,
  };
}

function resolveCodexFileCredential(authFile) {
  const accessToken = authFile?.tokens?.access_token || null;
  const payload = decodeJwtPayload(accessToken);
  const auth = payload?.['https://api.openai.com/auth'] || {};
  const profile = payload?.['https://api.openai.com/profile'] || {};
  const expiresAt = payload?.exp ? payload.exp * 1000 : null;

  return resolveAuthStateShape({
    source: 'codex',
    authPath: getCodexAuthPath(),
    authMode: authFile?.auth_mode || null,
    accessToken,
    accountId: auth.chatgpt_account_id || authFile?.tokens?.account_id || null,
    email: profile.email || null,
    plan: auth.chatgpt_plan_type || null,
    expiresAt,
  });
}

async function resolveBestCodexCredential() {
  if (canUseCachedCredential()) {
    return cachedCredential;
  }

  const codexAuthFile = await readCodexAuthFile();
  const codexCredential = resolveCodexFileCredential(codexAuthFile);
  if (codexCredential.loggedIn) {
    return cacheResolvedCredential(codexCredential);
  }

  return cacheResolvedCredential(codexCredential);
}

// The same receiver must handle the lead, its reviewer, delegated
// requests and any delivery fallback. Never cache credentials inside a
// resumed turn: the external login can change without Melo being told.
const recipient = new AsyncLocalStorage();
export const expectedCodexAccount = () => recipient.getStore();
export async function withCodexRecipient(work) {
  const previous = expectedCodexAccount();
  if (previous) return work(previous);
  const account = resolveCodexFileCredential(await readCodexAuthFile()).accountId;
  return recipient.run(account, () => work(account));
}
export async function getCodexCredential() {
  const expected = expectedCodexAccount();
  if (expected === undefined) return resolveBestCodexCredential();
  const current = resolveCodexFileCredential(await readCodexAuthFile());
  if (current.accountId !== expected)
    throw Object.assign(new Error('The account changed before the request was sent.'), {code:'CONTINUATION_CHANGED'});
  return current;
}

export async function getCodexAuthState() {
  const credential = await getCodexCredential();
  return {
    loggedIn: credential.loggedIn,
    authMode: credential.authMode,
    email: credential.email,
    plan: credential.plan,
    accountId: credential.accountId,
    expiresAt: credential.expiresAt,
    expired: credential.expired,
    authPath: credential.authPath,
    source: credential.source,
  };
}

async function codexStarts(executable, run = execFile) {
  try {
    await run(executable, ['--version'], { timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

export async function resolveCodexExecutable({ candidates = codexExecutableCandidates(), run = execFile, isExecutable } = {}) {
  const executable = isExecutable || (async path => {
    try { await access(path, constants.X_OK); return true; } catch { return false; }
  });
  for (const candidate of candidates) {
    const normalized = String(candidate || '').trim();
    if (!normalized) {
      continue;
    }

    let resolved = normalized;
    if (!normalized.includes('/')) {
      try {
        const { stdout } = await run('which', [normalized]);
        resolved = stdout
          .split(/\r?\n/)
          .map(line => line.trim())
          .find(Boolean) || '';
      } catch {
        continue;
      }
      if (!resolved) continue;
    }

    if (await executable(resolved) && await codexStarts(resolved, run)) {
      return resolved;
    }
  }

  return 'codex';
}

// Single-quote for /bin/sh (Terminal `do script`), so app paths with spaces work.
function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

export async function startCodexOAuthLogin() {
  const codexExecutable = await resolveCodexExecutable();
  invalidateCodexCredentialCache();

  if (process.platform !== 'darwin') {
    return {
      launched: false,
      authPath: getCodexAuthPath(),
      manualCommand: `${shellQuote(codexExecutable)} login --device-auth`,
      instructions:
        'Run this command in your terminal, complete the device-auth flow, and then refresh Melo.',
    };
  }

  const command = escapeForAppleScript(`${shellQuote(codexExecutable)} login --device-auth`);
  await execFile('osascript', [
    '-e',
    'tell application "Terminal"',
    '-e',
    'activate',
    '-e',
    `do script "${command}"`,
    '-e',
    'end tell',
  ]);
  invalidateCodexCredentialCache();

  return {
    launched: true,
    authPath: getCodexAuthPath(),
  };
}
