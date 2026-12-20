// Versioned development aid. The host loads the exact Git blob inside an
// offline worker and uses its short diagnostic as untrusted input only.
export function guide({ goal, source }) {
  const asynchronous = /\b(await|async)\b/.test(source);
  return [
    'Preserve normal inputs. Compare each output against the given contract.',
    asynchronous ? 'Check state after each asynchronous operation.' : '',
    goal.length ? 'Verify both valid and invalid inputs.' : '',
  ].filter(Boolean).join(' ');
}
