import { pathToFileURL } from 'node:url';
import { BUGS, LIMITS, MAX_DEPTH, REQUESTS, explore, systems } from './live-url-admission.model.js';

const REQUIRED_BASELINE_BUGS = Object.freeze({
  'baseline-1830401': ['host_burn', 'concurrency_burn', 'slot_held_through_analyze'],
  'baseline-pre-127': ['auth_burn']
});

const REQUIRED_CONTROLLER_COVERAGE = Object.freeze([
  'admitted',
  'global_rate_limit',
  'host_rate_limit',
  'concurrency_limit',
  'unauthorized',
  'fetch_complete',
  'analyze_complete',
  'double_release',
  'window_tick',
  'half_tick'
]);

export async function loadController() {
  const mod = await import('../worker/rate-limit.js');
  return mod.createLiveUrlAdmissionController;
}

export async function runModels({ log = console.log } = {}) {
  const createLiveUrlAdmissionController = await loadController();
  const all = systems({ createLiveUrlAdmissionController });
  const failures = [];
  log(`live-url-admission model: limits=${JSON.stringify(LIMITS)} requests=${REQUESTS.map((r) => `${r.id}:${r.host}${r.authorized ? '' : '(unauthorized)'}`).join(' ')} depth<=${MAX_DEPTH}`);

  for (const [name, required] of Object.entries(REQUIRED_BASELINE_BUGS)) {
    const result = explore(all[name]);
    log(`\n[baseline-replay] ${name}: ${all[name].describe}`);
    log(`  states=${result.states} transitions=${result.transitions} violations=${result.violations.length}`);
    for (const v of result.violations) {
      log(`  COUNTEREXAMPLE ${v.invariant}${v.bug ? ` <- ${BUGS[v.bug]}` : ''}`);
      log(`    trace: ${v.trace.join(' -> ')}`);
      log(`    ${v.detail}`);
    }
    for (const bug of required) {
      if (!result.violations.some((v) => v.bug === bug)) failures.push(`${name}: model did not reproduce ${BUGS[bug]}; the model is vacuous for this bug`);
    }
  }

  if (!all.controller) {
    failures.push('media-lens/worker/rate-limit.js does not export createLiveUrlAdmissionController; nothing to verify');
  } else {
    const result = explore(all.controller);
    log(`\n[verify] controller: ${all.controller.describe}`);
    log(`  states=${result.states} transitions=${result.transitions} violations=${result.violations.length} coverage=${result.coverage.join(',')}`);
    for (const v of result.violations) {
      failures.push(`controller violates ${v.invariant}: ${v.detail}; trace: ${v.trace.join(' -> ')}`);
    }
    for (const c of REQUIRED_CONTROLLER_COVERAGE) {
      if (!result.coverage.includes(c)) failures.push(`controller exploration never reached "${c}"; widen REQUESTS/MAX_DEPTH so the pass is not vacuous`);
    }
  }

  return failures;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const failures = await runModels();
  if (failures.length > 0) {
    console.error(`\nverify:models FAILED (${failures.length})`);
    for (const f of failures) console.error(`  - ${f}`);
    process.exit(1);
  }
  console.log('\nverify:models PASS: baseline bugs reproduced, controller holds I1-I5 on every reachable state of this bounded model');
  console.log('scope: controller only; server ordering is enforced by runWithFetchSlot, the preparePayload slot guard, poteto-lint and the loopback HTTP tests');
}
