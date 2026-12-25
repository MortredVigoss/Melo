import { escapeHtml } from './i18n.js';

// One setting, one row: its name and explanations on the left, its control on
// the right. The control is named by the name alone and described by the
// explanations, so a screen reader does not run them together. `control` gets
// those attributes and returns the markup. Every text arrives translated and is
// escaped here. A note is a text, or { text, attributes } when code or a test
// has to find it. `spoken` replaces the name for a screen reader.
export function settingRow({ id, label, notes = [], control, tag = 'label', spoken = '' }) {
  const name = `setting-${escapeHtml(id)}`, shown = notes.filter(Boolean);
  const attributes = (spoken ? `aria-label="${escapeHtml(spoken)}"` : `aria-labelledby="${name}"`) + (shown.length ? ` aria-describedby="${name}-note"` : '');
  return `<${tag} class="setting-row"><span class="setting-row-text"><span class="setting-row-name" id="${name}">${escapeHtml(label)}</span>${
    shown.length ? `<span class="setting-row-notes" id="${name}-note">${shown.map(note => `<small ${note.attributes || ''}>${escapeHtml(note.text ?? note)}</small>`).join('')}</span>` : ''
  }</span>${control ? control(attributes) : ''}</${tag}>`;
}

// "Name (explanation)", in any interface language: what stands in the closing
// brackets is the explanation.
export function nameAndNote(text) {
  const [, label, note] = /^(.+?)\s*[（(]([^（()）]+)[）)]$/u.exec(text) || [];
  return label ? { label, notes: [note] } : { label: text, notes: [] };
}
