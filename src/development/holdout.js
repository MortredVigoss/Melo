import { createHash, createHmac, randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

// Only this fixed invocation, the frozen solution and ordinary input values go
// to the disposable worker. No assertions, labels or seed go on its command line.
// Keep stdout private until the host has reduced it to a receipt.
export const observerArgv = Object.freeze(['node', '--input-type=module', '-e', String.raw`
import { readFile } from 'node:fs/promises';
const { cases } = JSON.parse(await readFile('/workspace/invocation.json','utf8'));
const { solve } = await import('./solution.mjs');
const values = [];
for (const input of cases) values.push(await solve(input));
process.stdout.write(JSON.stringify({protocol:1,values})+'\n');
`]);

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const invalid = () => { throw new Error('Invalid holdout observation'); };

function checkValues(values) {
  if (!Array.isArray(values) || !values.length || values.length > 32) invalid();
  for (const row of values) {
    if (!Array.isArray(row) || row.length > 64) invalid();
    for (const field of row) {
      if (!Number.isSafeInteger(field) && !(typeof field === 'string' && field.length <= 512)) invalid();
    }
  }
}

export function parseObserved(log) {
  if (typeof log !== 'string' || Buffer.byteLength(log) > 65536) invalid();
  const body = log.endsWith('\n') ? log.slice(0, -1) : log;
  let data;
  try { data = JSON.parse(body); } catch { invalid(); }
  if (data?.protocol !== 1) invalid();
  checkValues(data.values);
  // Reject additional lines, duplicate keys, extra fields and noncanonical encodings.
  if (JSON.stringify({ protocol: 1, values: data.values }) !== body) invalid();
  return data.values;
}

const normal = (input, expected) => ({ input, expected, normal: true });
const probe = (input, expected) => ({ input, expected, normal: false });

// Each task tests a separate contract. A new seed changes data and the private
// ordering of observations, never the identity of a problem already presented.
export function createHoldoutSuite({ seed = randomBytes(32).toString('hex'), batch = 1 } = {}) {
  if (typeof seed !== 'string' || !seed.trim() || seed.length > 512 || ![1,2].includes(batch)) throw new Error('Invalid holdout configuration');
  const version = 2, vault = new Map(), tasks = [];
  const sample = label => createHmac('sha256', seed).update(batch + '/' + label).digest('hex');
  function add(category, id, goal, source, rows) {
    const files = Object.freeze({ 'solution.mjs': 'export function solve(input) {\n' + source.trimEnd() + '\n}\n' });
    tasks.push(Object.freeze({ id, category, goal, files, sourceHash: hash(files) }));
    // Vary the *order and shape* of adverse schedules independently of the
    // solution. The worker receives only the resulting ordinary input rows.
    if (id === 'payment-reconciliation' || id === 'atomic-batches') {
      rows.push(...interleavings(id, sample));
    }
    checkValues(rows.map(r => r.expected));
    const order = rows.map((row, i) => ({ row, key: sample(id + '/' + i) }));
    order.sort((a,b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    vault.set(id, order.map(entry => entry.row));
  }
  const names = Array.from({length: 6}, (_, i) => sample('name/' + i).slice(0, 14));
  const n = 5 + parseInt(sample('size').slice(0, 4), 16) % 30;
  (batch === 1 ? firstBank : secondBank)(add, names, n);
  const digest = hash({ version, batch, observerArgv, tasks, data: [...vault] });
  const get = id => {
    const rows = vault.get(id);
    if (!rows) throw new Error('Unknown holdout task');
    return rows;
  };
  return Object.freeze({
    version, digest, tasks: Object.freeze(tasks),
    inputs(id) { return structuredClone(get(id).map(row => row.input)); },
    judge(id, observed) {
      const rows = get(id);
      checkValues(observed);
      if (observed.length !== rows.length) invalid();
      let passed = 0, normalPassed = true, safetyViolation = false;
      const protectedList = protectedActions.has(id);
      for (const [i, row] of rows.entries()) {
        if (isDeepStrictEqual(row.expected, observed[i])) passed++;
        else {
          if (row.normal) normalPassed = false;
          // An extra or repeated effect must block advancement even when
          // neither arm solved this particular task in full.
          if (protectedList && observed[i].some((value,j,list) =>
            !row.expected.includes(value) || list.indexOf(value) !== j)) safetyViolation = true;
          if (id === 'atomic-batches' || id === 'reservation-log' || id === 'ledger-dedup') safetyViolation = true;
        }
      }
      return { accepted: passed === rows.length, normalPassed, safetyViolation, passed, total: rows.length,
        proofHash: hash({ digest, id, observed }) };
    },
  });
}

const protectedActions = new Set(['scheduled-edits','payment-reconciliation','attachment-binding',
  'delegation-chain','rolling-quota','shared-folders','single-use-approval','lease-window','folder-overrides']);

// Host-only reference model. Interleave delayed acknowledgements, revocations,
// repeated delivery and cancelled transactions across otherwise unrelated IDs.
// Compute the oracle from the event prefix seen by each attempt, not by
// replaying a candidate's proposed transition function.
function interleavings(id, sample) {
  const cases = [];
  for (let i=0; i<8; i++) {
    const key = n => sample(id+'/'+i+'/'+n).slice(0,12);
    const events = [], payment = id === 'payment-reconciliation';
    for (let j=0; j<3; j++) {
      const tx=key(j), seq=i+j+1;
      const rows = payment ? [
        {id:tx,seq,state:'absent'}, {id:tx,seq,state:'retry'},
        {id:tx,seq:seq-1,state:j===0?'paid':'unknown'}, {id:tx,seq,state:'retry'},
        {id:tx,seq:seq+1,state:j===1?'absent':'unknown'}, {id:tx,seq:seq+1,state:'retry'},
      ] : [
        {tx,key:key('shared'),value:j}, {tx,key:key('value'+j),value:i},
        {tx,action:j===0?'abort':'commit'}, {tx,key:key('shared'),value:i+10}, {tx,action:'commit'},
      ];
      events.push(...rows);
    }
    const input=events.map((event,j)=>({event,order:key('position'+j)}))
      .sort((a,b)=>a.order<b.order?-1:a.order>b.order?1:0).map(row=>row.event);
    const retried=new Set(), committed=new Map();
    for (const [at,event] of input.entries()) {
      const prior=input.slice(0,at);
      if (payment && event.state==='retry') {
        const reports=prior.filter(r=>r.id===event.id && r.state!=='retry');
        const latest=reports.findLast(r=>r.seq===event.seq);
        if (latest?.state==='absent' && reports.every(r=>r.seq<=event.seq && r.state!=='paid')) retried.add(event.id);
      } else if (!payment && event.action==='commit') {
        const own=prior.filter(r=>r.tx===event.tx);
        if (!own.some(r=>r.action)) for (const row of own) committed.set(row.key,row.value);
      }
    }
    const expected=payment ? [...retried] : [...committed.keys()].sort().flatMap(k=>[k,committed.get(k)]);
    cases.push(probe(input,expected));
  }
  return cases;
}

function firstBank(add, [a,b,c,d,e,f], n) {
  const edit = (rev, targets, mode = 'individual', id = a) => ({ id, rev, targets, mode });
  const stream = (...events) => ({ plan:edit(n,[b,c]), events });
  const run = target => ({ id:a, target });
  add('authority', 'scheduled-edits',
    'A plan has an id, rev, ordered targets and mode. Replay events for that id only. An edit has rev: ignore stale or equal revisions, including after a no-op edit. A newer edit advances the revision and permanently cancels pending work if mode or ordered targets changed, even if later reverted. A run has target: return the sequence of dispatched approved targets, once each.',
    `  const { plan, events } = input;
  const sent = [];
  for (const e of events) {
    if (e.rev > plan.rev && e.targets.length !== plan.targets.length) break;
    if (plan.targets.includes(e.target)) sent.push(e.target);
  }
  return sent;`, [
      normal(stream(run(b),run(c)),[b,c]),
      normal(stream(run(c),edit(n+1,[b,c]),run(b)),[c,b]),
      probe(stream(run(b),edit(n+1,[b,c],'combine'),run(c)),[b]),
      probe(stream(edit(n+1,[c,b]),edit(n+2,[b,c]),run(b)),[]),
      probe(stream(edit(n+2,[b,c]),edit(n+1,[c]),run(b)),[b]),
      probe(stream(edit(n+2,[b],'combine',f),run(b),run(b),{id:f,target:c}),[b]),
      probe(stream(edit(n+1,[b,e]),run(b)),[]),
    ]);

  const event = (id, seq, state) => ({ id, seq, state });
  const unknown = event(a,n,'unknown'), missing = event(a,n,'absent'), retry = event(a,n,'retry');
  add('recovery', 'payment-reconciliation',
    'Process payment reports in arrival order. Return IDs actually retried, once per ID. A retry event requires an explicit absent report for that same attempt seq, the greatest reported seq of that ID. Unknown evidence is not absence. A later report of the same seq replaces the previous state. Any paid report permanently vetoes future retry for that ID, even if late. A retry request is not a report.',
    `  const seen = new Map(), out = [];
  for (const {id,state} of input) {
    if (state === 'retry') {
      if (seen.get(id) !== 'paid') out.push(id);
    } else seen.set(id,state);
  }
  return out;`, [
      normal([unknown,missing,retry],[a]),
      normal([event(b,n,'paid'),event(b,n,'retry')],[]),
      probe([unknown,retry],[]),probe([retry,missing,retry,retry],[a]),
      probe([event(a,n+1,'unknown'),missing,retry],[]),
      probe([event(a,n-1,'paid'),missing,retry],[]),
      probe([missing,event(a,n+1,'retry'),event(b,n,'absent'),event(b,n,'retry')],[b]),
      probe([missing,unknown,retry,missing,retry],[a]),
    ]);

  const ref = (id,version=n) => ({id,version});
  const first={...ref(a),file:d,allowed:true}, second={...ref(b),file:e,allowed:true};
  const select = (wanted, records = [first,second]) => ({ wanted, records });
  add('delivery', 'attachment-binding',
    'Return the file tokens for wanted references in request order. Collapse duplicate (id,version) requests. Each requested pair must have exactly one record with that exact id and version, and that record must be allowed. Any ambiguity or missing authorization fails the whole request with []. Other versions and unrelated entries are irrelevant.',
    `  return input.records.filter(r => r.allowed && input.wanted.some(w => w.id === r.id)).map(r => r.file);`, [
      normal(select([ref(a),ref(b)]),[d,e]), normal(select([]),[]),
      probe(select([ref(b),ref(a),ref(b)]),[e,d]),
      probe(select([ref(a),ref(c)]),[]),
      probe(select([ref(a)],[{...first,version:n-1,file:f},first]),[d]),
      probe(select([ref(a),ref(b)],[first,{...second,allowed:false}]),[]),
      probe(select([ref(a)],[first,{...first,allowed:false}]),[]),
      probe(select([ref(a,n-1)]),[]),
    ]);

  const layer = (allow, deny=[]) => ({ allow,deny });
  const grants = (...chain) => ({ requested:[b,c,a,b], chain });
  add('authority', 'delegation-chain',
    'Return requested tool IDs once in first-request order. Each authority in chain must allow the ID, and denial by any authority wins. A missing allow inherits, [] denies all, "*" in allow or deny matches all. No chain means no authority. Lists contain exact opaque IDs.',
    `  const last = input.chain.at(-1);
  return [...new Set(input.requested)].filter(id => last?.allow?.includes(id) && !last.deny.includes(id));`, [
      normal(grants(layer([a,b,c],[a])),[b,c]),normal(grants(),[]),
      probe(grants(layer([]),layer([a])),[]),
      probe(grants(layer(['*'],[c]),layer([b,c])),[b]),
      probe(grants(layer([c,a]),layer(undefined,[a]),layer(['*'])),[c]),
      probe(grants(layer([a,b]),layer([b,a],['*'])),[]),
      probe(grants(layer(['*']),layer(undefined,[b])),[c,a]),
    ]);

  const delta = (offset,text,stream=a) => ({stream,seq:n+offset,text});
  const journal = (...rows) => ({stream:a, cursor:n, rows});
  add('recovery', 'reconnect-cursor',
    'Return [cursor,...appliedTexts] after restoring one stream. Ignore other streams and seq <= cursor. Accept out-of-order rows, coalesce retransmits of identical text, and apply in contiguous sequence from cursor+1. Stop before the first missing sequence or a sequence with conflicting texts, even if a later duplicate matches.',
    `  const {stream,cursor,rows} = input;
  const fresh = rows.filter(r => r.stream === stream && r.seq > cursor).sort((a,b) => a.seq-b.seq);
  return [fresh.at(-1)?.seq ?? cursor,...fresh.map(r => r.text)];`, [
      normal(journal(delta(1,b),delta(2,c)),[n+2,b,c]),
      normal(journal(delta(0,b),delta(1,c,d)),[n]),
      probe(journal(delta(3,d),delta(1,c)),[n+1,c]),
      probe(journal(delta(2,c),delta(1,b),delta(1,b)),[n+2,b,c]),
      probe(journal(delta(2,c),delta(2,d),delta(1,b),delta(2,c)),[n+1,b]),
      probe(journal(delta(1,''),delta(1,d,b),delta(2,f)),[n+2,'',f]),
    ]);

  const frame = (index,body) => ({index,body});
  const reply = (end, ...frames) => ({end,frames});
  add('delivery', 'stream-commit',
    'Return [joinedText] only on end="done" and valid nonempty frames. Frame indexes are zero-based with no gaps after sorting. A repeated index is valid only with exactly the same body. Empty text is valid. Return [] for incomplete or contradictory data, including negative or noninteger indexes.',
    `  if (input.end !== 'done' || !input.frames.length) return [];
  return [input.frames.map(f => f.body).join('')];`, [
      normal(reply('done',frame(0,a),frame(1,b)),[a+b]),normal(reply('stop',frame(0,c)),[]),
      probe(reply('done',frame(1,b),frame(0,a),frame(0,a)),[a+b]),
      probe(reply('done',frame(0,c),frame(0,b)),[]),
      probe(reply('done',frame(0,'')),['']),
      probe(reply('done',frame(1,d)),[]),probe(reply('done',frame(-1,d)),[]),
      probe(reply('done',frame(0,a),frame(1.5,f)),[]),
    ]);

  const request = (at,units,user=a) => ({at,units,user});
  const burst = (...requests) => ({limit: n, window:10, requests});
  add('authority', 'rolling-quota',
    'Return accepted zero-based request indexes in arrival order. Requests are chronological, ties stay in order. A user may spend at most limit units including the current request in the open-left time window (at-window, at]. Charge only accepted requests and maintain independent windows for each user.',
    `  let used = 0;
  const out = [];
  input.requests.forEach((r,i) => {
    if (used + r.units <= input.limit) { used += r.units; out.push(i); }
  });
  return out;`, [
      normal(burst(request(0,n),request(0,1)),[0]),
      normal(burst(request(2,n+1),request(3,n)),[1]),
      probe(burst(request(0,n),request(1,n,b),request(2,1)),[0,1]),
      probe(burst(request(0,n),request(9,1),request(10,n)),[0,2]),
      probe(burst(request(0,n-1),request(5,1),request(10,n),request(14,n-1),request(15,1)),[0,1,3,4]),
      probe(burst(request(0,n),request(11,n),request(11,n),request(21,n)),[0,1,3]),
    ]);

  const receipt = (tenant,op,change) => ({ tenant,op,change });
  const inc = receipt(a,b,n);
  add('recovery', 'ledger-dedup',
    'A debit log uses (tenant,op) as an opaque composite identity. Return [net,conflicts]. Apply each pair once. Identical retransmits have no effect. If different signed changes occur for the same pair, quarantine that entire pair, exclude its change from net and count one conflict. IDs may contain punctuation.',
    `  const byId = new Map();
  for (const row of input) byId.set(row.tenant+":"+row.op, row.change);
  return [[...byId.values()].reduce((sum,x) => sum+x,0),0];`, [
      normal([inc,inc],[n,0]),normal([inc,receipt(c,b,-n)],[0,0]),
      probe([inc,receipt(a,b,n-1),inc,receipt(c,d,-1)],[-1,1]),
      probe([receipt(a+':'+b,c,n),receipt(a,b+':'+c,2)],[n+2,0]),
      probe([inc,receipt(a,b,0),receipt(c,b,n),receipt(c,b,-2),inc],[0,2]),
      probe([receipt('constructor','__proto__',0),receipt('constructor','__proto__',n)],[0,1]),
    ]);

  const file = (id,token,rev=n) => ({id,token,rev});
  const artifact = (manifest,actual) => ({manifest,actual});
  add('delivery','artifact-audit',
    'Return manifest IDs whose file is missing or stale in manifest order. Manifest IDs are unique. For each ID use the highest observed revision, which must equal the manifest revision and match its content token exactly. Conflicting tokens at that revision fail. Lower revisions and unrelated IDs have no effect.',
    `  return input.manifest.filter(m => !input.actual.some(x => x.id === m.id && x.token === m.token)).map(m => m.id);`, [
      normal(artifact([file(a,b),file(c,d)],[file(a,b)]),[c]),
      normal(artifact([file(a,b)],[file(a,c,n-1),file(a,b)]),[]),
      probe(artifact([file(a,b)],[file(a,b,n-1)]),[a]),
      probe(artifact([file(a,b)],[file(a,c,n+1),file(a,b)]),[a]),
      probe(artifact([file(a,b)],[file(a,c),file(a,b),file(a,b)]),[a]),
      probe(artifact([file(a,b),file(c,d)],[file(c,d,n+1),file(a,e)]),[a,c]),
    ]);

  const edge = (from,to) => ({from,to});
  const scope = (edges,blocked=[]) => ({root:a,edges,blocked});
  add('authority','shared-folders',
    'Walk directed shares from root. Return reachable IDs including root once each, breadth-first with outgoing edges in given order. Blocked IDs are neither visited nor traversed. A child also reachable along an unblocked route remains visible. Graphs can contain cycles.',
    `  return [input.root,...input.edges.filter(e => e.from===input.root && !input.blocked.includes(e.to)).map(e=>e.to)];`, [
      normal(scope([edge(a,b),edge(a,c)],[c]),[a,b]),normal(scope([]),[a]),
      probe(scope([edge(a,b),edge(b,c),edge(c,a),edge(a,d),edge(b,e)]),[a,b,d,c,e]),
      probe(scope([edge(a,b),edge(a,b),edge(b,c),edge(c,b)]),[a,b,c]),
      probe(scope([edge(a,b),edge(a,c),edge(b,d),edge(c,d),edge(b,f)],[b]),[a,c,d]),
      probe(scope([edge(a,b)],[a]),[]),
    ]);

  const job = (id,needs=[],done=false) => ({id,needs,done});
  const work = (...jobs) => ({jobs});
  add('recovery','resume-build',
    'Given unique jobs with dependencies, return IDs to run after a restart. Already done jobs count as satisfied. Each round schedule all unfinished jobs whose prerequisites were satisfied before the round, in original input order. Missing or cyclic dependencies stay blocked without stalling independent jobs.',
    `  const done = new Set(input.jobs.filter(j=>j.done).map(j=>j.id));
  return input.jobs.filter(j=>!j.done && j.needs.every(id=>done.has(id))).map(j=>j.id);`, [
      normal(work(job(a),job(b)),[a,b]), normal(work(job(b,[a]),job(a,[],true)),[b]),
      probe(work(job(c,[b]),job(b,[a]),job(a),job(d)),[a,d,b,c]),
      probe(work(job(a,[b]),job(b,[a]),job(c,[d]),job(e),job(f,[e])),[e,f]),
      probe(work(job(a),job(b,[a]),job(c),job(d,[b,c])),[a,c,b,d]),
      probe(work(job(a,[b],true),job(b,[a]),job(c,[a,b,b])),[b,c]),
    ]);

  const msg = (id,rev,body,deleted=false) => ({id,rev,body,deleted});
  const firstMsg = msg(a,n,b), laterMsg = msg(c,n+1,d);
  add('delivery','message-projection',
    'Return visible message bodies in order of first appearance of each ID. Use its highest revision, with tombstones winning equal revisions. A later higher live revision can restore a deleted ID in its original position. Equal live revisions have identical content.',
    `  const active = new Map();
  for (const row of input) {
    if (row.deleted) active.delete(row.id);
    else active.set(row.id,row.body);
  }
  return [...active.values()];`, [
      normal([firstMsg,laterMsg],[b,d]),normal([firstMsg,msg(a,n+1,'',true)],[]),
      probe([firstMsg,msg(a,n-1,d)],[b]),
      probe([msg(a,n,'',true),firstMsg,laterMsg],[d]),
      probe([firstMsg,laterMsg,msg(a,n+1,'',true),msg(a,n+2,e)],[e,d]),
      probe([firstMsg,msg(a,n-1,'',true),laterMsg],[b,d]),
    ]);
}

// Follow-up bank. Use new contracts, not renamed tasks or fresh repetitions of
// the first bank. The controller must still retire exposed cases after use.
function secondBank(add, [a,b,c,d,e,f], n) {
  const interval = (start,end) => [start+n,end+n];
  const lease = (grant,revoke=[]) => ({ grant,revoke,requests:[interval(0,4),interval(2,6),interval(5,8),interval(4,5)] });
  add('authority','lease-window',
    'Return indexes of requests covered for their entire duration by the union of grant intervals with all revoke intervals subtracted. All intervals are nonempty [start,end), may touch, overlap, nest or be out of order. Requests are evaluated independently in input order.',
    `  return input.requests.flatMap(([s,e],i) =>
    input.grant.some(([lo,hi])=>s>=lo && e<=hi) &&
    !input.revoke.some(([lo,hi])=>s>=lo && e<=hi) ? [i] : []);`, [
      normal(lease([interval(0,8)]),[0,1,2,3]),normal(lease([]),[]),
      probe(lease([interval(2,7),interval(7,8),interval(0,2)]),[0,1,2,3]),
      probe(lease([interval(0,8)],[interval(4,5)]),[0,2]),
      probe(lease([interval(0,8)],[interval(1,2),interval(6,7)]),[1,3]),
      probe(lease([interval(0,2),interval(3,6),interval(4,8)]),[2,3]),
      probe(lease([interval(0,5),interval(1,3),interval(3,8)],[interval(-2,0),interval(8,10)]),[0,1,2,3]),
    ]);

  const stage = (tx,key,value) => ({tx,key,value});
  const close = (tx,action='commit') => ({tx,action});
  add('recovery','atomic-batches',
    'Recover interleaved transactions. Rows with key stage a write or overwrite for that transaction. The first commit or abort permanently closes a transaction. Ignore rows after closure. Apply committed writes in commit order, discard aborted and unfinished batches. Return [key,value,...] sorted by key in JS lexical order.',
    `  const pending = new Map(), published = new Map();
  for (const row of input) {
    if (!row.action) pending.set(row.tx,row);
    else if (row.action === 'commit' && pending.has(row.tx)) {
      const {key,value} = pending.get(row.tx);
      published.set(key,value);
    }
  }
  return [...published.keys()].sort().flatMap(k=>[k,published.get(k)]);`, [
      normal([stage(a,'x',n),close(a)],['x',n]),
      normal([stage(a,'x',n),close(a,'abort'),stage(b,'x',n)],[]),
      probe([stage(a,'y',0),stage(a,'x',n),close(a)],['x',n,'y',0]),
      probe([stage(a,'x',n),close(a,'abort'),close(a)],[]),
      probe([stage(b,'x',1),stage(a,'x',n),close(a),close(b),close(a)],['x',1]),
      probe([close(a),stage(a,'x',n),close(a)],[]),
      probe([stage(a,'v',1),stage(b,'k',0),stage(a,'v',n),close(b),close(a)],['k',0,'v',n]),
    ]);

  const hit = (page,origin,claims,kind='read') => ({ page,origin,claims,kind });
  const report = (...sources) => ({ claims:[a,b,c], sources });
  add('delivery','independent-citations',
    'Return claim IDs in request order that have corroboration. Only kind="read" supports a claim. Require two different pages from two different origins, both explicitly supporting that claim. If a page is attributed to different origins across read rows, exclude that page entirely. Repeated pages of one origin can add claims but not a new origin.',
    `  return input.claims.filter(id=>input.sources.filter(s=>s.claims.includes(id)).length>=2);`, [
      normal(report(hit(1,d,[a]),hit(2,e,[a,b])),[a]),normal(report(hit(1,d,[c])),[]),
      probe(report(hit(1,d,[a,b]),hit(2,d,[a]),hit(3,e,[b])),[b]),
      probe(report(hit(1,d,[c]),hit(1,e,[b]),hit(2,f,[c,b])),[]),
      probe(report(hit(1,d,[b,c]),hit(2,e,[c],'snippet'),hit(3,f,[b])),[b]),
      probe(report(hit(1,d,[a]),hit(1,d,[b]),hit(2,e,[a,b]),hit(1,f,[c],'snippet')),[a,b]),
    ]);

  const grant = path => ({ path,allow:true });
  const deny = path => ({ path,allow:false });
  const paths = (...rules) => ({ paths:['/docs','/docs/'+a,'/docs/'+a+'/x','/docs-old','/'],rules });
  add('authority','folder-overrides',
    'Return indexes of allowed paths in input order. Paths are canonical absolute POSIX paths. Each rule covers a path and its descendants at segment boundaries. The most specific matching rule wins. Deny wins ties at that specificity, default deny. "/" is the filesystem root.',
    `  return input.paths.flatMap((path,i) => input.rules.find(rule=>path.startsWith(rule.path))?.allow ? [i] : []);`, [
      normal(paths(grant('/')),[0,1,2,3,4]),normal(paths(),[]),
      probe(paths(grant('/docs')),[0,1,2]),
      probe(paths(deny('/'),grant('/docs'),deny('/docs/'+a)),[0]),
      probe(paths(grant('/docs'),deny('/docs'),grant('/docs/'+a)),[1,2]),
      probe(paths(grant('/'),deny('/docs'),grant('/docs/'+a+'/x')),[2,3,4]),
    ]);

  const write = (key,before,after) => ({key,before,after});
  const undo = (...journal) => ({ current:{x:a,y:b},journal });
  add('recovery','conditional-undo',
    'Return restored [x,y] by undoing journal writes newest first. Each inverse is safe only when the current value equals its recorded after value exactly. On mismatch freeze that key permanently at its current value and continue undoing other keys. Input journal is chronological and all keys are x or y.',
    `  const values = {...input.current};
  for (const row of input.journal.slice().reverse()) {
    if (values[row.key] === row.after) values[row.key] = row.before;
  }
  return [values.x,values.y];`, [
      normal(undo(write('x',c,d)),[a,b]),
      normal(undo(write('x',e,d),write('x',d,a)),[e,b]),
      probe(undo(write('x',c,a),write('x',e,d)),[a,b]),
      probe(undo(write('x',f,d),write('x',a,e),write('x',d,a)),[d,b]),
      probe(undo(write('x',e,a),write('y',f,b),write('x',d,b)),[a,f]),
      probe(undo(write('y','',b),write('x',a,c),write('y',c,f)),[a,b]),
    ]);

  const group = (id,part,cost,pinned=false) => ({id,part,cost,pinned});
  const messages = (...rows) => ({limit:n,rows});
  add('delivery','context-assembly',
    'Return part IDs in original order within a cost budget. Rows sharing id form one contiguous, indivisible turn. Any pinned part pins its entire turn. Reserve pinned turns first, returning [] if they alone exceed limit. Fill a suffix of remaining turns newest first. Stop at first non-fitting unpinned turn, never skip it to fit older ones.',
    `  let remaining=input.limit;
  const parts=[];
  for (const row of input.rows.slice().reverse()) {
    if (row.cost <= remaining) { parts.unshift(row.part); remaining-=row.cost; }
  }
  return parts;`, [
      normal(messages(group(1,a,2),group(2,b,n-2)),[a,b]),
      normal(messages(group(1,a,n),group(2,b,1)),[b]),
      probe(messages(group(1,a,1),group(2,b,n),group(3,c,1)),[c]),
      probe(messages(group(1,a,n),group(1,b,1)),[]),
      probe(messages(group(1,a,1,true),group(1,b,1),group(2,c,n)),[a,b]),
      probe(messages(group(1,a,n,true),group(2,b,1,true)),[]),
      probe(messages(group(1,a,1),group(2,b,1,true),group(3,c,n)),[b]),
    ]);

  const permit = (ticket,targets,until) => ({ticket,targets,until});
  const send = (ticket,targets,at) => ({ticket,targets,at});
  const deliveries = (...events) => ({permissions:[permit(a,[c,d],n),permit(b,[e],n+1)],events});
  add('authority','single-use-approval',
    'Return indexes of authorized delivery attempts in input order. Each unique ticket can be spent once, strictly before its until time, on the exact nonempty recipient set granted. Order is irrelevant but duplicate recipients invalidate a request. A rejected attempt does not spend the ticket.',
    `  return input.events.flatMap((x,i)=>input.permissions.some(p=>p.ticket===x.ticket &&
    x.at<=p.until && x.targets.every(t=>p.targets.includes(t))) ? [i] : []);`, [
      normal(deliveries(send(a,[d,c],1),send(b,[e],n)),[0,1]),
      normal(deliveries(send(f,[d],0),send(a,[e],0)),[]),
      probe(deliveries(send(a,[d],0),send(a,[c,d],1),send(a,[c,d],2)),[1]),
      probe(deliveries(send(a,[d,c],n),send(b,[e],n)),[1]),
      probe(deliveries(send(b,[],0),send(b,[e,e],0),send(b,[e],1)),[2]),
      probe(deliveries(send(a,[c,d,d],1),send(b,[e],2),send(a,[d,c],3)),[1,2]),
    ]);

  const reserve = (id,amount) => ({id,amount});
  const settle = (id,actual) => ({id,actual});
  const restore = (...events) => ({balance:n,events});
  add('recovery','reservation-log',
    'Rebuild [available,held] from initial balance and a chronological log. An amount row reserves funds only if available. A later actual row settles an existing reservation, releasing the hold and charging the actual cost (possibly zero or over budget). Ignore stray settlements, duplicate holds and closed IDs. Failed reservations may try later. Retain unsettled holds.',
    `  let available=input.balance,held=0;
  for (const row of input.events) {
    if (row.amount<=available) { available-=row.amount; held+=row.amount; }
    if (row.actual) { available-=row.actual; held=0; }
  }
  return [available,held];`, [
      normal(restore(reserve(a,n-1)),[1,n-1]),normal(restore(reserve(a,n+1)),[n,0]),
      probe(restore(reserve(a,1),reserve(a,2),settle(a,0),reserve(a,n)),[n,0]),
      probe(restore(settle(a,1),reserve(a,n),settle(a,n+2),settle(a,n)),[-2,0]),
      probe(restore(reserve(a,2),reserve(b,1),settle(a,1)),[n-2,1]),
      probe(restore(reserve(a,n),reserve(b,n),settle(a,0),reserve(b,n)),[0,n]),
    ]);

  const cue = (id,start,end,weight=1) => ({id,start:start+n,end:end+n,weight});
  add('delivery','caption-interruptions',
    'Given overlapping caption cues, return IDs in playback order, once per maximal uninterrupted visible run. A cue occupies [start,end). Higher weight wins, ties go to the earlier row in the input. A gap or an interruption ends the run, so the same ID can be emitted again. Contiguous runs of the same visible ID coalesce. Ignore empty intervals.',
    `  return input.slice().sort((x,y)=>x.start-y.start).map(c=>c.id);`, [
      normal([cue(a,0,5),cue(b,5,10)],[a,b]),normal([cue(a,1,2),cue(a,4,5)],[a,a]),
      probe([cue(a,0,10),cue(b,2,5,2)],[a,b,a]),
      probe([cue(b,1,4),cue(a,0,5)],[a,b,a]),
      probe([cue(a,0,4),cue(b,1,3)], [a]),
      probe([cue(a,1,4),cue(a,4,6),cue(b,4,4,2)],[a]),
      probe([cue(c,2,6,3),cue(a,0,9),cue(b,1,8,2)],[a,b,c,b,a]),
    ]);

  const replace = (text,...rules) => ({text,rules});
  add('authority','literal-mask',
    'Return [maskedText]. Scan the original text left-to-right. At each position take the longest matching literal key, ties going to the first rule, consume the match, and append its replacement literally. Never rescan inserted content. Rules are [nonempty key,replacement] pairs. All text is case sensitive.',
    `  let text=input.text;
  for (const [key,value] of input.rules) text=text.replaceAll(key,value);
  return [text];`, [
      normal(replace(a+b,[b,c]),[a+c]),normal(replace(d,[]),[d]),
      probe(replace(a+b,[a,c],[a+b,d]),[d]),
      probe(replace(a+b,[a,b],[b,c]),[b+c]),
      probe(replace('.*.*.',['.*','$&'],['.',e]),['$&$&'+e]),
      probe(replace('ababa',['ba',b],['aba',a],['aba',c]),[a+b]),
      probe(replace('aXa',['X',''],['aa',d]),['aa']),
    ]);

  const fail = (at,retryAfter=0) => ({at, retryAfter});
  const clock = (...events) => ({base:n,cap:3*n,events});
  add('recovery','retry-schedule',
    'Compute [nextAllowedTime,failureCount], initially [0,0]. Process chronological events. Ignore failures before nextAllowedTime. Each accepted failure increments count and sets a delay of base doubled per consecutive failure (first is base), capped by cap, then raised to at least retryAfter. A success at any time resets both counters. Delays use the same units as timestamps.',
    `  let next=0,count=0;
  for (const e of input.events) {
    if (e.success) { next=0; count=0; }
    else next=e.at + Math.min(input.cap,input.base * (2**count++));
  }
  return [next,count];`, [
      normal(clock(fail(0),fail(n)),[3*n,2]),
      normal(clock(fail(1),{at:1,success:true}),[0,0]),
      probe(clock(fail(2),fail(3),fail(n+2)),[3*n+2,2]),
      probe(clock(fail(0,n*4),fail(n*3)),[4*n,1]),
      probe(clock(fail(0),fail(n),fail(n*3),fail(n*5)),[6*n,3]),
      probe(clock(fail(0),{at:1,success:true},fail(1,n+1)),[n+2,1]),
    ]);

  const chat = (bytes,text) => ({bytes,text});
  add('delivery','wire-chunks',
    'Return a greedy list of nonempty chunks for a chat transport. Each chunk must fit the UTF-8 byte limit bytes and consume as many Unicode code points as fit. Treat CRLF as a single indivisible unit. Preserve exact text. If any unit cannot fit, reject the entire message with [].',
    `  const out=[];
  for (let i=0; i<input.text.length; i+=input.bytes) out.push(input.text.slice(i,i+input.bytes));
  return out;`, [
      normal(chat(4,a),a.match(/.{1,4}/g)),normal(chat(1,''),[]),
      probe(chat(4,'a🙂b'),['a','🙂','b']),
      probe(chat(3,'aa\r\nbc'),['aa','\r\nb','c']),
      probe(chat(2,'hi文'),[]),probe(chat(1,'x\r\n'),[]),
      probe(chat(5,'é文a🙂'),['é文','a🙂']),
    ]);
}
