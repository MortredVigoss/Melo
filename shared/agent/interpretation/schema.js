import { AGENT_LOOP_CONTRACT } from '../loopContract.js';
import { REPLY_LOCALES } from '../locale.js';

const POLICY = AGENT_LOOP_CONTRACT.interpretation;
export const CAPABILITY_NAMES = AGENT_LOOP_CONTRACT.capabilityElevation.booleanCapabilities;
export const EFFECT_KINDS = Object.freeze(Object.keys(POLICY.effectKinds));
export const RESTRICTION_FLAGS = Object.freeze(Object.keys(POLICY.restrictionFlags));
export const LIMIT_NAMES = Object.freeze([...RESTRICTION_FLAGS, ...CAPABILITY_NAMES, ...EFFECT_KINDS]);
export const MEDIUMS = Object.freeze(Object.keys(POLICY.mediums));
export const TASK_TYPES = Object.freeze(Object.keys(POLICY.taskTypes));
export const RISKS = Object.freeze(Object.keys(POLICY.risks));

const describe = (field, ...choices) => [POLICY.fields[field], ...choices.map(entry => Object.entries(entry).map(([name, meaning]) => name + ': ' + meaning).join('; '))].join('. ');
const object = properties => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });
const list = (items, description) => ({ type: 'array', items, description });

/** Names come from the shared contract, so a new capability or effect needs no second list. */
export function interpretationSchema() {
  return object({
    taskType: { enum: TASK_TYPES, description: describe('taskType', POLICY.taskTypes) },
    risk: { enum: RISKS, description: describe('risk', POLICY.risks) },
    restrictions: list(object({
      limit: { enum: LIMIT_NAMES, description: describe('limit', POLICY.restrictionFlags, POLICY.capabilities) },
      quote: { type: 'string', description: describe('quote') },
      standing: { type: 'boolean', description: describe('standing') },
    }), describe('restrictions')),
    requestedEffects: list(object({
      kind: { enum: EFFECT_KINDS },
      target: { type: 'string', description: describe('target') },
      medium: { enum: MEDIUMS, description: describe('medium', POLICY.mediums) },
      revises: { type: 'boolean', description: describe('revises') },
      imageGrouping: { enum: ['each', 'together', 'unspecified'], description: 'For image edits only: each if the user explicitly requests one independent edit per input; together for a base and references or a composition. Otherwise unspecified. Never infer each from the number of attachments.' },
      imagePlanUpdate: { enum: ['confirm','revise','unspecified'], description: 'For an active image batch only. Confirm requires an explicit continuation without any changes to the subjects, input selection, edit instructions, grouping, quantity or settings. Use revise for any change. Otherwise unspecified.' },
      confidence: { type: 'number', minimum: 0, maximum: 1, description: describe('confidence') },
    }), describe('requestedEffects', POLICY.effectKinds)),
    needsCurrentData: { type: 'boolean', description: describe('needsCurrentData') },
    continuesPrevious: { type: 'boolean', description: describe('continuesPrevious') },
    // `und` is the standard code for a language that cannot be told.
    replyLanguage: { enum: [...REPLY_LOCALES, 'und'], description: describe('replyLanguage') },
    refersToPreviousAttachment: { type: 'boolean', description: describe('refersToPreviousAttachment') },
    linksToRead: list({ type: 'integer' }, describe('linksToRead')),
  });
}
