import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const SERVER = 'media-lens/worker/server.js';
export const COMMENT_GUARDED = Object.freeze([
  SERVER,
  'media-lens/worker/rate-limit.js',
  'media-lens/worker/config.js',
  'media-lens/worker/analyze.js',
  'media-lens/worker/typesafe-budget.js',
  'media-lens/worker/typesafe-budget-store.js',
  'media-lens/formal/typesafe-budget.model.js',
  'tests/media-lens-typesafe-budget-atomic.test.js',
  'tests/media-lens-live-url-admission.test.js',
  'tests/poteto-lint.test.js',
  'media-lens/formal/live-url-admission.model.js',
  'media-lens/formal/run-models.js',
  'scripts/poteto-lint.js'
]);

const BACKSLASH = String.fromCharCode(92);

export function maskNonCode(src, { keepStrings = false } = {}) {
  const out = src.split('');
  const blank = (from, to) => {
    for (let k = from; k < to; k += 1) if (out[k] !== '\n') out[k] = ' ';
  };
  const blankText = (from, to) => {
    if (!keepStrings) blank(from, to);
  };
  const interpolations = [];
  const templateText = (j) => {
    while (j < src.length) {
      if (src[j] === BACKSLASH) {
        blankText(j, j + 2);
        j += 2;
      } else if (src[j] === '`') {
        return j + 1;
      } else if (src[j] === '$' && src[j + 1] === '{') {
        interpolations.push(0);
        return j + 2;
      } else {
        blankText(j, j + 1);
        j += 1;
      }
    }
    return j;
  };
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    const top = interpolations.length - 1;
    if (c === '/' && n === '/') {
      const end = src.indexOf('\n', i);
      const stop = end === -1 ? src.length : end;
      blank(i, stop);
      i = stop;
    } else if (c === '/' && n === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end === -1 ? src.length : end + 2;
      blank(i, stop);
      i = stop;
    } else if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== c && src[j] !== '\n') j += src[j] === BACKSLASH ? 2 : 1;
      blankText(i + 1, j);
      i = j + 1;
    } else if (c === '`') {
      i = templateText(i + 1);
    } else if (c === '{' && top >= 0) {
      interpolations[top] += 1;
      i += 1;
    } else if (c === '}' && top >= 0) {
      if (interpolations[top] === 0) {
        interpolations.pop();
        i = templateText(i + 1);
      } else {
        interpolations[top] -= 1;
        i += 1;
      }
    } else {
      i += 1;
    }
  }
  return out.join('');
}

const lineOf = (src, index) => src.slice(0, index).split('\n').length;

function matchingClose(code, openIndex, open = '{', close = '}') {
  let depth = 0;
  for (let k = openIndex; k < code.length; k += 1) {
    if (code[k] === open) depth += 1;
    else if (code[k] === close) {
      depth -= 1;
      if (depth === 0) return k;
    }
  }
  return -1;
}

function topLevelArgs(code, open, close) {
  const args = [];
  let depth = 0;
  let start = open + 1;
  for (let k = open + 1; k < close; k += 1) {
    if ('([{'.includes(code[k])) depth += 1;
    else if (')]}'.includes(code[k])) depth -= 1;
    else if (code[k] === ',' && depth === 0) {
      args.push({ text: code.slice(start, k), at: start });
      start = k + 1;
    }
  }
  if (code.slice(start, close).trim() !== '') args.push({ text: code.slice(start, close), at: start });
  return args;
}

const ONLY_API = 'liveUrlAdmission.runWithFetchSlot(hostKeys, (fetchSlot) => preparePayload({ payload, config, fetchArticle, extractImpl, fetchSlot }))';

