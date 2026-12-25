import { t } from './i18n.js';

const documents = new WeakMap();
function stateFor(doc) {
  if (!documents.has(doc)) documents.set(doc, { scope: 'page', root: doc.body, notices: new Map(), timer: null, kept: [] });
  return documents.get(doc);
}
function noticeNode(doc, { level, text }, dismiss, toast = false) {
  const node = doc.createElement('div');
  node.className = toast ? 'flash-toast ui-notice' : 'ui-notice';
  node.dataset.level = level;
  node.setAttribute('role', level === 'error' ? 'alert' : 'status');
  node.setAttribute('aria-live', level === 'error' ? 'assertive' : 'polite');
  const content = doc.createElement('span');
  content.textContent = String(text ?? '');
  const close = doc.createElement('button');
  close.type = 'button'; close.className = 'button-ghost';
  close.textContent = t('关闭提示');
  close.onclick = dismiss;
  node.append(content, close);
  return node;
}
// Everything that shows by itself for a while shares one corner under the top
// bar, one below the other. It never lies over the message input.
export function noticeCorner(doc = document) {
  let corner = doc.querySelector('.notice-corner');
  if (!corner) { corner = doc.createElement('div'); corner.className = 'notice-corner'; doc.body.append(corner); }
  return corner;
}
// Reattach persistent page feedback after a normal render; other pages keep
// their own notices until dismissed. Live execution/voice status is separate.
export function renderNotifications(root, { scope = 'page' } = {}) {
  if (!root) return;
  const doc = root.ownerDocument, state = stateFor(doc);
  state.root = root; state.scope = scope;
  root.querySelector('[data-page-notice]')?.remove();
  const notice = state.notices.get(scope);
  if (!notice) return;
  const dismiss = () => { state.notices.delete(scope); renderNotifications(state.root, { scope: state.scope }); };
  const node = noticeNode(doc, notice, dismiss);
  node.dataset.pageNotice = scope;
  (root.querySelector('.content-shell') || root).prepend(node);
}
// Things that happened by themselves, a few at a time. Each one gets its own full
// reading time, which counts only while the user is at this window.
const KEPT_AT_ONCE = 4, KEPT_MS = 8000;
const userAway = doc => doc.hidden || !doc.hasFocus();
function showKept(doc, state) {
  let stack = doc.querySelector('.kept-notices');
  if (!state.kept.length) { stack?.remove(); return; }
  if (!stack) { stack = doc.createElement('div'); stack.className = 'kept-notices'; noticeCorner(doc).append(stack); }
  for (const entry of state.kept.slice(0, KEPT_AT_ONCE)) {
    if (entry.node) continue;
    const leave = () => {
      clearTimeout(entry.timer);
      entry.node.remove();
      state.kept = state.kept.filter(item => item !== entry);
      showKept(doc, state);
    };
    entry.read = () => {
      clearTimeout(entry.timer);
      entry.timer = userAway(doc) ? null : setTimeout(() => { entry.timer = null; if (userAway(doc)) entry.read(); else leave(); }, KEPT_MS);
      entry.timer?.unref?.();
    };
    entry.node = noticeNode(doc, entry.notice, leave, true);
    stack.append(entry.node);
    entry.read();
  }
}
function keepNotice(doc, state, notice) {
  if (!state.watching) {
    state.watching = true;
    const back = () => { for (const entry of state.kept) if (entry.node && !entry.timer) entry.read(); };
    doc.addEventListener('visibilitychange', back);
    doc.defaultView?.addEventListener('focus', back);
  }
  state.kept.push({ notice, node: null, timer: null });
  showKept(doc, state);
}
// Errors persist in the page. Success/info use one timed toast. Callers may
// additionally request an error toast when the originating surface is hidden.
// `keep`: does not take the place of another toast, and none takes its place.
export function notify({ level = 'info', text, scope, toast = level !== 'error', keep = false } = {}) {
  if (typeof document === 'undefined') return;
  const doc = document, state = stateFor(doc), key = scope || state.scope;
  const notice = { level, text };
  if (level === 'error') state.notices.set(key, notice);
  else if (level === 'success') state.notices.delete(key);
  renderNotifications(state.root, { scope: state.scope });
  if (!toast) return;
  if (keep) { keepNotice(doc, state, notice); return; }
  clearTimeout(state.timer);
  doc.querySelector('#flash-toast')?.remove();
  const node = noticeNode(doc, notice, () => node.remove(), true);
  node.id = 'flash-toast'; noticeCorner(doc).append(node);
  // Persistent errors stay in the page after the optional toast expires.
  state.timer = setTimeout(() => node.remove(), 3000);
  state.timer.unref?.();
}

let pendingDialog = null;
export function requestText({ title, confirmOnly=false, description='', value='', validate=()=>'', confirmLabel=t('添加链接') }) {
  pendingDialog?.();
  return new Promise(resolve => {
    const previous = document.activeElement;
    const dialog = document.createElement('dialog');
    dialog.className = 'input-dialog';
    const form = document.createElement('form');
    const heading = document.createElement('h2');
    heading.id = 'input-dialog-title'; heading.textContent = title;
    dialog.setAttribute('aria-labelledby', heading.id);
    const input = document.createElement('input');
    input.className = 'config-input'; input.value = value; input.autocomplete = 'off';
    input.setAttribute('aria-label', title);
    const status = document.createElement('p');
    status.id = 'input-dialog-error'; status.setAttribute('role','status');
    status.setAttribute('aria-live','polite'); input.setAttribute('aria-describedby',status.id);
    const actions = document.createElement('div'); actions.className = 'inline-actions';
    const submit = document.createElement('button');
    submit.type = 'submit'; submit.className = 'button-primary'; submit.textContent = confirmLabel;
    const cancel = document.createElement('button');
    cancel.type = 'button'; cancel.className = 'button-secondary'; cancel.textContent = t('取消');
    let settled = false;
    const finish = result => {
      if (settled) return; settled = true; pendingDialog = null;
      dialog.remove(); if (previous?.isConnected) previous.focus(); resolve(result);
    };
    pendingDialog = () => finish(null);
    cancel.onclick = () => finish(null);
    dialog.addEventListener('cancel', event => { event.preventDefault(); finish(null); });
    dialog.addEventListener('close', () => finish(null));
    form.addEventListener('submit', event => {
      event.preventDefault();
      const error = validate(input.value);
      status.textContent = error;
      if (error) { input.setAttribute('aria-invalid','true'); input.focus(); return; }
      finish(input.value);
    });
    input.addEventListener('input', () => { status.textContent = ''; input.removeAttribute('aria-invalid'); });
    actions.append(submit,cancel);
    if (confirmOnly) {
      const detail = document.createElement('p');
      detail.id = 'input-dialog-description';
      detail.textContent = description;
      dialog.setAttribute('aria-describedby', detail.id);
      form.append(heading,detail,actions);
    } else form.append(heading,input,status,actions);
    dialog.append(form); document.body.append(dialog); dialog.showModal();
    if (confirmOnly) cancel.focus();
    else { input.focus(); input.select(); }
  });
}
