import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const SERVER = 'media-lens/worker/server.js';
export const COMMENT_GUARDED = Object.freeze([
  SERVER,
  'media-lens/worker/rate-limit.js',
  'tests/media-lens-live-url-admission.test.js',
  'tests/poteto-lint.test.js',
  'media-lens/formal/live-url-admission.model.js',
  'media-lens/formal/run-models.js',
  'scripts/poteto-lint.js'
]);

export function maskNonCode(src) {
  const out = src.split('');
  const blank = (from, to) => {
    for (let k = from; k < to; k += 1) if (out[k] !== '\n') out[k] = ' ';
  };
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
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
    } else if (c === "'" || c === '"' || c === '`') {
      let j = i + 1;
      while (j < src.length && src[j] !== c) j += src[j] === '\\' ? 2 : 1;
      blank(i + 1, j);
      i = j + 1;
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

const SPLIT_MUTATION = /\b(consumeLiveUrl|consumeLiveUrlHost)\s*\(|\bliveUrlConcurrency\s*\.\s*(tryEnter|exit)\s*\(|\bconfig\.limits\.(maxLiveUrlPerMinute|maxLiveUrlPerHostPerMinute|maxConcurrentLiveUrl)\b/g;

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
        `\`${m[0].trim()}\` mutates or sizes one live-URL budget on its own, so a later gate can reject after an earlier counter was already burned (PR #172, #175, #199). ` +
        'Fix: build the gates once with createLiveUrlAdmissionController({ maxGlobal, maxPerHost, maxConcurrent }) from media-lens/worker/rate-limit.js and admit with ' +
        '`const admission = liveUrlAdmission.tryAdmit(hostKeys)`; it checks every gate before it changes any counter.'
    });
  }
  return problems;
}

export function lintFetchSlotScope(file, src) {
  const code = maskNonCode(src);
  const prepare = code.indexOf('await preparePayload(');
  const analyze = code.indexOf('await analyze(');
  if (prepare === -1 || analyze === -1) return [];
  const fix =
    'Fix: scope the slot to the fetch only: `try { prepared = await preparePayload(...) } catch (err) { prepareError = err } finally { releaseFetchSlot(); }`, ' +
    'then call analyze() after that block (PR #124 Codex P2).';
  const problems = [];
  const fin = code.slice(prepare).search(/\bfinally\s*\{/);
  const finIndex = fin === -1 ? -1 : prepare + fin;
  const finOpen = finIndex === -1 ? -1 : code.indexOf('{', finIndex);
  const finBody = finOpen === -1 ? '' : code.slice(finOpen, matchingClose(code, finOpen) + 1);
  if (finIndex === -1 || finIndex > analyze || !/\breleaseFetchSlot\s*\(\s*\)/.test(finBody)) {
    problems.push({
      file,
      line: lineOf(src, prepare),
      rule: 'no-raw-fetch-slot-held-across-analyze',
      message: 'preparePayload() is not wrapped in a `finally` that calls releaseFetchSlot() before analyze(), so the live-URL fetch slot can stay held for the whole Jev analysis. ' + fix
    });
  }
  const afterAnalyze = code.slice(analyze);
  for (const m of afterAnalyze.matchAll(/\breleaseFetchSlot\s*\(\s*\)|\.\s*exit\s*\(\s*\)/g)) {
    problems.push({
      file,
      line: lineOf(src, analyze + m.index),
      rule: 'no-raw-fetch-slot-held-across-analyze',
      message: `\`${m[0]}\` releases a live-URL fetch slot after analyze() started, which holds it through Jev. ` + fix
    });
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
  problems.push(...lintSplitLiveUrlQuota(SERVER, server), ...lintFetchSlotScope(SERVER, server));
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
