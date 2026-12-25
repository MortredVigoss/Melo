// fileSafetyGate.production.test.js — pin the production wiring so a
// future refactor cannot silently drop it.
//
// Why this exists: Phase 2A/2B/2C/2D drove fileSafetyGate.js through 13
// rounds of Codex review on backend behaviour, but the entire production
// path (server.js route + desktop-ui SSE handler) was missing — the gate
// fired prompts that nothing was listening for. Phase 3a wired it up.
// Since 2026-12-25 real flows guard the route, the chat stream, the dialog, the
// allowlist endpoints and the image-intent gate (desktop-ui/e2e/approval.browser.test.js,
// src/http/backgroundRun.http.test.js, src/services/chat/imageIntentGate.integration.test.js).
// What is left here reads source text because no flow notices when it breaks.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(__dirname, '..', '..');
const serverSrc = readFileSync(join(repoRoot, 'src', 'server.js'), 'utf8');
const appSrc = readFileSync(join(repoRoot, 'desktop-ui', 'app.js'), 'utf8');
// The Customize page (Safety section, domain cookies) moved out of app.js into
// desktop-ui/features/customize/ (architecture B3); its renderers and action
// table are checked there.
const customizeSrc = ['view.js', 'controller.js'].map(file => readFileSync(join(repoRoot, 'desktop-ui', 'features', 'customize', file), 'utf8')).join('\n');

test('server.js forwards confirmInput and persistent fields to resolveFileSafety', () => {
  // confirmInput unlocks delete stage 2; persistent unlocks Phase 3b
  // "always allow" rules. If a later edit drops either field from the
  // route body deconstruction, file-safety dialogs lose features
  // silently. Cheap to pin.
  assert.ok(/confirmInput\s*=\s*['"]?['"]?/.test(serverSrc),
    'route must accept confirmInput in the response body');
  assert.ok(/persistent\s*=\s*false/.test(serverSrc),
    'route must accept persistent flag (default false)');
});

test('the Customize feature exposes the Safety section + Refresh/Revoke actions', () => {
  // Phase 3c management UI. If a future Customize-pane refactor drops
  // the section button, users lose the only path to revoke persistent
  // grants short of editing config.json.
  assert.ok(/data-section="safety"/.test(customizeSrc), 'safety section button missing');
  assert.ok(/refresh-safety-allowlist/.test(customizeSrc), 'refresh-safety-allowlist action missing');
  assert.ok(/safety-allowlist-remove/.test(customizeSrc), 'safety-allowlist-remove action missing');
});

// ── Phase 4 — domain cookies + image-intent gate ──────────────────────

test('server.js exposes /api/settings/domain-cookies GET / upsert / remove endpoints', () => {
  assert.ok(serverSrc.includes('paths: ["/api/settings/domain-cookies"]'),
    'GET listing endpoint missing');
  assert.ok(serverSrc.includes('paths: ["/api/settings/domain-cookies/upsert"]'),
    'upsert endpoint missing');
  assert.ok(serverSrc.includes('paths: ["/api/settings/domain-cookies/remove"]'),
    'remove endpoint missing');
});

test('server.js GET endpoint omits cookie values from the response shape', () => {
  // Defence-in-depth: the listing UI must never receive the secret.
  // Pin the response uses host / length / tail only and never the
  // raw cookies map. A refactor that flips back to the full map
  // should light up red.
  //
  // We split on the next route's pathname so we don't accidentally
  // match the upsert / remove blocks below.
  const startIdx = serverSrc.indexOf('paths: ["/api/settings/domain-cookies"]');
  const endIdx = serverSrc.indexOf('paths: ["/api/settings/domain-cookies/upsert"]', startIdx);
  assert.ok(startIdx > 0 && endIdx > startIdx, 'GET endpoint block boundaries not found');
  const block = serverSrc.slice(startIdx, endIdx);
  // Identifiers in the response shape can appear as `name:` (explicit
  // property) or as bare shorthand inside `{ ..., name }` — match by
  // word boundary either way.
  assert.ok(/\bhost\b/.test(block), 'GET response shape must include host field');
  assert.ok(/\blength\b/.test(block), 'GET response shape must include length field');
  // Codex review follow-up (Phase 4 🟠 2026-05-04): the GET response
  // must use a NON-REVERSIBLE fingerprint (sha256 prefix), never a
  // tail / suffix / prefix of the raw cookie value. Pin both the
  // positive shape AND the absence of the old leaky `tail` field.
  assert.ok(/\bfingerprint\b/.test(block), 'GET response must include fingerprint field (sha256 prefix)');
  assert.ok(/createHash\(['"]sha256['"]\)/.test(block),
    'fingerprint must come from sha256, not a substring of the cookie value');
  assert.ok(!/\btail[:,]/.test(block),
    'GET endpoint must NOT include tail field — partial-secret leak');
  assert.ok(
    !/sendJson\(response, 200, \{ cookies:/.test(block),
    'GET endpoint must NOT return raw cookies map',
  );
});

test('openai.js Phase 4 gate uses latestUserMessageHasImage (not history-wide)', () => {
  // Codex review follow-up (Phase 4 🔴 2026-05-04): the broad
  // messagesHaveInputImages would let an old uploaded image re-enable
  // image_generation for unrelated CSS/theming follow-ups. Pin that
  // (a) the latest-turn-only helper exists, (b) it's the one feeding
  // the intent gate.
  const openaiSrc = readFileSync(join(repoRoot, 'src', 'openai.js'), 'utf8');
  assert.ok(
    /export function latestUserMessageHasImage\(/.test(openaiSrc),
    'latestUserMessageHasImage helper must exist as a named export',
  );
  // The intent gate must NOT use the history-wide flag — it has to
  // pull from the latest-turn helper.
  assert.ok(
    /\bdetectImageIntent\([^)]*hasInputImage:\s*latestUserHasImage/.test(openaiSrc),
    'image-intent gate must consume latestUserHasImage, not the history-wide hasInputImage',
  );
});

test('the Customize feature wires the domain-cookie form actions and syncs the inputs; app.js calls its handleInput', () => {
  assert.ok(/data-action="domain-cookie-save"/.test(customizeSrc), 'save button missing');
  assert.ok(/data-action="domain-cookie-remove"/.test(customizeSrc), 'remove button missing');
  assert.ok(/data-action="refresh-domain-cookies"/.test(customizeSrc), 'refresh button missing');
  assert.ok(/'domain-cookie-save': async/.test(customizeSrc) && /'domain-cookie-remove': async/.test(customizeSrc), 'domain-cookie actions are not registered by the feature');
  assert.ok(/data-domain-cookie-host/.test(customizeSrc), 'host input data attr missing');
  assert.ok(/data-domain-cookie-string/.test(customizeSrc), 'cookie input data attr missing');
  assert.ok(/dataset\.domainCookieHost/.test(customizeSrc) && /dataset\.domainCookieString/.test(customizeSrc), 'the feature\x27s handleInput no longer syncs the cookie fields');
  assert.ok(/customizeFeature\.handleInput\(target\)/.test(appSrc), 'app.js input listener no longer delegates to the Customize feature');
});

