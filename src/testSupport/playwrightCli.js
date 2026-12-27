// Tests exercise the local pin. Missing packages are reported explicitly
// so a test never downloads a browser CLI or races another installer.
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
