import { AGENT_LOOP_CONTRACT, contractRegExp, fillTemplate } from './loopContract.js';
import { messageForModel, choicesAsText, normalizeChoices, questionOf } from './choices.js';
import { settleOpenClaim } from './openClaim.js';

// How the Agent asks the user something, shared by all Hosts (2026-12-26).
//
// `ask_user` is answered by the host, only when it is called alone. It ends the turn (goal.js `askedGoal`):
// nothing waits in memory for the answer, which may come tomorrow or after a restart. What the turn had done
// is saved on the device that did it (`workRecord`) and given back to the turn that answers (`resumedWork`),
// whether the user tapped or wrote. The host drops the record once an answer has been delivered.
//
// The record holds no limits. What the user had ruled out is read again from their own words together with the
// answer (interpretation/request.js): a limit that only put off acting until they had chosen has ended, any other holds.
const POLICY = AGENT_LOOP_CONTRACT.choices, LIMITS = POLICY.limits, { fields } = POLICY.tool;
export const ASK_USER_NAME = POLICY.tool.name;
export const ASK_USER_ALONE = POLICY.tool.aloneOutput;
export const mixedQuestion = names => names.length > 1 && names.includes(ASK_USER_NAME);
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
 * The Agent's call, checked. `worked`: whether this turn used a tool before it asked. Writing out what the answers
 * stand for is work as well, whether or not the Agent says that they are plans; `written` is that text.
 */
export function askedQuestion(args, { worked = false, written = '' } = {}) {
  const refuse = problem => ({ ok: false, output: fillTemplate(POLICY.tool.invalidTemplate, { problem }) });
  if (typeof args?.question !== 'string' || !args.question.trim()) return refuse('the question is empty.');
  const text = String(written || '').replace(/\s+/gu, ' ').trim();
  if (args.plans === true && !text) return refuse('the plans are not written out in the text of this response.');
  // None is dropped silently: the answers have to be those of the text.
  if (args.options?.length > LIMITS.maxOptions) return refuse(`it has more than ${LIMITS.maxOptions} answers.`);
  const choices = normalizeChoices({ kind: 'question', question: args.question, options: args.options });
  if (choices && (worked || args.plans === true || choices.options.every(row => text.includes(row.label)))) choices.worked = true;
  return choices ? { ok: true, choices } : refuse(`it needs ${LIMITS.minOptions} to ${LIMITS.maxOptions} different answers.`);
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
const READ = new Set(['extracted', 'partial', 'provider']);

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
 * completion.js, `calls` the arguments the host kept of its calls and `effects` the fingerprints of the reducer.
 * Secrets are taken out here; the record stays on the device that made it.
 */
export function workRecord({ goalState, observations = [], calls = [], effects = {}, messageId = '', scope = '', at = '' } = {}) {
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
  // Do not store a draft, the whole goal or member messages in a handoff.
  const doubts = goalState?.independentReview?.doubts?.slice(0, 8).map(row => ({
    statement: safe(row.statement, 300), problem: safe(row.problem, 600), basis: safe(row.basis, 300),
  }));
  const risk = goalState?.highRisk || goalState?.urgent || doubts?.length ? { highRisk: true,
    ...(goalState?.urgent && { urgent: true }), ...(doubts?.length && { independentReview: { doubts } }) } : null;
  return { version: 1, ...(risk && { risk }), messageId: String(messageId), ...(typeof scope === 'string' && scope ? { scope } : {}), at: String(at), steps: fit(steps, LIMITS.recordChars),
    effects: { successful: prints(effects?.successful), uncertain: prints(effects?.uncertain) } };
}

/**
 * The saved work for the turn that answers; null when there is none. `instructions` is null when nothing had been
 * done. `earlier` distinguishes context from the new turn's execution receipts.
 * This never lifts the replay fence for actions that already took place.
 */
export function resumedWork(record, { questionId, scope, maxChars = LIMITS.recordChars } = {}) {
  if (record?.version !== 1 || typeof questionId !== 'string' || !questionId || record.messageId !== questionId) return null;
  // A new recipient, changed grants, or an older record can still prevent
  // duplicate actions. Only the original scope may see the saved contents.
  const same = typeof scope === 'string' && scope.length > 0 && record.scope === scope;
  const steps = fit(same && Array.isArray(record.steps) ? record.steps : [], Math.min(LIMITS.recordChars, Math.max(LIMITS.shortResultChars, maxChars)));
  const observations = steps.map((row, index) => ({ id: `earlier:${index}`, earlier: true, ok: row.ok !== false, executed: !row.member,
    ...(row.page ? { type: 'source', url: row.page, reading: row.reading, text: row.result } : row.member ? { type: 'handoff', name: row.member, text: row.result }
      : { type: 'tool', name: row.tool, effect: row.changes ? 'write' : 'read', output: row.result || '', ...(row.arguments ? { binding: row.arguments } : {}) }) }));
  return { ...(record.risk?.highRisk && { risk: same ? record.risk : { highRisk: true } }),
    instructions: steps.length ? POLICY.resumeInstruction + '\n' + JSON.stringify(steps) : null, observations,
    effects: { successfulEffects: record.effects?.successful || [], uncertainEffects: record.effects?.uncertain || [], continued: true } };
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
    case 'resume': return resumedWork(input.record, { questionId: input.questionId, scope: input.scope, maxChars: input.maxChars });
    default: throw Object.assign(new Error('Unknown ask_user action.'), { code: 'UNKNOWN_OPERATION' });
  }
}