const SPLIT_MUTATION =
  /\b(consumeLiveUrl|consumeLiveUrlHost)\s*\(|\bliveUrlConcurrency\s*\.\s*(tryEnter|exit)\s*\(|\.\s*tryAdmit\s*\(|\breleaseFetchSlot\b|\bconfig\.limits\.(maxLiveUrlPerMinute|maxLiveUrlPerHostPerMinute|maxConcurrentLiveUrl)\b/g;

export function lintSplitLiveUrlQuota(file, src) {
  let code = maskNonCode(src);
  const ctor = code.indexOf('createLiveUrlAdmissionController(');
  if (ctor !== -1) {
    const open = code.indexOf('(', ctor);
    const close = matchingClose(code, open, '(', ')');
    if (close !== -1) code = code.slice(0, open) + code.slice(open, close + 1).replace(/[^\n]/g, ' ') + code.slice(close + 1);
  }
  const problems = [];
  for (const m of code.matchAll(SPLIT_MUTATION)) {
    problems.push({
      file,
      line: lineOf(src, m.index),
      rule: 'no-split-live-url-quota-mutation',
      message:
        `\`${m[0].trim()}\` spends or frees one live-URL budget outside the admission controller, so a later gate can reject after an earlier counter was burned (PR #172, #175, #199) or the slot can leak (PR #124). ` +
        'Fix: build the gates once with createLiveUrlAdmissionController({ maxGlobal, maxPerHost, maxConcurrent }) from media-lens/worker/rate-limit.js and fetch only through ' +
        `\`${ONLY_API}\`; it checks every gate before it changes any counter and frees the slot when the fetch settles.`
    });
  }
  return problems;
}

const SLOT_CALLBACK = /^\s*(?:\(\s*([A-Za-z_$][\w$]*)?\s*\)|([A-Za-z_$][\w$]*))\s*=>\s*preparePayload\s*\(\s*(\{[^()]*\})\s*\)\s*$/;

function passesSlot(param, objectText) {
  const fields = objectText
    .slice(1, -1)
    .split(',')
    .map((f) => f.replace(/\s+/g, ''));
  if (param === undefined) return false;
  return fields.includes(`fetchSlot:${param}`) || (param === 'fetchSlot' && fields.includes('fetchSlot'));
}

export function lintFetchSlotScope(file, src) {
  const code = maskNonCode(src);
  const fix = `Fix: fetch only through \`${ONLY_API}\` and call analyze() after it returns (PR #124 Codex P2).`;
  const problems = [];
  const report = (index, message) => problems.push({ file, line: lineOf(src, index), rule: 'no-raw-fetch-slot-held-across-analyze', message: `${message} ${fix}` });

  const calls = [...code.matchAll(/\bliveUrlAdmission\s*\.\s*runWithFetchSlot\s*\(/g)];
  if (calls.length === 0) report(0, 'No liveUrlAdmission.runWithFetchSlot(...) call: the URL fetch is not scoped to an admission slot.');
  for (const m of calls) {
    const open = m.index + m[0].length - 1;
    const close = matchingClose(code, open, '(', ')');
    const args = close === -1 ? [] : topLevelArgs(code, open, close);
    const callback = args[1];
    const shape = callback && args.length === 2 ? SLOT_CALLBACK.exec(callback.text) : null;
    if (!shape) {
      report(callback ? callback.at : m.index, 'The runWithFetchSlot callback must be exactly one preparePayload({ ... }) call with no other calls, so analysis or a renamed helper cannot run while the slot is held.');
    } else if (!passesSlot(shape[1] ?? shape[2], shape[3])) {
      report(callback.at, 'The runWithFetchSlot callback must pass its slot to preparePayload as `fetchSlot`, or the URL fetch guard rejects it.');
    }
  }

  const canonicalImports = lintSafeFetchImports(src, code, report);
  const fetchCalls = [...code.matchAll(FETCH_CALL)];
  const safeRefs = [...code.matchAll(/\bfetchArticleSafely\b/g)].filter((m) => !canonicalImports.some((at) => m.index >= at.start && m.index < at.end));
  if (fetchCalls.length !== 1 || safeRefs.length !== 1) {
    const extra = fetchCalls[1] ?? safeRefs.find((m) => !fetchCalls.some((c) => m.index >= c.index && m.index < c.index + c[0].length)) ?? fetchCalls[0] ?? { index: 0 };
    report(
      extra.index,
      `server.js must fetch a URL in exactly one place, \`(fetchArticle || fetchArticleSafely)(payload.url, ...)\` in preparePayload() right after claimFetchSlot; found ${fetchCalls.length} fetch call(s) and ${safeRefs.length} fetchArticleSafely reference(s). A second call or alias fetches without spending a slot. Fix: route the fetch through preparePayload() inside runWithFetchSlot and delete the other one.`
    );
  }

  const decl = /\bfunction\s+preparePayload\s*\(/.exec(code);
  if (!decl) {
    report(0, 'server.js has no `function preparePayload(` declaration, so this rule cannot check that the fetch claims its slot.');
  } else {
    const bodyOpen = code.indexOf('{', matchingClose(code, code.indexOf('(', decl.index), '(', ')'));
    const body = code.slice(bodyOpen, matchingClose(code, bodyOpen) + 1);
    const claim = /\bclaimFetchSlot\s*\(\s*fetchSlot\s*,/.exec(body);
    const fetchCall = new RegExp(FETCH_CALL.source).exec(body);
    const unconditional =
      claim && fetchCall && claim.index < fetchCall.index && /[;{}]\s*$/.test(body.slice(0, claim.index)) && enclosingBlock(body, claim.index) === enclosingBlock(body, fetchCall.index);
    if (!unconditional) {
      report(
        bodyOpen + (claim ? claim.index : 0),
        'preparePayload() must call `claimFetchSlot(fetchSlot, rateLimitHostKeys(bareHost));` as its own statement in the same block as, and before, the URL fetch; not inside an if, a ternary or a short-circuit. Otherwise a call outside runWithFetchSlot, a reused slot or another host\'s slot can fetch.'
      );
    }
  }
  return problems;
}

const SAFE_FETCH_IMPORT = "import { fetchArticleSafely } from './safe-fetch.js';";
const CANONICAL_SAFE_FETCH_IMPORT = /^\s*import\s*\{\s*fetchArticleSafely\s*\}\s*from\s*(['"])\.\/safe-fetch\.js\1\s*;?\s*$/;

function lintSafeFetchImports(src, code, report) {
  const withStrings = maskNonCode(src, { keepStrings: true });
  const canonical = [];
  const bypass = 'Aliasing, re-importing or loading safe-fetch another way gives server.js a fetch function that skips claimFetchSlot, so it fetches without spending a slot.';
  const fix = `Fix: import it once, exactly as \`${SAFE_FETCH_IMPORT}\`, and call it only inside preparePayload().`;
  for (const m of withStrings.matchAll(/safe-fetch/g)) {
    const start = withStrings.lastIndexOf('\n', m.index) + 1;
    const stop = withStrings.indexOf('\n', m.index);
    const end = stop === -1 ? withStrings.length : stop;
    if (canonical.length === 0 && CANONICAL_SAFE_FETCH_IMPORT.test(withStrings.slice(start, end))) {
      canonical.push({ start, end });
    } else {
      const kind = canonical.length ? 'a second safe-fetch import' : 'an aliased, namespace, multi-line, dynamic or required load';
      report(m.index, `server.js may load safe-fetch only through one static \`${SAFE_FETCH_IMPORT}\`; this is ${kind}. ${bypass} ${fix}`);
    }
  }
  for (const m of code.matchAll(/\bfetchArticleSafely\s+as\b/g)) {
    report(m.index, `\`fetchArticleSafely as ...\` renames the fetch so the single-call check cannot see it. ${bypass} ${fix}`);
  }
  for (const m of code.matchAll(/\bimport\s*\(|\brequire\s*\(|\bcreateRequire\b/g)) {
    report(m.index, `server.js must not load modules at run time (\`${m[0].trim()}\`): a computed specifier can reach safe-fetch without the lint seeing it. ${bypass} ${fix}`);
  }
  return canonical;
}

const FETCH_CALL = /\(\s*fetchArticle\s*\|\|\s*fetchArticleSafely\s*\)\s*\(|\bfetchArticle(?:Safely)?\s*\(/g;

function enclosingBlock(code, index) {
  const open = [];
  for (let k = 0; k < index; k += 1) {
    if (code[k] === '{') open.push(k);
    else if (code[k] === '}') open.pop();
  }
  return open[open.length - 1] ?? -1;
}

export const ANALYZE = 'media-lens/worker/analyze.js';
const BUDGET_RULE = 'no-split-typesafe-budget';
const BUDGET_FIX =
  'Fix: spend only through `typesafeBudget.reserveCalls(spansForJev.length)` before `jevAdapter.analyzeSpans(...)`, return the abstention graph when it is not admitted, and call `typesafeBudget.settleReservation(reservation.reservation, billedCalls())` once in the `finally` of the try that runs the pipeline.';
const SPLIT_BUDGET = /\b(wouldExceed|recordCalls|isStopped)\b/g;
const SPLIT_BUDGET_KEY = /\[\s*(['"`])(wouldExceed|recordCalls|isStopped|reserveCalls|settleReservation|analyzeSpans)\1\s*\]/g;
const escapeRe = (text) => text.replace(/[$]/g, '\\$');

function functionAt(code, declIndex, name) {
  const paramsOpen = code.indexOf('(', declIndex);
  const bodyOpen = code.indexOf('{', matchingClose(code, paramsOpen, '(', ')'));
  return { name, decl: declIndex, nameAt: code.indexOf(name, declIndex), open: bodyOpen, close: matchingClose(code, bodyOpen) };
}

function innermostFunction(code, index) {
  let best = null;
  for (const m of code.matchAll(/\bfunction\s+([A-Za-z_$][\w$]*)\s*\(/g)) {
    const fn = functionAt(code, m.index, m[1]);
    if (fn.open < index && index < fn.close && (!best || fn.open > best.open)) best = fn;
  }
  return best;
}

function blockHead(code, open) {
  return code.slice(code.lastIndexOf('\n', open) + 1, open + 1);
}

// True when nothing but `;`, `{` or `}` precedes the statement at `index`, so
// an unbraced `if (x)`, `else`, `&&` or label cannot guard it.
function startsStatement(code, index) {
  return /(^|[;{}])\s*$/.test(code.slice(0, index));
}

const lineStart = (code, index) => code.lastIndexOf('\n', index) + 1;

// True for exactly `{ admitted: false, reason: ... }`: no spread, no third key.
function isRefusal(code, open) {
  if (code[open] !== '{') return false;
  const fields = topLevelArgs(code, open, matchingClose(code, open));
  return fields.length === 2 && /^\s*admitted\s*:\s*false\s*$/.test(fields[0].text) && /^\s*reason\s*:/.test(fields[1].text);
}

// True when the call at `index` is `const x = [await] <call>`, its own
// statement directly in the block opened at `block`.
function runsOnce(code, index, block) {
  const statement = /\bconst\s+[A-Za-z_$][\w$]*\s*=\s*(?:await\s+)?$/.exec(code.slice(0, index));
  return Boolean(statement) && startsStatement(code, statement.index) && enclosingBlock(code, index) === block;
}

function computedKeysOnly(code, report) {
  for (const m of code.matchAll(/\b(jevAdapter|typesafeBudget)\s*(?:\?\.\s*)?\[/g)) {
    report(m.index, `\`${m[1]}[...]\` picks the method at run time, which hides the spend from this rule.`);
  }
}

// jevAdapter and typesafeBudget may only be read in the forms this rule can
// follow. Any other use (assigned, stored, passed on) makes an alias whose
// calls the checks below would miss.
function trackedObjectRefsOnly(code, { helperName, helperParams, analyzeParams }, report) {
  const allowedAfter = {
    jevAdapter: /^jevAdapter\s*\.\s*(mode|analyzeSpans)\b/,
    typesafeBudget: /^typesafeBudget\s*\.\s*(reserveCalls|settleReservation)\b/
  };
  for (const m of code.matchAll(/\b(jevAdapter|typesafeBudget)\b/g)) {
    const inParams = [analyzeParams, helperParams].some((p) => p && m.index > p.open && m.index < p.close);
    if (inParams || allowedAfter[m[1]].test(code.slice(m.index))) continue;
    const before = code.slice(0, m.index);
    const after = code.slice(m.index + m[1].length);
    if (m[1] === 'typesafeBudget') {
      if (/&&\s*$/.test(before) && /^\s*\)\s*\{/.test(after)) continue;
      if (helperName && new RegExp(`\\b${escapeRe(helperName)}\\s*\\(\\s*$`).test(before)) continue;
    }
    report(m.index, `\`${m[1]}\` is aliased or passed on here, so a call through the alias would escape this rule.`);
  }
}

function paramsAt(code, declIndex) {
  const open = code.indexOf('(', declIndex);
  return { open, close: matchingClose(code, open, '(', ')') };
}

function directMethodRefsOnly(code, name, report) {
  for (const m of code.matchAll(new RegExp(`\\b${name}\\b`, 'g'))) {
    const before = code.slice(Math.max(0, m.index - 80), m.index);
    const called = /\.\s*$/.test(before) && new RegExp(`^${name}\\s*\\(`).test(code.slice(m.index));
    const probed = /\btypeof\s+[A-Za-z_$][\w$]*\s*\.\s*$/.test(before);
    if (!called && !probed) report(m.index, `\`${name}\` is aliased or passed around instead of called directly, so this rule cannot see when it runs.`);
  }
}

/**
 * Live Jev spend is one reserve before the provider call and one settle in
 * finally (PR #139, #150, #153, #182, #188). server.js may not touch the
 * budget's spend API at all.
 */
export function lintSplitTypesafeBudget(file, src, { isAnalyze = file === ANALYZE } = {}) {
  const code = maskNonCode(src);
  const withStrings = maskNonCode(src, { keepStrings: true });
  const problems = [];
  const report = (index, message) => problems.push({ file, line: lineOf(src, index), rule: BUDGET_RULE, message: `${message} ${BUDGET_FIX}` });

  for (const m of code.matchAll(SPLIT_BUDGET)) {
    report(m.index, `\`${m[0]}\` is the check-then-record budget API: overlapping analyses both pass the check and together overspend (PR #139, #150), and calls after a timeout are never recorded (PR #153, #182).`);
  }
  for (const m of withStrings.matchAll(SPLIT_BUDGET_KEY)) {
    report(m.index, `\`${m[0]}\` reaches the budget API through a computed key, which hides the spend from this rule.`);
  }
  computedKeysOnly(code, report);
  if (!isAnalyze) {
    for (const m of code.matchAll(/\banalyzeSpans\b/g)) {
      report(m.index, 'server.js must not call Jev itself (`analyzeSpans`); only analyze() may, under its reservation.');
    }
    for (const m of code.matchAll(/\b(reserveCalls|settleReservation)\b/g)) {
      report(m.index, `server.js must not reserve or settle (\`${m[0]}\`); analyze() owns the reservation, and settlements reach server.js through onBudgetSettlement.`);
    }
    return problems;
  }

  for (const m of code.matchAll(/\\u/g)) {
    report(m.index, 'A unicode escape in code can spell a budget or provider method that this rule does not recognize.');
  }
  directMethodRefsOnly(code, 'reserveCalls', report);
  directMethodRefsOnly(code, 'settleReservation', report);
  directMethodRefsOnly(code, 'analyzeSpans', report);
  for (const m of code.matchAll(/\.\s*analyzeSpans\s*\(/g)) {
    if (!/\bjevAdapter\s*$/.test(code.slice(Math.max(0, m.index - 40), m.index))) {
      report(m.index, 'The provider call must be written `jevAdapter.analyzeSpans(...)`; any other receiver hides it from the reserve/settle check.');
    }
  }
  const reserves = [...code.matchAll(/\.\s*reserveCalls\s*\(/g)];
  const settles = [...code.matchAll(/\.\s*settleReservation\s*\(/g)];
  const jevCalls = [...code.matchAll(/\bjevAdapter\s*\.\s*analyzeSpans\s*\(/g)];
  if (reserves.length !== 1) report(reserves[1]?.index ?? 0, `analyze.js must call reserveCalls exactly once; found ${reserves.length}.`);
  if (settles.length !== 1) report(settles[1]?.index ?? 0, `analyze.js must call settleReservation exactly once; found ${settles.length}.`);
  if (jevCalls.length !== 1) report(jevCalls[1]?.index ?? 0, `analyze.js must call jevAdapter.analyzeSpans exactly once; found ${jevCalls.length}.`);
  const decl = /\bexport\s+async\s+function\s+analyze\s*\(/.exec(code);
  if (!decl) report(0, 'analyze.js has no `export async function analyze(` to check.');
  if (!decl || reserves.length !== 1 || settles.length !== 1 || jevCalls.length !== 1) return problems;
  const analyzeFn = functionAt(code, decl.index, 'analyze');
  const inAnalyze = (k) => k > analyzeFn.open && k < analyzeFn.close;

  // The reservation is taken in analyze(), directly or through the one helper
  // wrapping reserveCalls, as `const X = ...;` then `if (!X.admitted) { return`.
  const reserveAt = reserves[0].index;
  const helper = inAnalyze(reserveAt) ? null : innermostFunction(code, reserveAt);
  if (helper) {
    const uses = [...code.matchAll(new RegExp(`\\b${escapeRe(helper.name)}\\b`, 'g'))].filter((m) => m.index !== helper.nameAt);
    const reserveStatement = /\bconst\s+[A-Za-z_$][\w$]*\s*=\s*typesafeBudget\s*$/.exec(code.slice(0, reserveAt));
    const block = enclosingBlock(code, reserveAt);
    const inOwnTry = /\btry\s*$/.test(code.slice(0, block)) && enclosingBlock(code, block) === helper.open;
    if (!reserveStatement || !startsStatement(code, reserveStatement.index) || (block !== helper.open && !inOwnTry)) {
      report(reserveAt, `\`${helper.name}\` must reserve with \`const admission = typesafeBudget.reserveCalls(...)\` as its own statement, directly in the helper or its try; any condition in front of it can skip the reservation.`);
    }
    const reserved = reserveStatement && /\bconst\s+([A-Za-z_$][\w$]*)/.exec(reserveStatement[0])[1];
    for (const m of code.slice(helper.open, helper.close).matchAll(/\breturn\b\s*/g)) {
      const at = helper.open + m.index;
      const valueAt = at + m[0].length;
      const returnsReserved = reserved && at > reserveAt && new RegExp(`^${escapeRe(reserved)}\\s*;`).test(code.slice(valueAt));
      if (!returnsReserved && !isRefusal(code, valueAt)) {
        report(at, `\`${helper.name}\` may return only \`{ admitted: false, reason: ... }\` or, after it reserves, the result of reserveCalls; anything else can admit without a reservation.`);
      }
    }
    const reserveArgsAt = code.indexOf('(', reserveAt);
    const minCalls = topLevelArgs(code, reserveArgsAt, matchingClose(code, reserveArgsAt, '(', ')'))[0]?.text.trim() ?? '';
    if (!/^[A-Za-z_$][\w$]*$/.test(minCalls)) report(reserveAt, 'reserveCalls must reserve the span count passed to the helper, not a fixed number.');
    if (uses.length !== 1) report(uses[1]?.index ?? helper.decl, `The reserve helper \`${helper.name}\` must be called exactly once, from analyze(); found ${uses.length} use(s).`);
  }
  trackedObjectRefsOnly(
    code,
    { helperName: helper?.name, helperParams: helper && paramsAt(code, helper.decl), analyzeParams: paramsAt(code, decl.index) },
    report
  );
  const siteRe = helper
    ? new RegExp(`\\bconst\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*${escapeRe(helper.name)}\\s*\\(`, 'g')
    : /\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*[A-Za-z_$][\w$]*\s*\.\s*reserveCalls\s*\(/g;
  const site = [...code.matchAll(siteRe)].find((m) => inAnalyze(m.index));
  if (!site) {
    report(reserveAt, 'analyze() must take the reservation as `const admission = ...reserveCalls(...)` (directly or through its one helper) so the admission result is checked.');
    return problems;
  }
  const siteAt = site.index;
  const guard = new RegExp(`^\\s*if\\s*\\(\\s*!\\s*${escapeRe(site[1])}\\s*\\.\\s*admitted\\s*\\)\\s*\\{\\s*return\\b`);
  if (!guard.test(code.slice(code.indexOf(';', siteAt) + 1))) {
    report(siteAt, `The admission must be followed directly by \`if (!${site[1]}.admitted) { return ... }\`; an empty or missing guard runs Jev without a reservation.`);
  }
  // Walk one block up: a matching head nested in another condition (for
  // example inside `if (false) {`) would still skip the reservation.
  const siteBlock = enclosingBlock(code, siteAt);
  const liveHead = /^\s*if\s*\(\s*jevAdapter\s*\.\s*mode\s*===\s*(['"])live\1\s*&&\s*typesafeBudget\s*\)\s*\{$/;
  if (siteBlock !== analyzeFn.open && !(liveHead.test(blockHead(withStrings, siteBlock)) && enclosingBlock(code, siteBlock) === analyzeFn.open)) {
    report(siteAt, "The reservation must sit directly in analyze() or in `if (jevAdapter.mode === 'live' && typesafeBudget) {`; any other condition can skip it.");
  }
  if (siteBlock !== analyzeFn.open && !startsStatement(code, lineStart(code, siteBlock))) {
    report(siteAt, 'The block that reserves must be its own statement; an unbraced condition in front of it can skip the reservation.');
  }
  const jevAt = jevCalls[0].index;
  const jevArgsAt = code.indexOf('(', jevAt);
  if (!/\bmaxAttempts\s*:\s*reservation\s*\?\s*reservation\s*\.\s*reservedCalls\s*:\s*undefined\b/.test(code.slice(jevArgsAt, matchingClose(code, jevArgsAt, '(', ')')))) {
    report(jevAt, 'jevAdapter.analyzeSpans must be capped with `maxAttempts: reservation ? reservation.reservedCalls : undefined`, or retries can spend past the reservation.');
  }
  if (siteAt > jevAt) report(siteAt, 'reserveCalls must run before jevAdapter.analyzeSpans.');

  // The settle runs in the finally of a try in analyze() that starts after the
  // reservation and contains the provider call (directly, or every call of the
  // one nested function that makes it), with no return or throw ahead of it.
  const settleAt = settles[0].index;
  let fin = null;
  for (const m of code.matchAll(/\bfinally\s*\{/g)) {
    const open = m.index + m[0].length - 1;
    const close = matchingClose(code, open);
    if (open < settleAt && settleAt < close && (!fin || open > fin.open)) fin = { at: m.index, open, close };
  }
  if (!fin) {
    report(settleAt, 'settleReservation must run in a `finally` block so a throw or timeout still settles the reservation.');
    return problems;
  }
  const tryClose = code.lastIndexOf('}', fin.at);
  const tryOpen = [...code.matchAll(/\btry\s*\{/g)].map((m) => m.index + m[0].length - 1).find((open) => matchingClose(code, open) === tryClose) ?? -1;
  if (tryOpen === -1 || tryOpen < siteAt || enclosingBlock(code, tryOpen) !== analyzeFn.open || !startsStatement(code, code.lastIndexOf('try', tryOpen))) {
    report(settleAt, 'The try/finally that settles must sit directly in analyze(), under no condition, and start after the reservation is taken.');
  } else {
    const inTry = (k) => k > tryOpen && k < tryClose;
    const runner = innermostFunction(code, jevAt);
    if (runner && runner.name !== 'analyze') {
      const calls = [...code.matchAll(new RegExp(`\\b${escapeRe(runner.name)}\\b`, 'g'))].filter((m) => m.index !== runner.nameAt);
      if (calls.length === 0 || calls.some((m) => !inTry(m.index))) report(jevAt, `\`${runner.name}\` makes the provider call, so it may only be used inside the try whose finally settles.`);
      if (calls.length > 1 || (calls.length === 1 && !runsOnce(code, calls[0].index, tryOpen))) {
        report(calls[calls.length - 1].index, `\`${runner.name}\` makes the provider call, so it must run exactly once, as its own \`const x = ${runner.name}();\` statement directly in the try; a loop or second call spends past the reservation.`);
      }
      if (!runsOnce(code, code.lastIndexOf('jevAdapter', jevAt), runner.open)) {
        report(jevAt, `jevAdapter.analyzeSpans must be its own statement directly in \`${runner.name}\`; a loop or condition around it breaks the reservation.`);
      }
    } else if (!inTry(jevAt)) {
      report(jevAt, 'jevAdapter.analyzeSpans must run inside the try whose finally settles.');
    }
  }
  if (/\b(return|throw|break|continue)\b/.test(code.slice(fin.open, settleAt))) report(settleAt, 'A return, throw, break or continue in the finally ahead of settleReservation skips the settle.');
  const settleBlock = enclosingBlock(code, settleAt);
  if (settleBlock !== fin.open && !(/^\s*if\s*\(\s*reservation\s*\)\s*\{$/.test(blockHead(code, settleBlock)) && enclosingBlock(code, settleBlock) === fin.open)) {
    report(settleAt, 'settleReservation must sit directly in the finally or in `if (reservation) {`; any other condition can skip it.');
  }
  const settleStatement = /(?:\bconst\s+[A-Za-z_$][\w$]*\s*=\s*)?\btypesafeBudget\s*$/.exec(code.slice(0, settleAt));
  if (!settleStatement || !startsStatement(code, settleStatement.index) || (settleBlock !== fin.open && !startsStatement(code, lineStart(code, settleBlock)))) {
    report(settleAt, 'settleReservation must be its own statement; an unbraced if, a short-circuit or a ternary in front of it can skip the settle.');
  }
  if (settleBlock !== fin.open) {
    const assigned = [...code.slice(analyzeFn.open, analyzeFn.close).matchAll(/\breservation\s*=(?![=>])\s*([^;]*);/g)].map((m) => m[1].trim());
    if (assigned.length !== 2 || assigned[0] !== 'null' || assigned[1] !== site[1]) {
      report(settleAt, `\`if (reservation)\` only settles when analyze() sets \`let reservation = null;\` and then, once, \`reservation = ${site[1]};\`.`);
    }
  }
  return problems;
}

const STOP = new Set('the a an and or of to in on for is are be this that it its by with as at from not no do does when then than into only so we our if else'.split(' '));
const words = (text) =>
  text
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3 && !STOP.has(w));

export function lintComments(file, src) {
  const problems = [];
  const lines = src.split('\n');
  lines.forEach((text, idx) => {
    const m = /^\s*\/\/\s?(.*)$/.exec(text);
    if (!m) return;
    const body = m[1];
    if (/\b(TODO|FIXME|XXX|HACK)\b/.test(body) && !/#\d+/.test(body)) {
      problems.push({
        file,
        line: idx + 1,
        rule: 'no-todo-without-issue',
        message: 'A TODO/FIXME without an issue number is never tracked. Fix: open an issue and cite it as `#123`, or do the work now and delete the note.'
      });
    }
    let next = idx + 1;
    while (next < lines.length && /^\s*(\/\/.*)?$/.test(lines[next])) next += 1;
    if (next >= lines.length || idx + 1 !== next) return;
    const said = words(body);
    if (said.length < 2) return;
    const code = new Set(words(lines[next]));
    const restated = said.filter((w) => code.has(w)).length / said.length;
    if (restated >= 0.75) {
      problems.push({
        file,
        line: idx + 1,
        rule: 'no-restating-comments',
        message: `This comment repeats the next line (${Math.round(restated * 100)}% of its words are identifiers there). Fix: delete it, or encode the constraint it protects as a type, an invariant check, a lint rule or a test.`
      });
    }
    if (/\b(Bug|bug fix|workaround|used to|previously|no longer)\b/.test(body) && !/#\d+/.test(body)) {
      problems.push({
        file,
        line: idx + 1,
        rule: 'no-restating-comments',
        message: 'History prose in a comment goes stale. Fix: move the history to the commit message and keep only the current constraint, encoded in code or a test.'
      });
    }
  });
  return problems;
}

export async function lintRepo(root = process.cwd()) {
  const read = (rel) => readFile(join(root, rel), 'utf8');
  const problems = [];
  const server = await read(SERVER);
  problems.push(...lintSplitLiveUrlQuota(SERVER, server), ...lintFetchSlotScope(SERVER, server), ...lintSplitTypesafeBudget(SERVER, server));
  problems.push(...lintSplitTypesafeBudget(ANALYZE, await read(ANALYZE)));
  for (const rel of COMMENT_GUARDED) {
    let src;
    try {
      src = await read(rel);
    } catch (err) {
      if (err.code === 'ENOENT') continue;
      throw err;
    }
    problems.push(...lintComments(rel, src));
  }
  return problems;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const rootFlag = process.argv.indexOf('--root');
  const root = rootFlag === -1 ? process.cwd() : resolve(process.argv[rootFlag + 1]);
  const problems = await lintRepo(root);
  for (const p of problems) console.error(`${p.file}:${p.line} [${p.rule}] ${p.message}`);
  if (problems.length > 0) {
    console.error(`\npoteto-lint: ${problems.length} problem(s)`);
    process.exit(1);
  }
  console.log('poteto-lint: clean');
}
