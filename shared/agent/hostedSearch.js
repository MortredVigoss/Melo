// Credential values never enter Core. Hosts supply opaque credential/account digests.
export function connectionIdentity(input = {}) {
  return JSON.stringify([input.authMode || '', input.protocol || '', String(input.endpoint || '').trim().replace(/\/+$/u, ''),
    String(input.model || '').trim(), input.credentialFingerprint || '', input.accountFingerprint || '']);
}

export function hostedCapability(proof, fingerprint, now) {
  const age = now - Number(proof?.checkedAt);
  return { status: proof?.version === 1 && proof.status === 'verified' && proof.fingerprint === fingerprint && Number.isFinite(age) && age >= 0 && age < 86_400_000 ? 'verified' : 'unknown' };
}

/**
 * The messages of a Responses reply that are its answer. The service labels what the model says on the way,
 * before it searches, `commentary`, and the answer `final_answer`. Until 2026-12-26 nobody read the label and
 * both were delivered as one text: the same advice stood in the answer twice. Without an answer, what was said
 * on the way is all there is.
 */
export function answerMessages(items = []) {
  const messages = (Array.isArray(items) ? items : []).filter(item => item?.type === 'message');
  return messages.some(item => item.phase === 'final_answer') ? messages.filter(item => item.phase !== 'commentary') : messages;
}

export function hostedSearchReceipt({ items = [], text = '' } = {}) {
  const completed = items.filter(item => item?.type === 'web_search_call' && item.status === 'completed');
  const messages = answerMessages(items).flatMap(item => item.content || []);
  const cited = messages.flatMap(part => (part.annotations || []).filter(annotation => annotation.type === 'url_citation'));
  // A page the search opened is named by its own step, not in any list of candidates. Until 2026-12-26 it was
  // recorded nowhere, and what the Agent had read there counted as never read.
  const opened = completed.map(item => item.action).filter(action => ['open_page', 'find_in_page'].includes(action?.type)).map(action => ({ url: action.url, opened: true }));
  const listed = rows => {
    const byUrl = new Map();
    for (const row of rows) if (typeof row?.url === 'string' && /^https?:\/\/[^\s]+$/iu.test(row.url)) {
      const known = byUrl.get(row.url), title = String(row.title || known?.title || row.url).slice(0, 200);
      byUrl.set(row.url, { url: row.url.slice(0, 4000), title, ...(row.opened || known?.opened ? { opened: true } : {}) });
    }
    return [...byUrl.values()].slice(0, 16);
  };
  const sources = listed([...cited, ...opened, ...completed.flatMap(item => item.action?.sources || [])]);
  const body = (text || messages.map(part => typeof part.text === 'string' ? part.text : '').join('\n')).slice(0, 100_000);
  // Under the answer stand the pages it cites. The others the search came across belong to the record of the run.
  const links = listed(cited).filter(source => !body.includes(source.url)).map(source => `[${source.title.replace(/[\[\]\\\n\r]/gu, ' ')}](<${source.url.replace(/[<>]/gu, character => encodeURIComponent(character))}>)`);
  return { verified: completed.length > 0, sources, freshness: 'unknown',
    answer: body + (links.length ? '\n\nSources:\n' + links.join('\n') : ''),
    evidence: 'Provider-reported completed Search and source URLs only; individual pages and live business status were not independently verified.' };
}

export function hostedSearchProof({ receipt, fingerprint, now }) {
  return { version: 1, status: receipt?.verified === true ? 'verified' : 'unknown', fingerprint, checkedAt: now };
}
