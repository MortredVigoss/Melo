// Applies the network guard to a page in a browser that Melo shares with the
// user, where the traffic cannot be sent through a proxy.
//
// Playwright's route handler sees the first request of a chain only: it lets
// every redirect through without asking. A DevTools session on the page pauses
// each hop, so a redirect is refused before the request leaves the browser.
// The route handler stays for frames that live in another process.
import { NetworkAddressError, isAddressError } from '../../web/networkGuard.js';

const INERT = /^(?:data|blob|about):/i;

export async function guardPage(page, guard) {
  let held = null, blockedRequests = 0;
  /** Null when the request may go out, otherwise the error; a refused navigation of the page itself is kept. */
  const refusal = async (url, navigation, method = 'GET') => {
    if (INERT.test(url)) return null;
    try { await guard.check(url, { reuse: true }); return null; }
    catch (error) {
      blockedRequests++;
      if (navigation && isAddressError(error)) held = { error, method };
      return error;
    }
  };

  const onRoute = async (route, request = route.request()) => {
    let navigation = false;
    try { navigation = request.isNavigationRequest() && request.frame() === page.mainFrame(); } catch { /* a worker's request has no frame */ }
    const refused = await refusal(request.url(), navigation, typeof request.method === 'function' ? request.method() : 'GET');
    await (refused ? route.abort('blockedbyclient') : route.continue()).catch(() => { /* the page is gone */ });
  };
  if (typeof page.route === 'function') await page.route('**/*', onRoute);

  let session = null;
  const context = typeof page.context === 'function' ? page.context() : null;
  if (typeof context?.newCDPSession === 'function') {
    session = await context.newCDPSession(page);
    const { frameTree } = await session.send('Page.getFrameTree');
    session.on('Fetch.requestPaused', async ({ requestId, request, resourceType, frameId }) => {
      const refused = await refusal(request.url, resourceType === 'Document' && frameId === frameTree.frame.id, request.method);
      await session.send(refused ? 'Fetch.failRequest' : 'Fetch.continueRequest', { requestId, ...(refused ? { errorReason: 'BlockedByClient' } : {}) }).catch(() => { /* the page is gone */ });
    });
    await session.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
  }

  const guarded = {
    network: guard,
    get blockedRequests() { return blockedRequests; },
    /** The refused navigation since the last call: `{ error, method }` or null. */
    takeHeld() { const taken = held; held = null; return taken; },
    /** Throws when the page tried to leave for, or stands on, an address that may not be opened. */
    async assertAllowed() {
      const refused = guarded.takeHeld();
      if (refused) throw refused.error;
      const landed = typeof page.url === 'function' ? String(page.url() || '') : '';
      if (/^https?:/i.test(landed)) await guard.check(landed, { reuse: true }).catch(error => { if (error instanceof NetworkAddressError) throw error; });
    },
    async goto(url, options) {
      held = null;
      let response;
      try { response = await page.goto(url, options); }
      catch (error) { throw guarded.takeHeld()?.error || error; }
      await guarded.assertAllowed();
      return response;
    },
    async dispose() {
      try { await page.unroute?.('**/*', onRoute); } catch { /* the page may be closed */ }
      try { await session?.detach(); } catch { /* the page may be closed */ }
    },
  };
  return guarded;
}
