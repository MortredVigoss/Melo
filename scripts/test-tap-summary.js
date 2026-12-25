// Compact view of a `node --test` TAP log (2026-10-24 test-cost work). Pure:
// no IO. The daily runner feeds the JS stage log through here so an agent reads
// counts, failing names and one error line instead of thousands of passing
// assertions, and so a load-only failure can be told from a real one.
//
// A failure is "timeout class" when Node reports testTimeoutFailure, when the
// error text names a timeout, or when the rejection fired from a timer in the
// test itself (the browser tests' 15 s server-startup guard rejects that way
// with an empty error). Cancellations caused by a timed-out parent are derived,
// not failures of their own. Nothing here changes a verdict: the runner only
// uses the classification to decide whether one isolated rerun is allowed.
const TIMEOUT_TEXT = /timed out|timeout|ETIMEDOUT|TimeoutError|startup/i;

const VALUE_CHARS = 120;

// What an assertion compared, on one line: from the diff in its message, or else from the two values Node
// prints. assert.ok(x) compares nothing worth printing: its values are always true and false.
function comparedValues(fields, error) {
  if (!fields.operator || /^'==?'$/.test(fields.operator.inline)) return '';
  const diff = error.slice(error.findIndex(line => /^\+ actual - expected/.test(line)) + 1);
  const side = sign => diff.filter(line => line.startsWith(sign + ' ')).map(line => line.slice(2).trim()).join(' ');
  const scalar = name => fields[name] && !fields[name].block.length ? fields[name].inline : '';
  const [actual, expected] = diff.length < error.length ? [side('+'), side('-')] : [scalar('actual'), scalar('expected')];
  // Long values that start alike are shown from just before the first difference.
  let same = 0;
  while (same < Math.min(actual.length, expected.length) && actual[same] === expected[same]) same++;
  const from = Math.max(actual.length, expected.length) > VALUE_CHARS && same > 40 ? same - 20 : 0;
  const clip = value => (from ? '…' : '') + value.slice(from, from + VALUE_CHARS) + (value.length > from + VALUE_CHARS ? '…' : '');
  return [expected && `expected ${clip(expected)}`, actual && `actual ${clip(actual)}`].filter(Boolean).join(', ');
}

export function parseTapSummary(text = '') {
  const lines = String(text || '').split(/\r?\n/);
  const counts = { tests: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0 };
  const failures = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const count = line.match(/^# (tests|pass|fail|cancelled|skipped|todo) (\d+)$/);
    if (count) { counts[count[1]] = Number(count[2]); continue; }
    const failed = line.match(/^(\s*)not ok \d+ - (.*)$/);
    if (!failed) continue;
    const indent = failed[1].length;
    const failure = { name: failed[2].trim(), file: '', line: null, failureType: '', error: '', stack: '', values: '', nested: indent > 0 };
    // The YAML block follows until the closing `...`. Its keys share one indentation; a value of several
    // lines is indented further, so a word in the text of an error is never taken for a key.
    const fields = {};
    if (/^\s*---\s*$/.test(lines[i + 1] || '')) {
      const base = lines[i + 1].search(/\S/);
      let field = null;
      for (let j = i + 2; j < lines.length && !(lines[j].trim() === '...' && lines[j].search(/\S/) === base); j++) {
        const own = lines[j].slice(0, base).trim() === '' && lines[j].slice(base).match(/^(\w+):(?: (.*))?$/);
        if (own) field = fields[own[1]] = { inline: own[2] || '', block: [] };
        else field?.block.push(lines[j].slice(base + 2));
      }
    }
    const inline = name => fields[name]?.inline.match(/^(['"])(.*)\1$/)?.[2] ?? '';
    const block = name => /^\|-?$/.test(fields[name]?.inline) ? fields[name].block : [];
    const location = inline('location').match(/^(.+):(\d+):\d+$/);
    if (location) { failure.file = location[1]; failure.line = Number(location[2]); }
    failure.failureType = inline('failureType');
    failure.error = (inline('error') || block('error').find(line => line.trim()) || '').trim();
    failure.stack = (block('stack')[0] || '').trim();
    failure.values = comparedValues(fields, block('error'));
    if (!failure.file && /\.test\.js$/.test(failure.name)) failure.file = failure.name;
    failures.push(failure);
  }
  return { ...counts, failures };
}

export function isTimeoutClass(failure) {
  if (!failure) return false;
  if (failure.failureType === 'testTimeoutFailure') return true;
  if (failure.failureType === 'cancelledByParent') return false;
  if (TIMEOUT_TEXT.test(failure.error || '')) return true;
  return /^Timeout\.<anonymous>/.test(failure.stack || '');
}

// Files to rerun in isolation, or null when any failure is a real one.
// `root` turns the absolute `location:` paths back into repository paths.
export function isolatedRerunFiles(summary, root = '') {
  const real = summary.failures.filter(failure => failure.failureType !== 'cancelledByParent');
  if (!real.length || !real.every(isTimeoutClass)) return null;
  const prefix = root ? String(root).replace(/\/+$/, '') + '/' : '';
  const files = new Set();
  for (const failure of summary.failures) {
    const file = failure.file.startsWith(prefix) && prefix ? failure.file.slice(prefix.length) : failure.file;
    if (/\.test\.js$/.test(file)) files.add(file);
  }
  return files.size ? [...files].sort() : null;
}

// One line per failure for the terminal and summary.json.
export function describeFailures(summary, root = '', limit = 12) {
  const prefix = root ? String(root).replace(/\/+$/, '') + '/' : '';
  return summary.failures.slice(0, limit).map(failure => {
    const file = prefix && failure.file.startsWith(prefix) ? failure.file.slice(prefix.length) : failure.file;
    const where = file ? ` [${file}${failure.line ? ':' + failure.line : ''}]` : '';
    const kind = failure.failureType === 'cancelledByParent' ? 'cancelled' : isTimeoutClass(failure) ? 'timeout' : 'failed';
    return `${kind}${where} ${failure.name}${failure.error ? ' — ' + failure.error.slice(0, 160) : ''}${failure.values ? ` (${failure.values})` : ''}`;
  });
}
