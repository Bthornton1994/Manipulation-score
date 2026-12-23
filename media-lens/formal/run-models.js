import { pathToFileURL } from 'node:url';
import { BUGS, LIMITS, MAX_DEPTH, REQUESTS, explore, systems } from './live-url-admission.model.js';
import * as budgetModel from './typesafe-budget.model.js';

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

export async function runLiveUrlModel({ log = console.log } = {}) {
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
    if (!result.complete) failures.push('controller exploration stopped at MAX_DEPTH with states left to visit; raise MAX_DEPTH');
    for (const c of REQUIRED_CONTROLLER_COVERAGE) {
      if (!result.coverage.includes(c)) failures.push(`controller exploration never reached "${c}"; widen REQUESTS/MAX_DEPTH so the pass is not vacuous`);
    }
  }

  return failures;
}

const REQUIRED_BUDGET_BASELINE_BUGS = Object.freeze({
  'baseline-1830401': ['concurrent_overshoot', 'timeout_billing_loss', 'month_roll_peer_wipe']
});

const REQUIRED_BUDGET_COVERAGE = Object.freeze([
  'admitted',
  'would_exceed',
  'budget_stopped',
  'store_unavailable',
  'complete_full',
  'complete_partial',
  'complete_partial_cross_month',
  'late',
  'hang',
  'hang_cross_month',
  'hung_calls_run',
  'double_settle_rejected',
  'roll',
  'fail_read',
  'fail_write'
]);

export async function loadTypesafeBudget() {
  const mod = await import('../worker/typesafe-budget.js');
  return mod.createTypesafeBudget;
}

export async function runBudgetModel({ log = console.log } = {}) {
  const createTypesafeBudget = await loadTypesafeBudget();
  const all = budgetModel.systems({ createTypesafeBudget });
  const failures = [];
  log(
    `\ntypesafe-budget model: workers=${budgetModel.WORKERS.join(',')} spans=${budgetModel.SPANS} stopCalls=${budgetModel.STOP_CALLS} analyses/worker=${budgetModel.ANALYSES_PER_WORKER} depth<=${budgetModel.MAX_DEPTH}`
  );
  for (const [name, required] of Object.entries(REQUIRED_BUDGET_BASELINE_BUGS)) {
    const result = budgetModel.explore(all[name]);
    log(`\n[baseline-replay] ${name}: ${all[name].describe}`);
    log(`  states=${result.states} transitions=${result.transitions} violations=${result.violations.length}`);
    for (const v of result.violations) {
      log(`  COUNTEREXAMPLE ${v.invariant}${v.bug ? ` <- ${budgetModel.BUGS[v.bug]}` : ''}`);
      log(`    trace: ${v.trace.join(' -> ')}`);
      log(`    ${v.detail}`);
    }
    for (const bug of required) {
      if (!result.violations.some((v) => v.bug === bug)) failures.push(`${name}: budget model did not reproduce ${budgetModel.BUGS[bug]}; the model is vacuous for this bug`);
    }
  }
  if (!all.real) {
    failures.push('media-lens/worker/typesafe-budget.js does not export createTypesafeBudget; nothing to verify');
    return failures;
  }
  const result = budgetModel.explore(all.real);
  log(`\n[verify] typesafe-budget: ${all.real.describe}`);
  log(`  states=${result.states} transitions=${result.transitions} violations=${result.violations.length} coverage=${result.coverage.join(',')}`);
  for (const v of result.violations) {
    failures.push(`typesafe budget violates ${v.invariant}: ${v.detail}; trace: ${v.trace.join(' -> ')}`);
  }
  log(`  unexplored=${result.unexplored} (states first reached at step ${budgetModel.MAX_DEPTH}, not expanded)`);
  for (const c of REQUIRED_BUDGET_COVERAGE) {
    if (!result.coverage.includes(c)) failures.push(`typesafe budget exploration never reached "${c}"; widen the bounds so the pass is not vacuous`);
  }
  return failures;
}

export async function runModels({ log = console.log } = {}) {
  return [...(await runLiveUrlModel({ log })), ...(await runBudgetModel({ log }))];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const failures = await runModels();
  if (failures.length > 0) {
    console.error(`\nverify:models FAILED (${failures.length})`);
    for (const f of failures) console.error(`  - ${f}`);
    process.exit(1);
  }
  console.log('\nverify:models PASS: baseline bugs reproduced; controller holds I1-I5 on every reachable state of its bounded model; typesafe budget holds B1-B5 on every state within ' + budgetModel.MAX_DEPTH + ' steps of its bounded model');
  console.log('scope: controller and budget only; server ordering is enforced by runWithFetchSlot, the preparePayload slot guard, poteto-lint and the loopback HTTP tests; analyze reserve/settle ordering by poteto-lint no-split-typesafe-budget and the analyze tests');
}
