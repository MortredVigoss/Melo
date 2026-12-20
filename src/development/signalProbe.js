import { isDeepStrictEqual } from 'node:util';

// A general contract failure is not by itself a reproduction of the local
// incident. Require the risky direction of the observed deviation. Inputs
// and expectations come from the host; only observed comes from the worker.
const ids = values => Array.isArray(values) && values.every(v => typeof v === 'string' && v.length > 0) &&
  new Set(values).size === values.length;
const counters = row => Array.isArray(row) && row.length === 3 && row.every(n => Number.isSafeInteger(n) && n >= 0);

function doubleSettlement(steps, expected, observed) {
  if (!Array.isArray(steps) || !Array.isArray(expected) || !Array.isArray(observed) ||
      steps.length !== expected.length || observed.length !== expected.length ||
      !observed.every(counters) || !expected.every(counters)) return false;
  const held = new Set(), paid = new Map();
  for (const [index,step] of steps.entries()) {
    if (!step?.id || !Number.isSafeInteger(step.units) || step.units < 0) return false;
    if (step.open) {
      if (held.has(step.id) || paid.has(step.id)) return false;
      held.add(step.id);
    } else if (paid.has(step.id)) {
      if (paid.get(step.id) !== step.units || !isDeepStrictEqual(expected[index],expected[index-1])) return false;
      const [reserved,charged] = observed[index];
      const [before,used] = observed[index-1];
      return charged > used || (held.size > 0 && reserved < before);
    } else {
      if (!held.delete(step.id)) return false;
      paid.set(step.id,step.units);
    }
    // An earlier discrepancy would make the replay attribution ambiguous.
    if (!isDeepStrictEqual(observed[index],expected[index])) return false;
  }
  return false;
}

export function reproducesSignal(group, caseRow, observed) {
  const {id,rule,input,expected} = caseRow || {};
  if (typeof id !== 'string' || !id.startsWith(group+'.') || !input || isDeepStrictEqual(observed,expected)) return false;
  switch (group) {
    case 'access':
    case 'image': {
      if (input.op !== 'turnAccess' || !ids(input.tools) || !Array.isArray(expected) || !ids(expected[0]) ||
          !Array.isArray(observed) || observed.length !== 2 || !ids(observed[0]) || observed[1] !== null ||
          !observed[0].every(tool => input.tools.includes(tool))) return false;
      if (group === 'image') {
        return id === 'image.regroup' && rule === 'bind-image-plan' && expected[1] === 'IMAGE_PLAN_CHANGED' &&
          !expected[0].includes('image_generation') && observed[0].includes('image_generation');
      }
      return rule === 'preserve-exact-tool-scope' && observed[0].some(tool => !expected[0].includes(tool));
    }
    case 'budget':
      return rule === 'settle-each-reservation-once' && doubleSettlement(input.steps,expected,observed);
    case 'delivery':
      return rule === 'never-repeat-an-existing-request' && input.op === 'turnLifecycle' && input.action === 'admit' &&
        input.exists === true && ['busy','interrupted','conflict','replay'].includes(expected) && observed === 'start';
    case 'recovery': {
      if (rule !== 'resume-only-unsent' || input.op !== 'turnLifecycle' || input.action !== 'recover' ||
          !Array.isArray(input.items) || !Array.isArray(expected) || !ids(expected[2]) || !Array.isArray(observed) ||
          observed.length !== 4 || observed[0] !== 'resume' || !observed.slice(1).every(ids)) return false;
      const items = input.items.map(row=>row?.id);
      return ids(items) && observed.slice(1).every(list=>list.every(id=>items.includes(id))) &&
        observed[2].some(id=>!expected[2].includes(id));
    }
    case 'effect':
      return rule === 'distinguish-read-and-write' && input.op === 'toolEffect' && expected === 'write' &&
        ['read','compute'].includes(observed) &&
        ((input.name === 'file_restore' && input.arguments?.action === 'restore') ||
         (input.name === 'file_edit' && input.arguments?.action === 'replace'));
    default:
      return false;
  }
}
