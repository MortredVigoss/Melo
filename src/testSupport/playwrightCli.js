// The browser CLI for tests that really start it. The product runs a pinned version through npx, which
// downloads it when it is missing. Two test files that did so at the same moment broke each other's
// download (npm: ENOTEMPTY); most likely that is why a PDF test failed on master on 2026-12-24.
// `npm ci` now installs that version as a dev dependency, and npx takes it without asking the registry.
import { createRequire } from 'node:module';
import { PLAYWRIGHT_CLI_PACKAGE } from '../web/playwrightFetcher.js';
import { findTestBrowser, installedTestBrowser } from './testChrome.js';

// The CLI looks for the machine's own Chrome. Where there is none, it gets the browser of
// scripts/install-test-browser.js, without Chrome's own sandbox, like the other browser tests.
if (findTestBrowser({ env: {} }) === installedTestBrowser()) {
  process.env.PLAYWRIGHT_MCP_EXECUTABLE_PATH ||= installedTestBrowser();
  process.env.PLAYWRIGHT_MCP_SANDBOX ||= 'false';
}

/** `false`, or why the CLI cannot start without a download: the value of a test's `skip` option. */
export function playwrightCliMissing(wanted = PLAYWRIGHT_CLI_PACKAGE) {
  let installed = 'none';
  try { installed = `@playwright/cli@${createRequire(import.meta.url)('@playwright/cli/package.json').version}`; } catch { /* not installed */ }
  return installed === wanted ? false : `${wanted} is not installed (found: ${installed}); run npm ci`;
}
