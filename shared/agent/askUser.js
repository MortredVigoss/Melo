import { AGENT_LOOP_CONTRACT, contractRegExp, fillTemplate } from './loopContract.js';
import { messageForModel, choicesAsText, normalizeChoices, pickedOption, questionOf } from './choices.js';
import { settleOpenClaim } from './openClaim.js';
import { TURN_LIMITS } from './turnAccess.js';

// How the Agent asks the user something, shared by all Hosts (2026-12-26).
//
// `ask_user` is answered by the host, only when it is called alone. It ends the turn (goal.js `askedGoal`):
// nothing waits in memory for the answer, which may come tomorrow or after a restart. What the turn had done
// is saved on the device that did it (`workRecord`) and given back to the turn that answers (`resumedWork`),
// whether the user tapped or wrote. The host drops the record once an answer has been delivered.
const POLICY = AGENT_LOOP_CONTRACT.choices, LIMITS = POLICY.limits, { fields } = POLICY.tool;
export const ASK_USER_NAME = POLICY.tool.name;
export const ASK_USER_ALONE = POLICY.tool.aloneOutput;
export const ASK_USER_DEFINITION = Object.freeze({ name: ASK_USER_NAME, description: POLICY.tool.description, parameters: { type: 'object', additionalProperties: false,
  properties: {
    question: { type: 'string', maxLength: LIMITS.questionChars, description: fields.question },
    options: { type: 'array', minItems: LIMITS.minOptions, maxItems: LIMITS.maxOptions, description: fields.options, items: { type: 'object', additionalProperties: false,
      properties: {
        label: { type: 'string', maxLength: LIMITS.labelChars, description: fields.label },
        detail: { type: 'string', maxLength: LIMITS.detailChars, description: fields.detail },
        recommended: { type: 'boolean', description: fields.recommended },
      }, required: ['label'] } },
    plans: { type: 'boolean', description: fields.plans },
  }, required: ['question', 'options'] } });

/**
 * Whether the model's input has room for a question tool and suggestions. They are a convenience: with a small
 * window, as local models have, they must not push out history or make a request fail that fitted without them.
 */
export const roomForChoices = inputTokens => !(Number(inputTokens) < LIMITS.minInputTokens);

/**
 * Whether the Agent may ask in this turn. Two turns in a row that ended with a question, the second one without
 * any work in between, are enough: the third gets on with it.
 */
export function mayAsk(messages = [], { inputTokens } = {}) {
  if (!roomForChoices(inputTokens)) return false;
  const replies = (Array.isArray(messages) ? messages : []).filter(row => row?.role === 'assistant' && row.kind !== 'tool-trace').slice(-LIMITS.questionsInARow).map(questionOf);
  return replies.length < LIMITS.questionsInARow || replies.some(row => !row) || replies.at(-1).worked === true;
}

/**
 * The Agent's call, checked. `worked`: whether this turn used a tool before it asked; writing out the plans the
 * user asked for is work as well. `written` is the text of the same response, where such plans have to stand.
 */
export function askedQuestion(args, { worked = false, written = '' } = {}) {
  const refuse = problem => ({ ok: false, output: fillTemplate(POLICY.tool.invalidTemplate, { problem }) });
  if (typeof args?.question !== 'string' || !args.question.trim()) return refuse('the question is empty.');
  const plans = args.plans === true;
  if (plans && !String(written || '').trim()) return refuse('the plans are not written out in the text of this response.');
  // None is dropped silently: the numbers have to be those of the text.
  if (args.options?.length > LIMITS.maxOptions) return refuse(`it has more than ${LIMITS.maxOptions} answers.`);
  const choices = normalizeChoices({ kind: 'question', question: args.question, options: args.options, worked: worked || plans });
  return choices ? { ok: true, choices, ...(plans ? { plans } : {}) } : refuse(`it needs ${LIMITS.minOptions} to ${LIMITS.maxOptions} different answers.`);
}

/** The message a question is delivered with: what the Agent wrote before it, then the question. */
export function questionReply(written, choices) {
  const before = String(written || '').trim();
  return settleOpenClaim(before).text.replace(/\s+/gu, ' ').trim().endsWith(choices.question) ? before : [before, choices.question].filter(Boolean).join('\n\n');
}

/**
 * Messages the user may want to send next, from the marker line of an answer. Only a finished ordinary answer
 * offers any: nothing is suggested below an urgent or high-risk matter, an objection, an open point or a failure.
 */
export function suggestedNext(reply, { state = null, outcome = '' } = {}) {
  const { next, claim, urgent, risk } = settleOpenClaim(reply);
  if (!next || claim || urgent || risk || outcome !== 'completed') return null;
  if (state && (state.urgent || state.highRisk || state.openClaim || state.unperformed || state.limitDelivery || state.independentReview?.doubts?.length)) return null;
  return normalizeChoices({ kind: 'next', options: next.map(label => ({ label })) });
}

const SECRETS = AGENT_LOOP_CONTRACT.redaction.patterns.map(entry => [contractRegExp(entry, 'g'), entry.replacement]);
const safe = (value, max) => SECRETS.reduce((text, [pattern, replacement]) => text.replace(pattern, replacement), typeof value === 'string' ? value : value === undefined ? '' : JSON.stringify(value)).slice(0, max).replace(/[\uD800-\uDBFF]$/u, '');
// What was only not known about the asking message is read again for the answer.
const READ = new Set(['extracted', 'partial', 'provider']);
const LASTING = Object.freeze(TURN_LIMITS.filter(name => !name.endsWith('Unconfirmed')));

