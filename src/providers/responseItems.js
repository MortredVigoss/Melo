import { assertResponsesOutput, assertWireArguments } from '../tools/toolProtocol.js';

// Accumulate Responses protocol items separately from display text. Do not
// parse or execute argument fragments, and do not expose encrypted reasoning.
export function createResponseItemCollector() {
  const items = new Map();
  const finished = new Set();
  let terminalOutput = null;
  // Select and validate exactly once, before any terminal item is observed.
  // An explicit empty output supersedes all earlier tool items.
  function resolveOutput(terminal) {
    const receipt = terminal.response;
    if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) throw new Error('Invalid Responses completion receipt.');
    if (terminal.error != null || receipt.error != null)
      throw new Error('Responses completion reported an error. No function calls were executed.');
    const status = receipt.status;
    if (terminal.type === 'response.incomplete' || (Object.hasOwn(receipt, 'status') && status !== 'completed')) {
      throw new Error(`Responses request incomplete (${status || 'incomplete'}); no function calls were executed.`);
    }
    const supplied = Object.hasOwn(receipt, 'output');
    if (!supplied && [...items.keys()].some(index => !finished.has(index))) {
      throw new Error('Responses stream contains unfinished output items.');
    }
    const output = supplied ? receipt.output : [...items.entries()].sort(([a], [b]) => a - b).map(([, item]) => item);
    assertResponsesOutput(output);
    assertWireArguments(output.filter(item=>item.type === 'function_call'));
    return output;
  }
  return {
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
        // Completion belongs to this item, never to a previous occupant
        // of the same index.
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
      if (!terminalOutput) throw new Error('Responses stream ended before completion; no function calls were executed.');
      return terminalOutput;
    },
  };
}
