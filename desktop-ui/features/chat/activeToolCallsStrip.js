/**
 * desktop-ui/activeToolCallsStrip.js
 *
 * Renders the in-flight tool-call status strip (the row of pills shown
 * during streaming).  Extracted from app.js (2026-05-12, G-1f) so the
 * render logic can be exercised by `node --test` without a DOM —
 * matching the pattern of `advancedPage.js`, `agentDraft.js`, etc.
 *
 * G-1f adds **evidence trail rendering** under each pill when:
 *   - the call failed (`status === 'error'`), OR
 *   - the trail has ≥ 2 tiers (a fallback happened — even on success,
 *     this is informative: agent learns which tiers are flaky).
 * Single-tier successes don't render a trail (would be noise).  The
 * rule mirrors `_shouldEmitEvidenceTrail` in `src/tools/parser.js`
 * (G-1e) so the on-screen and in-prompt visibility stay consistent.
 *
 * The strip's lifetime in `uiState.activeToolCalls` is short (1.8s
 * post-completion before being filtered out — see app.js handler).
 * This MVP renders the trail always-expanded inside that window;
 * `<details>` / click-to-expand isn't worth it for such a short
 * display window.  Historical-message trail visibility is a separate
 * milestone (G-1d slice 2, needs persistence to message metadata).
 */

/**
 * @typedef {Object} ActiveCall
 * @property {string} id
 * @property {string} name
 * @property {Object} [arguments]
 * @property {'running'|'ok'|'error'} status
 * @property {string} [output]
 * @property {Array<{tier:string, outcome:string, latencyMs?:number, reason?:string}>} [evidenceTrail]
 */

// G-1d slice 2 (2026-05-12) refactor: trail markup primitives moved to
// `./evidenceTrailMarkup.js` so the chat-history render path (renderMessageList)
// can reuse the EXACT same per-item DOM + CSS classes.  Both consumers stay
// visually identical because they share one implementation.  Keep the
// thin `shouldRenderTrail` adapter here — it maps the active-chip
// `{ status }` shape to the shared module's `{ ok }` contract.
import {
  shouldShowEvidenceTrail,
  renderEvidenceTrailList,
  formatEvidenceTrailDetail,
} from './evidenceTrailMarkup.js';

function shouldRenderTrail(call) {
  return shouldShowEvidenceTrail(call?.evidenceTrail, call?.status !== 'error');
}

// Design audit D1 (2026-10-17): `tool_calls_start` now carries the redacted
// args projection of the ToolInvocationRecord (secret-looking keys are
// already '[redacted]', long strings cut), so a short digest can be shown
// on the pill. Scalars only, first two keys, each value cut to 48 chars.
export function toolCallArgsDigest(args, { maxEntries = 2, maxValue = 48 } = {}) {
  if (!args || typeof args !== 'object') return '';
  const parts = [];
  for (const [key, value] of Object.entries(args)) {
    if (!['string', 'number', 'boolean'].includes(typeof value)) continue;
    const text = String(value).replace(/\s+/g, ' ').trim();
    if (!text) continue;
    parts.push(`${key}=${text.length > maxValue ? `${text.slice(0, maxValue)}…` : text}`);
    if (parts.length >= maxEntries) break;
  }
  return parts.join(', ');
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
}

function renderTrail(call, escapeHtml) {
  if (!shouldRenderTrail(call)) return '';
  return renderEvidenceTrailList(call.evidenceTrail, escapeHtml);
}

/**
 * Render the full strip.  `deps` injects the two app-level utilities
 * (`escapeHtml` + `icon.terminal` SVG markup) so the renderer stays
 * import-free in tests.
 *
 * `toolName` names a call in the interface language (a member's call arrives
 * as `[agent:d1] web_search`); `callOutcome` says why a call did not run (not
 * permitted, already done, budget used up) instead of a bare ✗. Both come from
 * executionText.js; without them the recorded id is shown.
 *
 * @param {ActiveCall[]} calls
 * @param {{ escapeHtml: (s:string) => string, terminalIcon: string, toolName?: (name:string) => string, callOutcome?: (call:ActiveCall) => string }} deps
 * @returns {string}
 */
export function renderActiveToolCallsStrip(calls, { escapeHtml, terminalIcon, toolName, callOutcome, stopCommandLabel } = {}) {
  if (!Array.isArray(calls) || calls.length === 0) return '';
  const esc = typeof escapeHtml === 'function' ? escapeHtml : v => String(v ?? '');
  const iconMarkup = terminalIcon || '';
  const nameOf = call => typeof toolName === 'function' ? toolName(call.name) : call.name;

  return `
    <div class="tool-calls-strip">
      ${calls.map(call => {
        const statusClass =
          call.status === 'running' ? 'is-running'
          : call.status === 'ok' ? 'is-ok'
          : 'is-error';
        const spinner = call.status === 'running' ? '<span class="tool-call-spinner"></span>' : '';
        const check = call.status === 'ok' ? '<span class="tool-call-check">✓</span>' : '';
        const cross = call.status === 'error' ? '<span class="tool-call-x">✗</span>' : '';
        // C-gate fix (2026-05-12): first-row content MUST be wrapped in
        // `.tool-call-pill-main` so the pill can stack `.tool-call-pill-main`
        // + `.tool-call-trail` vertically WITHOUT the original row content
        // (icon / name / status indicator) also stacking.  Prior fix used
        // `.tool-call-pill { flex-direction: column; }` directly which
        // broke the no-trail pill into 3 vertical rows.  Layout-contract
        // tests in the .test.js file pin this wrapper's presence.
        const digest = toolCallArgsDigest(call.arguments);
        const args = digest ? `<span class="tool-call-pill-args" title="${esc(digest)}">${esc(digest)}</span>` : '';
        const duration = call.status !== 'running' ? formatDuration(call.durationMs) : '';
        const timing = duration ? `<span class="tool-call-pill-duration">${esc(duration)}</span>` : '';
        const outcome = call.status === 'error' && typeof callOutcome === 'function' ? callOutcome(call) : '';
        const reason = outcome ? `<span class="tool-call-pill-args tool-call-pill-outcome" title="${esc(outcome)}">${esc(outcome)}</span>` : '';
        return `
        <div class="tool-call-pill ${statusClass}">
          <div class="tool-call-pill-main">
            <span class="tool-call-pill-icon">${iconMarkup}</span>
            <span class="tool-call-pill-name">${esc(nameOf(call))}</span>
            ${args}
            ${spinner}
            ${check}
            ${cross}
            ${reason}
            ${timing}
            ${call.commandActive ? `<button type="button" class="tool-command-stop" data-action="stop-chat-command" data-handle="${esc(call.handle)}" ${call.stopPending ? 'disabled' : ''}>${esc(stopCommandLabel)}</button>` : ''}
          </div>
          ${call.handle ? `<pre class="tool-command-output" id="command-output-${esc(call.handle)}">${esc(call.liveText || '')}</pre>` : ''}
          ${renderTrail(call, esc)}
        </div>
      `;
      }).join('')}
    </div>
  `;
}

// Exported for testing only — keeps the rule mirror visible.  The
// `formatTrailDetail` export delegates to the shared module so the
// existing test that pinned formatting still passes after the
// G-1d slice 2 refactor (markup primitives now live in
// evidenceTrailMarkup.js).
export const _internalsForTests = {
  shouldRenderTrail,
  formatTrailDetail: formatEvidenceTrailDetail,
};