/** The steps within `max` characters. The oldest results give way first; that something was changed is kept to the last. */
function fit(steps, max) {
  const rows = steps.map(row => ({ ...row })), size = () => JSON.stringify(rows).length;
  for (const row of rows) {
    if (size() <= max) return rows;
    if (row.result?.length > LIMITS.shortResultChars) Object.assign(row, { result: row.result.slice(0, LIMITS.shortResultChars), shortened: true });
  }
  while (rows.length > 1 && size() > max) rows.splice(Math.max(0, rows.findIndex(row => !row.changes)), 1);
  return rows;
}

/**
 * What a turn that ends with a question had done, for the turn that answers it. `observations` are the rows of
 * completion.js, `calls` the arguments the host kept of its calls, `effects` the fingerprints of the reducer and
 * `limits` the policy of the turn, none for plans: a limit that stood until the user had chosen ends with the
 * choice, and the others are read again from the user's own words. Secrets are taken out here; the record stays on the device that made it.
 */
export function workRecord({ observations = [], calls = [], effects = {}, limits = {}, messageId = '', at = '' } = {}) {
  const given = new Map((Array.isArray(calls) ? calls : []).filter(call => call?.id).map(call => [String(call.id), call.arguments]));
  const steps = (Array.isArray(observations) ? observations : []).flatMap(row => {
    // The lines of a result list are in the output of the search itself.
    if (row?.type === 'source') return READ.has(row.reading) && row.text ? [{ page: safe(row.url, 1000), reading: row.reading, result: safe(row.text, LIMITS.resultChars) }] : [];
    if (row?.type === 'handoff') return [{ member: safe(row.name, 100), result: safe(row.text, LIMITS.resultChars) }];
    if (row?.type !== 'tool' || row.executed !== true) return [];
    const args = given.get(String(row.id)) ?? row.binding;
    return [{ tool: safe(row.name, 100), ...(args === undefined ? {} : { arguments: safe(args, LIMITS.argumentChars) }), ok: row.ok === true,
      ...(['read', 'compute', 'none', undefined].includes(row.effect) ? {} : { changes: true }), ...(row.output ? { result: safe(row.output, LIMITS.resultChars) } : {}) }];
  });
  const prints = rows => [...new Set((Array.isArray(rows) ? rows : []).filter(value => typeof value === 'string' && value.length <= 256))].slice(-256);
  return { version: 1, messageId: String(messageId), at: String(at), steps: fit(steps, LIMITS.recordChars),
    effects: { successful: prints(effects?.successful), uncertain: prints(effects?.uncertain) }, limits: LASTING.filter(name => limits?.[name] === true) };
}

/**
 * The saved work for the turn that answers; null when there is none. `instructions` is null when nothing had been
 * done. `limits` hold when the user tapped an answer: its words are the Agent's and cannot lift what the user has
 * ruled out. What the user writes in their own words is read together with their earlier messages instead.
 * `observations` put the saved steps on the record of the new turn, so that an answer which rests on them, or says
 * what was carried out, is judged by all that was done.
 */
export function resumedWork(record, { choices = null, text = '', maxChars = LIMITS.recordChars } = {}) {
  if (record?.version !== 1) return null;
  const steps = fit(Array.isArray(record.steps) ? record.steps : [], Math.min(LIMITS.recordChars, Math.max(LIMITS.shortResultChars, maxChars)));
  const picked = Boolean(pickedOption(choices, text));
  const observations = steps.map((row, index) => ({ id: `earlier:${index}`, earlier: true, ok: row.ok !== false, executed: !row.member,
    ...(row.page ? { type: 'source', url: row.page, reading: row.reading, text: row.result } : row.member ? { type: 'handoff', name: row.member, text: row.result }
      : { type: 'tool', name: row.tool, effect: row.changes ? 'write' : 'read', output: row.result || '', ...(row.arguments ? { binding: row.arguments } : {}) }) }));
  return { instructions: steps.length ? POLICY.resumeInstruction + '\n' + JSON.stringify(steps) : null, picked, observations,
    effects: { successfulEffects: record.effects?.successful || [], uncertainEffects: record.effects?.uncertain || [], continued: true },
    limits: picked ? Object.fromEntries((Array.isArray(record.limits) ? record.limits : []).filter(name => LASTING.includes(name)).map(name => [name, true])) : {} };
}

/** For Hosts behind the JSON bridge. */
export function askUserOperation({ action, ...input } = {}) {
  switch (action) {
    case 'definition': return mayAsk(input.messages, { inputTokens: input.inputTokens }) ? ASK_USER_DEFINITION : null;
    case 'room': return roomForChoices(input.inputTokens);
    case 'ask': return askedQuestion(input.arguments, { worked: input.worked === true, written: input.reply });
    case 'alone': return ASK_USER_ALONE;
    case 'reply': return questionReply(input.reply, input.choices);
    case 'suggest': return suggestedNext(input.reply, { state: input.state, outcome: input.outcome });
    case 'normalize': return normalizeChoices(input.choices);
    case 'forModel': return messageForModel(input.content, input.choices);
    case 'text': return choicesAsText(input.content, input.choices, { spoken: input.spoken === true });
    case 'record': return workRecord(input.work);
    case 'resume': return resumedWork(input.record, { choices: input.choices, text: input.text, maxChars: input.maxChars });
    default: throw Object.assign(new Error('Unknown ask_user action.'), { code: 'UNKNOWN_OPERATION' });
  }
}
