import { estimateTextTokens } from '../memory/tokenEstimate.js';
import { requestFailure } from '../providers/requestFailure.js';
import { chargedInputTokens, receiptInputTokens, settleModel } from './runBudget.js';

const reportedOutput = receipt => {
  const value = receipt?.usage?.output ?? receipt?.usage?.output_tokens ?? receipt?.usage?.completion_tokens;
  return value != null && Number.isFinite(Number(value)) ? Number(value) : undefined;
};
const sizeOf = reply => Math.ceil(estimateTextTokens(typeof reply === 'string' ? reply : JSON.stringify(reply)) * 4 / 3);

/**
 * Sends one request that was admitted (`claim`) and charges it to the run exactly once, however it ends: what the
 * provider reported, otherwise the estimate of its input and the size of the reply. What a request costs that the
 * service failed is a shared rule (settleModel). A stop or our own time limit may have cut off a service that was
 * at work, so that is charged in full.
 */
export async function budgetedReply(budget, claim, { estimate, outputLimit }, options, send) {
  let receipt = null, response = null, broken = null, received = '';
  try {
    response = await send({ ...options, reservationId: claim?.claimId,
      ...(typeof options.onDelta === 'function' ? { onDelta: chunk => { received = chunk?.text ?? received + (chunk?.delta || ''); return options.onDelta(chunk); } } : {}),
      onProviderResponse: value => {
        if (receipt) return;
        receipt = value;
        options.onProviderResponse?.(value);
      },
    });
    return response;
  } catch (error) { broken = error; throw error; }
  finally {
    const failure = response == null ? requestFailure(broken) : null, told = receipt?.usage ? receipt : { usage: broken?.reportedUsage };
    const reported = { inputTokens: chargedInputTokens(told) ?? undefined, rawInputTokens: receiptInputTokens(told) ?? undefined, outputTokens: reportedOutput(told) };
    settleModel(budget, claim, failure ? { ...reported, failure: { ...failure, receivedTokens: received ? sizeOf(received) : 0 } } : {
      inputTokens: reported.inputTokens ?? estimate, rawInputTokens: reported.rawInputTokens ?? estimate,
      outputTokens: reported.outputTokens ?? (outputLimit == null ? 0 : response == null ? outputLimit : sizeOf(response)),
    });
  }
}
