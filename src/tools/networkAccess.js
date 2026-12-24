// Connects the network guard to the approval card: a tool that meets an
// address on this machine or the local network asks once, then goes on.
import { createNetworkGuard, isAddressError } from '../web/networkGuard.js';
import { localAddressAllowed, requestLocalAddress } from './permissions.js';

// A page that keeps redirecting to new local addresses must not produce card after card.
const MAX_QUESTIONS = 3;

const REFUSED = {
  denied: 'The user did not allow it. Do not try to reach it another way.',
  'no-surface': 'The user has to allow it, and this channel cannot ask. Tell the user to open it from the Melo desktop app.',
  timeout: 'The user has to allow it, and the question was not answered.',
};

const refusal = (error, error_code, reason) => ({
  ok: false, error: error_code, output: `${error.message} ${reason}`.trim(),
  meta: { blockedAddress: true, url: error.url, host: error.host, port: error.port },
});

/** Null when the user allowed the address, otherwise the tool result that explains why it was not opened. */
export async function askForAddress(error, guard, toolId, context = {}) {
  if (error.code !== 'LOCAL_ADDRESS') return refusal(error, 'ADDRESS_BLOCKED', '');
  // A run without the user (safety/unattended.js) notes the address and goes on without it.
  const { unattended } = context.requestContext || {};
  if (unattended) return refusal(error, 'PERMISSION_NO_SURFACE', unattended.wait(toolId, `${error.host}:${error.port}`));
  context.onExecutionState?.('waiting');
  try {
    const { decision } = await requestLocalAddress({ toolId, address: error, sseEmitter: context.sseEmitter, signal: context.signal, chatId: context.chatId, context: context.requestContext });
    if (decision === 'task' || decision === 'session') { guard.approve(error); return null; }
    if (decision === 'cancelled') return { ok: false, error: 'ABORTED', output: 'Cancelled.', meta: { aborted: true } };
    return refusal(error, decision === 'no-surface' ? 'PERMISSION_NO_SURFACE' : 'PERMISSION_DENIED', REFUSED[decision] || REFUSED.denied);
  } finally { context.onExecutionState?.('running'); }
}

/**
 * Runs `work(guard)`. When it stops at a local address the user is asked, and
 * after a yes it runs again from the start with that address allowed.
 */
export async function withNetworkAccess(toolId, context = {}, work) {
  const turn = context.requestContext?.requestId;
  const guard = createNetworkGuard({ config: context.config || context.requestContext?.config, isApproved: rule => localAddressAllowed(rule, context.chatId, turn) });
  for (let asked = 0; ; asked++) {
    try { return await work(guard); }
    catch (error) {
      if (!isAddressError(error)) throw error;
      if (asked >= MAX_QUESTIONS) return refusal(error, 'PERMISSION_DENIED', 'The page led to too many local addresses.');
      const refused = await askForAddress(error, guard, toolId, context);
      if (refused) return refused;
    }
  }
}
