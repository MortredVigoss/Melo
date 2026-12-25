import { basename } from 'node:path';

// Splits a command into the words it may read and the files it only writes.
// A file counts as only written where the shell itself, or `tee`, sends output
// to it. Anything this does not fully understand answers null, and the caller
// then treats every word as read: an expansion, a pattern, a nested command, or
// a program that takes commands from its input or its arguments.
const TAKES_COMMANDS = new Set(['eval', 'trap', 'xargs', 'parallel']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'fish']);
const PLAIN = String.raw`(?:'[^']*'|"(?:[^"$\x60\\]|\\[^"$\x60\\\n])*"|[^\s'"\x60$\\;|&<>()*?\[\]{}~#!])+`;
const TOKEN = new RegExp([
  String.raw`(?<space>[^\S\n]+)`,
  String.raw`\d*>&(?:\d+|-)(?![^\s;|&])`,
  String.raw`(?:\d+|&)?>>?[^\S\n]*(?<output>${PLAIN})`,
  String.raw`\d*<[^\S\n]*(?<input>${PLAIN})`,
  String.raw`(?<end>&&|\|\|?|;|&|\n)`,
  String.raw`(?<word>${PLAIN})`,
].join('|'), 'uy');

const unquoted = text => text.replace(/'([^']*)'|"([^"]*)"/gu, '$1$2');

/** `{ reads, enters, writes }`, words without their quotes, or null. `enters` are folders that are only made or changed into. */
export function commandRoles(command) {
  const steps = [{ words: [], piped: false }], reads = [], enters = [], writes = [];
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < command.length) {
    const token = TOKEN.exec(command)?.groups;
    if (!token) return null;
    if (token.word) steps.at(-1).words.push(unquoted(token.word));
    else if (token.end) steps.push({ words: [], piped: token.end === '|' });
    else if (token.output) writes.push(unquoted(token.output));
    else if (token.input) reads.push(unquoted(token.input));
  }
  for (const { words, piped } of steps) {
    const programs = words.map(word => basename(word));
    if (programs.some(name => TAKES_COMMANDS.has(name)) || piped && programs.some(name => SHELLS.has(name))) return null;
    const [program, ...rest] = words;
    if (program === 'tee') for (const word of rest) (word.startsWith('-') ? reads : writes).push(word);
    else if (program === 'cd' || program === 'mkdir') enters.push(...rest);
    else reads.push(...words);
  }
  return { reads, enters, writes };
}
