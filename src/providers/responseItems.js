import { streamFailure } from './requestFailure.js';
import { assertResponsesOutput, assertWireArguments } from '../tools/toolProtocol.js';

// Accumulate Responses protocol items separately from display text. Do not
// parse or execute argument fragments, and do not expose encrypted reasoning.
export function createResponseItemCollector({ requireCompletion = true } = {}) {
  const items = new Map();
  const finished = new Set();
  let terminalOutput = null;
  function resolveOutput(event) {
    const receipt = event.response;
    if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) throw new Error('Invalid Responses completion receipt.');
    if (event.error != null || receipt.error != null) throw new Error('Responses completion reported an error. No function calls were executed.');
    if (event.incomplete_details != null || (requireCompletion && receipt.incomplete_details != null)) {
      throw new Error('Responses request incomplete. No function calls were executed.');
    }
    if (requireCompletion && (event.type === 'response.incomplete' || (Object.hasOwn(receipt, 'status') && receipt.status !== 'completed'))) {
      throw new Error(`Responses request incomplete (${receipt.status || 'incomplete'}); no function calls were executed.`);
    }
    const supplied = Object.hasOwn(receipt, 'output');
    if (requireCompletion && !supplied && finished.size !== items.size) {
      throw new Error('Responses stream contains unfinished output items.');
    }
    let output = receipt.output;
    if (!supplied || (Array.isArray(output) && !output.length)) {
      // Hosted search sometimes closes with [] despite delivering its answer
      // item by item. Recover that evidence but never a withdrawn local action.
      output = [...items.entries()].filter(([index, item]) =>
        finished.has(index) && (!supplied || item.type !== 'function_call'))
        .sort(([a], [b]) => a - b).map(([, item]) => item);
    }
    assertResponsesOutput(output);
    if (output.some(item => item.error != null || item.incomplete_details != null)) {
      throw new Error('Responses output reported an error or incomplete result.');
    }
    assertWireArguments(output.filter(item => item.type === 'function_call'));
    return output;
  }
  return {
    /** The closing response, with the items that were received when it does not list them itself. */
    closing: response => terminalOutput ? { ...response, output: terminalOutput } : response,
    accept(event) {
      if (['response.completed', 'response.done', 'response.incomplete'].includes(event.type)) {
        if (terminalOutput) throw new Error('Responses stream contains a second terminal receipt.');
        terminalOutput = resolveOutput(event);
        return;
      }
      if (terminalOutput) return;
      const index = event.output_index;
      if (['response.output_item.added', 'response.output_item.done'].includes(event.type) && Number.isInteger(index) && event.item) {
        items.set(index, { ...event.item });
        if (event.type.endsWith('.done')) finished.add(index);
        else finished.delete(index);
      }
      if (event.type === 'response.function_call_arguments.delta') {
        const item = items.get(index);
        if (item?.type === 'function_call' && !finished.has(index)) {
          item.arguments = (item.arguments || '') + String(event.delta || '');
          if (item.arguments.length > 256 * 1024) throw new Error('Function arguments exceed the response limit.');
        }
      }
      if (event.type === 'response.function_call_arguments.done') {
        const item = items.get(index);
        if (item?.type === 'function_call' && !finished.has(index)) item.arguments = event.arguments;
      }
    },
    complete() {
      if (!terminalOutput) throw streamFailure('Responses stream ended before completion; no function calls were executed.');
      return terminalOutput;
    },
  };
}
