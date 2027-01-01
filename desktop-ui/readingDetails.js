// A temporary file or source preview borrows the workspace inspector's track.
// Closing the preview reveals the same inspector, with its editor still mounted.
export function dismissReadingPreviews() {
  let released = false;
  for (const panel of document.querySelectorAll('.reading-shell .change-host[popover]')) {
    if (!panel.hidePopover || !panel.matches(':popover-open')) continue;
    panel.hidePopover();
    panel.closest('.file-record').open = false;
    released = true;
  }
  const drawer = document.querySelector('.citation-drawer.is-open');
  if (drawer) {
    drawer.classList.remove('is-open');
    drawer.setAttribute('aria-hidden', 'true');
    released = true;
  }
  return released;
}
