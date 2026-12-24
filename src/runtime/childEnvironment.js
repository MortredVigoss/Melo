// What a process started by Melo may read from Melo's own environment.
//
// Melo is often started from a shell that holds provider keys and access tokens.
// A command, a helper program or an external tool server used to get all of them.
//
//   childEnvironment()       commands and helper programs: everything except
//                            variables that look like secrets.
//   toolServerEnvironment()  external tool servers, which are third-party code:
//                            only the basic variables and the ones the server's
//                            own configuration declares or asks for by name.
//
// A variable that is needed is let through by its exact name: for commands in
// `config.childEnvironmentAllow` (Settings), for one server in its `inheritEnv`.
// src/runtime/childProcess.js applies childEnvironment() to every process that
// does not get an explicit environment.
import { readFileSync } from 'node:fs';
import { resolveRuntimePaths } from './paths.js';

// Names are compared word by word (`_`, other punctuation and camelCase separate
// words, a trailing number is dropped), so that a word which only contains one
// of these, as in a keyboard or a tokenizer setting, is not a secret.
const SECRET_WORDS = new Set(['KEY', 'KEYS', 'AUTHORIZATION', 'BEARER', 'JWT', 'PAT', 'PASS', 'CREDS', 'DSN', 'COOKIE', 'COOKIES']);
const SECRET_ENDINGS = /(?:TOKENS?|SECRETS?|PASSWORDS?|PASSWD|PASSPHRASES?|CREDENTIALS?|(?:API|ACCESS|PRIVATE|SECRET|SIGNING|ENCRYPTION)KEYS?)$/;
// Secret only at the end of a name: elsewhere they describe a socket, a mode or a directory.
const SECRET_LAST_WORDS = new Set(['AUTH', 'PWD', 'SESSION']);
const NOT_SECRET = new Set(['PWD', 'OLDPWD', 'DESKTOP_SESSION']);
// A password inside an address, whatever the variable is called.
const PASSWORD_IN_ADDRESS = /^[a-z][a-z0-9+.-]*:\/\/[^/\s:@]*:[^/\s@]+@/i;
// Without its proxy a child has no network at all, so these keep their address.
const PROXY = /^(?:HTTPS?|ALL|FTP|NO)_PROXY$/i;

export function looksSecret(name, value = '') {
  if (NOT_SECRET.has(name.toUpperCase()) || PROXY.test(name)) return false;
  if (PASSWORD_IN_ADDRESS.test(value)) return true;
  const words = name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase().split(/[^A-Z0-9]+/)
    .map(word => word.replace(/\d+$/, '')).filter(Boolean);
  return SECRET_LAST_WORDS.has(words.at(-1)) || words.some(word => SECRET_WORDS.has(word) || SECRET_ENDINGS.test(word));
}

/** A list, or a text separated by commas or spaces, as unique variable names. `invalid` holds the rest. */
export function parseVariableNames(value) {
  const entries = (Array.isArray(value) ? value : String(value ?? '').split(/[\s,，、;；]+/)).map(entry => String(entry ?? '').trim()).filter(Boolean);
  const valid = entry => entry.length <= 128 && /^[A-Za-z_][A-Za-z0-9_.()-]*$/.test(entry);
  return { names: [...new Set(entries.filter(valid))].slice(0, 100), invalid: entries.filter(entry => !valid(entry)) };
}

// Read when a process starts, so a change in the settings holds for the next one.
// An unreadable configuration lets nothing extra through.
function allowedVariables() {
  try { return parseVariableNames(JSON.parse(readFileSync(resolveRuntimePaths().configPath, 'utf8')).childEnvironmentAllow || []).names; }
  catch { return []; }
}

/** Melo's environment without its secrets, plus `extra`. */
export function childEnvironment(extra = {}, { env = process.env, allow = allowedVariables() } = {}) {
  return { ...Object.fromEntries(Object.entries(env).filter(([name, value]) => allow.includes(name) || !looksSecret(name, value))), ...extra };
}

// Who and where the user is, the display, the network and the package manager:
// what a program needs to start, and nothing about what else this machine runs.
const BASIC = new Set([
  'HOME', 'USER', 'LOGNAME', 'USERNAME', 'PATH', 'SHELL', 'TERM', 'TMPDIR', 'TMP', 'TEMP', 'TZ', 'LANG', 'LANGUAGE',
  'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'DBUS_SESSION_BUS_ADDRESS',
  'NODE_EXTRA_CA_CERTS', 'NODE_USE_ENV_PROXY', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE',
  'APPDATA', 'LOCALAPPDATA', 'COMSPEC', 'HOMEDRIVE', 'HOMEPATH', 'PATHEXT', 'PROCESSOR_ARCHITECTURE', 'PROGRAMDATA', 'PROGRAMFILES',
  'PROGRAMFILES(X86)', 'PROGRAMW6432', 'SYSTEMDRIVE', 'SYSTEMROOT', 'USERPROFILE', 'WINDIR',
]);
const BASIC_GROUP = /^(?:LC_|XDG_|NPM_CONFIG_)/;
const isBasic = (name, value) => {
  const upper = name.toUpperCase();
  return PROXY.test(name) || ((BASIC.has(upper) || BASIC_GROUP.test(upper)) && !looksSecret(name, value));
};

/** `declared` are the values in the server's configuration, `inherit` the names it takes over from Melo. */
export function toolServerEnvironment({ declared = {}, inherit = [], env = process.env } = {}) {
  const { names } = parseVariableNames(inherit);
  return { ...Object.fromEntries(Object.entries(env).filter(([name, value]) => names.includes(name) || isBasic(name, value))), ...declared };
}

/**
 * The variables Melo has, the child did not get, and `text` talks about: the
 * likely reason when a program complains. Only names; a value is never returned.
 */
export function withheldVariablesIn(text, given, env = process.env) {
  if (!text) return [];
  const words = new Set(String(text).match(/[A-Za-z_][A-Za-z0-9_]*/g));
  return Object.keys(env).filter(name => !Object.hasOwn(given, name) && words.has(name) && (name.includes('_') || looksSecret(name, env[name]))).slice(0, 10);
}
