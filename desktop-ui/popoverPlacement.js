// Where a menu opens. Every menu that floats above the page goes through here.
const EDGE = 16, GAP = 12;
const clamp = (value, low, high) => Math.max(low, Math.min(high, value));

/**
 * The menu lines up with the outer edge of its control (left edge in the left
 * half of `area`, right edge in the right half) and grows towards the middle.
 * It opens above when there is room, else below, stays inside `area` when it
 * fits there, and never leaves the window.
 */
export function popoverPosition(anchor, panel, viewport, area = null) {
  const whole = { left: 0, right: viewport.width };
  const own = area ? { left: Math.max(0, area.left), right: Math.min(viewport.width, area.right) } : whole;
  const span = own.right - own.left >= panel.width + 2 * EDGE ? own : whole;
  const left = anchor.left + anchor.right < own.left + own.right ? anchor.left : anchor.right - panel.width;
  const above = anchor.top - panel.height - GAP;
  return {
    left: clamp(left, span.left + EDGE, span.right - panel.width - EDGE),
    top: clamp(above >= EDGE ? above : anchor.bottom + GAP, EDGE, viewport.height - panel.height - EDGE),
  };
}

/** Puts an open menu at its control. `fill`: as wide as the control. */
export function placePopover(panel, anchor, { fill = false } = {}) {
  const win = anchor.ownerDocument.defaultView, box = anchor.getBoundingClientRect();
  if (fill) panel.style.width = `${box.width}px`;
  const point = popoverPosition(box, { width: panel.offsetWidth, height: panel.offsetHeight },
    { width: win.innerWidth, height: win.innerHeight },
    // A menu of the work surface leaves the sidebar free.
    anchor.closest('.neural-dashboard')?.getBoundingClientRect());
  panel.style.left = `${point.left}px`;
  panel.style.top = `${point.top}px`;
}
