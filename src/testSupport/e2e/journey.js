// One end-to-end journey: the real server, a model on loopback and, when the
// journey opens one, a real browser page. A journey fails on an uncaught page
// error, an unexpected provider request or a server that crashed even when every
// assertion passed, and a failed journey leaves its evidence in
// .tmp/e2e/<file and name>/.
//
//   test('…', { timeout: 60_000 }, journey({ entry: 'src/server.js', model: { reply } }, async ({ melo, model, openPage }) => { … }));
//
// The test file calls `test` itself: the runner reports, and reruns, the file
// that made the call.
import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LOCAL_API_TOKEN_QUERY } from '../../web/localApiAuth.js';
import { launchTestChrome } from '../testChrome.js';
import { startModelFixture } from './modelFixture.js';
import { startMelo } from './startMelo.js';

// Only the loopback model ever sees it.
const FIXTURE_LOGIN = { auth_mode: 'chatgpt', tokens: { access_token: 'fixture-login', account_id: 'fixture-account' } };
const EVIDENCE = fileURLToPath(new URL('../../../.tmp/e2e/', import.meta.url));
const slug = name => name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').slice(0, 100) || 'journey';

// The gate runs each file with `--test-timeout`, and that limit also kills the
// whole file: no cleanup, no evidence, no server log. A journey stops itself
// before that, counted from the start of the process, so all journeys of one file
// share the time. Null means no limit.
const CLEANUP_TIME = 20_000;
export function timeLeft(execArgv = process.execArgv, elapsed = performance.now()) {
  const flag = execArgv.findIndex(option => /^--test-timeout(?:=|$)/.test(option));
  const limit = flag < 0 ? 0 : Number(execArgv[flag].split('=')[1] ?? execArgv[flag + 1]);
  return limit > 0 && Number.isFinite(limit) ? Math.max(0, limit - Math.min(CLEANUP_TIME, limit / 2) - elapsed) : null;
}

async function saveEvidence(directory, { error, causes, melo, model, pages }) {
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'error.txt'), `${[error?.stack || error, ...causes].join('\n\n')}\n`);
  if (melo) await writeFile(join(directory, 'server.log'), melo.log());
  if (model) await writeFile(join(directory, 'model-requests.json'), JSON.stringify(model.requests.map(({ body, ...request }) => request), null, 2));
  await Promise.all(pages.map(async (page, index) => {
    if (page.isClosed()) return;
    await page.screenshot({ path: join(directory, `page-${index + 1}.png`), timeout: 5000 }).catch(() => {});
    await page.locator('body').innerText({ timeout: 5000 }).then(text => writeFile(join(directory, `page-${index + 1}.txt`), text)).catch(() => {});
  }));
}

/**
 * `entry`    the server file, always `src/server.js`; see startMelo.js
 * `model`    `{ reply, internal }` for startModelFixture
 * `connected` false starts without any saved model connection
 * `protocol` wire protocol of the saved connection, or `chatgpt` for a ChatGPT login
 * `capabilities` what the provider says about the model, such as its thinking levels
 * `signal`   aborts with the test, so a timed-out journey still cleans up and saves its evidence
 * `locale`   interface language; a journey with a page has to name it, so the machine's language does not matter
 */
export async function runJourney(name, { entry, model: answers, connected = true, protocol, capabilities, locale, state, env, signal, evidence = EVIDENCE } = {}, run) {
  const directory = join(evidence, slug(name));
  await rm(directory, { recursive: true, force: true });
  const pages = [], pageErrors = [];
  // The runner abandons a test that times out. Without this the journey would wait
  // for its stuck step, and keep the server and the process alive.
  const ending = new AbortController();
  const stop = () => ending.abort(signal.reason ?? new Error('The journey was stopped'));
  if (signal?.aborted) stop(); else signal?.addEventListener('abort', stop, { once: true });
  const left = timeLeft();
  const deadline = left === null ? null : setTimeout(() => ending.abort(new Error('The journey used up the time limit of its test file')), left);
  const untilStopped = work => new Promise((accept, reject) => {
    const abort = () => reject(ending.signal.reason);
    if (ending.signal.aborted) abort(); else ending.signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(work).then(accept, reject);
  });
  let model, melo, launching, ended = false;
  // A browser that is still starting has to be waited for, or nobody closes it.
  const closeBrowser = async () => { ended = true; await (await launching?.catch(() => null))?.close(); };
  try {
    model = await startModelFixture(answers);
    melo = await startMelo({ entry, state, env, signal: ending.signal, config: connected ? model.config(protocol, capabilities) : undefined, codexLogin: protocol === 'chatgpt' ? FIXTURE_LOGIN : undefined });
    if (locale) await untilStopped(melo.post('/api/settings/local', { preferences: { interfaceLanguage: locale } }));
    const openPage = async ({ viewport = { width: 1440, height: 1000 }, path = '' } = {}) => {
      if (!locale) throw new Error('A journey that opens a page needs a locale');
      if (ended) throw new Error('The journey has already ended');
      launching ||= import('playwright-core').then(({ chromium }) => launchTestChrome(chromium));
      const browser = await launching;
      const page = await browser.newPage({ viewport });
      pages.push(page);
      page.on('pageerror', error => pageErrors.push(error.message));
      // The desktop app opens its window with the token too; the server drops it from the address.
      const address = new URL(path || '/', melo.base);
      address.searchParams.set(LOCAL_API_TOKEN_QUERY, melo.token);
      await page.goto(address.href);
      return page;
    };
    await untilStopped(run({ melo, model, openPage }));
    assert.deepEqual(pageErrors, [], 'the page threw no uncaught error');
    assert.deepEqual(model.errors.map(error => error.message), [], 'the model fixture understood every request');
    // Stopping first makes sure that a crash in the last moment is seen as well.
    await closeBrowser();
    await model.close();
    await melo.stop();
    assert.deepEqual(melo.problems, [], 'the server ran until the journey stopped it');
  } catch (error) {
    const causes = [
      ...pageErrors.map(message => `Page error: ${message}`),
      ...(model?.errors || []).map(cause => `Model fixture: ${cause.message}`),
      ...(melo?.problems || []),
    ];
    await saveEvidence(directory, { error, causes, melo, model, pages }).catch(() => {});
    throw error;
  } finally {
    clearTimeout(deadline);
    // Every step runs even when an earlier one fails, so no server or browser is left behind.
    await closeBrowser().catch(() => {});
    await model?.close();
    await melo?.dispose();
  }
}

export const journey = (options, run) => t => runJourney(`${basename(t.filePath, '.test.js')} ${t.name}`, { ...options, signal: t.signal }, run);
