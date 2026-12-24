// The only place in src/ that imports node:child_process.
//
// Node hands the whole environment of this process to a child unless `env` is
// given. Here the default is childEnvironment(), so a new call cannot pass
// Melo's keys on by leaving `env` out. An explicit `env` is used as it is.
import * as native from 'node:child_process';
import { promisify } from 'node:util';
import { childEnvironment } from './childEnvironment.js';

const guarded = options => ({ ...options, env: options?.env || childEnvironment() });
// `args` may be left out, as in Node.
const split = (args, options) => Array.isArray(args) ? [args, options] : [[], args ?? options];

export function spawn(file, args, options) {
  const [list, rest] = split(args, options);
  return native.spawn(file, list, guarded(rest));
}

export function execFileSync(file, args, options) {
  const [list, rest] = split(args, options);
  return native.execFileSync(file, list, guarded(rest));
}

export function execFile(file, ...rest) {
  const callback = typeof rest.at(-1) === 'function' ? rest.pop() : undefined;
  const [list, options] = split(...rest);
  return native.execFile(file, list, guarded(options), callback);
}
// promisify(execFile) resolves to { stdout, stderr } and carries `child`, as Node's own does.
const execFileAsync = promisify(native.execFile);
execFile[promisify.custom] = (file, args, options) => {
  const [list, rest] = split(args, options);
  return execFileAsync(file, list, guarded(rest));
};
