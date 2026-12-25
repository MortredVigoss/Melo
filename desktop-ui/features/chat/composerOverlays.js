import { placePopover } from '../../popoverPlacement.js';
import { setImageOptionsOpen, syncImageOptions } from '../../imageControls.js';

const owners = new WeakMap();

// These menus remain children of their original controls/forms. The top layer
// changes only painting/hit testing, so existing delegated events and drafts
// keep their owner even when the reading surface clips its content.
export function installComposerOverlays(doc = globalThis.document) {
  if (!doc?.defaultView) return { sync() {} };
  if (owners.has(doc)) return owners.get(doc);
  const win = doc.defaultView, active = new Map();
  let scheduled = false;
  // The suggestions for what is being typed belong to the whole input, and the
  // input keeps the keyboard.
  const typing = panel => panel.matches('.slash-palette');
  const position = (panel, anchor) => placePopover(panel, anchor, { fill: typing(panel) });
  const hide = panel => {
    if (panel.isConnected && panel.matches(':popover-open')) panel.hidePopover();
    active.delete(panel);
  };
  const layout = () => {
    scheduled = false;
    for (const [panel, { anchor, details }] of active) {
      if (panel.hidden || !panel.isConnected || !anchor.isConnected || panel.parentElement.closest('details:not([open])') || (details && !details.open)) hide(panel);
      else position(panel, anchor);
    }
  };
  const schedule = () => {
    if (!scheduled && active.size) { scheduled = true; win.requestAnimationFrame(layout); }
  };
  const observer = win.ResizeObserver ? new win.ResizeObserver(schedule) : null;
  const sync = () => {
    syncImageOptions(doc);
    layout();
    observer?.disconnect();
    if (doc.querySelector('.palette-backdrop,.tool-permission-backdrop,dialog[open],#execution-war-room:not([hidden])')) {
      for (const panel of active.keys()) hide(panel);
      return;
    }
    const selectors = [
      ['.reading-menu[open] > .reading-options', panel => panel.parentElement.querySelector('summary')],
      ['.conversation-context[open] > .conversation-context-menu', panel => panel.parentElement.querySelector('summary')],
      ['.image-task-fields', panel => panel.closest('.composer-tools')?.querySelector('summary') || panel.parentElement.querySelector('[data-action="image-task-toggle"]')],
      ['.composer-attachment-menu', panel => panel.parentElement.querySelector('[data-action="toggle-composer-attachment-menu"]')],
      ['.tts-voice-panel', panel => panel.parentElement.querySelector('button')],
      ['.slash-palette', panel => panel.closest('.composer-card')],
      ['.language-switcher[open] > .language-menu', panel => panel.parentElement.querySelector('summary')],
    ];
    for (const [selector, getAnchor] of selectors) for (const panel of doc.querySelectorAll(selector)) {
      const anchor = getAnchor(panel);
      if (panel.hidden || panel.parentElement.closest('details:not([open])')) continue;
      if (!anchor || typeof panel.showPopover !== 'function') continue;
      panel.classList.add('composer-overlay');
      panel.setAttribute('popover', 'manual');
      if (!panel.matches(':popover-open')) panel.showPopover();
      const details = panel.matches('.image-task-fields') ? null : panel.parentElement.closest('.conversation-context,.reading-menu,.language-switcher');
      active.set(panel, { anchor, details });
      position(panel, anchor);
      observer?.observe(panel); observer?.observe(anchor);
    }
  };
  doc.addEventListener('melo:reveal-image-draft', sync);
  doc.addEventListener('toggle', event => {
    if (event.target.matches?.('.reading-menu,.conversation-context,.language-switcher')) {
      if (!event.target.open) {
        if (event.target.matches('.composer-tools')) setImageOptionsOpen(false, doc);
        for (const child of event.target.querySelectorAll('details[open]')) child.open = false;
      }
      sync();
    }
  }, true);
  doc.addEventListener('pointerdown', event => {
    if (event.target.closest?.('[data-execution-action=toggle]')) {
      for (const panel of active.keys()) hide(panel);
      return;
    }
    for (const [panel, { details, anchor }] of active) {
      if (details && !panel.contains(event.target) && !anchor.contains(event.target)) {
        details.open = false; hide(panel);
      }
    }
  }, true);
  doc.addEventListener('keydown', event => {
    const last = event.key === 'Escape' && [...active].filter(([panel]) => !typing(panel)).at(-1);
    if (!last) return;
    const [panel, { details, anchor }] = last;
    if (!panel.isConnected) { hide(panel); return; }
    event.preventDefault(); event.stopPropagation();
    if (details) { details.open = false; hide(panel); }
    else if (panel.matches('.image-task-fields')) {
      setImageOptionsOpen(false, doc);
      hide(panel);
      panel.parentElement.querySelector('[data-action=image-task-toggle]')?.focus({ preventScroll: true });
      return;
    }
    else anchor.click(); // Use the existing owner to close rendered menus.
    if (anchor.isConnected) anchor.focus({ preventScroll: true });
  }, true);
  doc.addEventListener('click', event => {
    const menu = event.target.closest?.('.chat-more');
    if (menu && event.target.closest('button')) menu.open = false;
  }, true);
  win.addEventListener('resize', schedule);
  doc.addEventListener('scroll', schedule, true);
  const result = { sync };
  owners.set(doc, result);
  return result;
}
