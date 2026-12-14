"use strict";

// Pack once per solve; pivots and deadline checks stay inside C++.
function minimumIntervals(rows, bounds, columns, until, intervals = columns) {
  const count = rows.length;
  if (!count || columns <= 0 || intervals <= 0 || intervals > columns ||
      bounds.length !== count || rows.some(row => row.length !== columns) ||
      performance.now() >= until) return null;
  const cells = count * columns, length = cells + count + 2 * columns;
  const ptr = engine._malloc(length * 8);
  if (!ptr) return null;
  try {
    let heap = new Float64Array(engine.HEAPU8.buffer, ptr, length);
    rows.forEach((row, i) => heap.set(row, i * columns));
    heap.set(bounds, cells);
    const values = ptr + (cells + count) * 8, fallback = values + columns * 8;
    const status = engine._ie_minimum_intervals(ptr, ptr + cells * 8, count,
      columns, intervals, until - performance.now(), values, fallback);
    if (!status) return null;
    // C++ allocation can grow memory and invalidate earlier views.
    heap = new Float64Array(engine.HEAPU8.buffer);
    const result = { values: heap.slice(values / 8, values / 8 + columns) };
    if (status === 2) result.fallback = heap.slice(fallback / 8, fallback / 8 + columns);
    return result;
  } finally {
    engine._free(ptr);
  }
}

function fixTimingVariable(rows, bounds, columns, index, value) {
  if (!Number.isFinite(value) || value < 0) throw Error("Invalid locked production interval");
  const row = new Float64Array(columns);
  row[index] = 1;
  rows.push(row); bounds.push(value);
  rows.push(row.map((entry) => -entry)); bounds.push(-value);
}

function sameLockedPurchaseTimes(baseline, candidate, count) {
  const first = baseline.filter((step) => !step.kind), second = candidate.filter((step) => !step.kind);
  return second.length >= count && first.slice(0, count).every((step, i) =>
    step.token === second[i].token && Math.abs(step.state.time - second[i].state.time) <= 1e-4);
}

function optimizeToggleIntervals(phases, stocks, goal, until, fixedPrefix = null) {
  const intervals = phases.length, resources = stocks.length - 1;
  let columns = intervals;
  const alternateColumns = phases.map(({ hybrid }) =>
    new Map(Array.from(hybrid.keys(), (champion) => [champion, columns++])));
  const supply = stocks.map(() => new Float64Array(columns));
  const paid = new Float64Array(resources), rows = [], bounds = [];
  function constrain(row, bound) {
    let scale = Math.max(1, Math.abs(bound));
    for (const value of row) scale = Math.max(scale, Math.abs(value));
    rows.push(row.map((value) => value / scale));
    bounds.push(bound / scale);
  }
  for (let i = 0; i < intervals; ++i) {
    const { pure, hybrid, cost } = phases[i];
    for (let j = 0; j <= resources; ++j) supply[j][i] = pure[j] * 3600;
    for (const [champion, column] of alternateColumns[i]) {
      const [regular, alternate] = hybrid.get(champion);
      for (let j = 0; j <= resources; ++j) {
        supply[j][i] += regular[j] * 3600;
        supply[j][column] = (alternate[j] - regular[j]) * 3600;
      }
      const limit = new Float64Array(columns);
      limit[column] = 1;
      limit[i] = -1;
      constrain(limit, 0);
    }
    if (!cost) continue;
    for (let j = 0; j < resources; ++j) {
      paid[j] += cost[j];
      constrain(supply[j].map((value) => -value), stocks[j] - paid[j]);
    }
  }
  constrain(supply[resources].map((value) => -value), stocks[resources] - goal);
  for (let i = 0; i < (fixedPrefix?.length ?? 0); ++i) {
    fixTimingVariable(rows, bounds, columns, i, fixedPrefix.waits[i] / 3600);
    for (const [champion, column] of alternateColumns[i])
      fixTimingVariable(rows, bounds, columns, column, (fixedPrefix.split[i].get(champion) ?? 0) / 3600);
  }
  const solution = minimumIntervals(rows, bounds, columns, until, intervals);
  if (!solution) return null;
  return [solution.values, solution.fallback].filter(Boolean).map(values => {
    const waits = Array.from(values.subarray(0, intervals), (value) => Math.max(0, value * 3600));
    const split = alternateColumns.map((entries, i) => new Map(Array.from(entries, ([champion, column]) => {
      const seconds = values[column] * 3600;
      // Drop sub-microsecond moves created by floating-point rounding.
      const alternate = seconds < 1e-7 ? 0 : seconds > waits[i] - 1e-7 ? waits[i] : seconds;
      return [champion, alternate];
    })));
    for (let i = 0; i < (fixedPrefix?.length ?? 0); ++i) {
      waits[i] = fixedPrefix.waits[i];
      split[i] = new Map(fixedPrefix.split[i]);
    }
    return { waits, split };
  });
}

function improveWaitTiming({ rules, state, moves, lockedPrefix = [], timingDeadline = Infinity }) {
  if (!moves.length) return null;
  if (lockedPrefix.length > moves.length || lockedPrefix.some((token, i) => moves[i] !== token)) return null;
  const locked = lockedPrefix.length;
  const toggleEvent = rules.champions.some((champion) => champion.has_swap);
  const until = Math.min(timingDeadline, performance.now() + (toggleEvent ? 1500 : 200));
  if (performance.now() >= until) return null;
  const draft = buildModel(rules, state);
  try {
    const ids = moveIds(draft, moves);
    if (toggleEvent) {
      const phases = togglePhases(draft, ids);
      const baseline = toggleAsapTimeline(draft, ids, rules.goal, phases, locked > 0);
      const fixedPrefix = locked ? { ...baseline.intervalSchedule, length: locked } : null;
      const solution = optimizeToggleIntervals(phases, state.stocks, rules.goal, until, fixedPrefix);
      if (!solution) return null;
      for (const candidate of solution) {
        try {
          const timing = toggleTimeline(draft, phases, ids, candidate.waits, candidate.split, rules.goal, true);
          if (!sameLockedPurchaseTimes(baseline.steps, timing.steps, locked)) continue;
          timing.switchTiming = { waits: candidate.waits, split: candidate.split.map((entries) => [...entries]) };
          if (timing.finish < baseline.finish - 1e-4) return timing;
        } catch { /* Retry the primary solution if tie-break replay fails. */ }
      }
      return { finish: baseline.finish };
    }
    const order = allocate(Uint8Array, ids, draft.allocations);
    const asap = engine._ie_replay(draft.model, draft.start, order, ids.length, 0, rules.goal, draft.frame);
    if (!Number.isFinite(asap) || memory().getInt32(draft.frame + offsets.depth, true) !== ids.length) return null;

    draft.next = blankFrame(draft.allocations);
    draft.flows = allocate(Float64Array, [0, 0, 0, 0, 0], draft.allocations);
    const baseline = replayTimeline(draft, ids);
    engine._ie_rates(draft.model, draft.start, draft.flows);
    const initialRates = Array.from({ length: draft.nr + 1 },
      (_, resource) => memory().getFloat64(draft.flows + resource * 8, true));
    const rates = [initialRates, ...baseline.map((step) => step.rates)];
    const rows = [], bounds = [], paid = new Float64Array(draft.nr);
    // The LP variables are hours before each purchase, plus hours of final production.
    function constraint(end, resource, needed) {
      const row = rates.map((flow, i) => i <= end ? -3600 * flow[resource] : 0);
      const scale = Math.max(Math.abs(needed), ...row.map(Math.abs));
      if (scale > 0) {
        rows.push(row.map((value) => value / scale));
        bounds.push(-needed / scale);
      }
    }
    for (let i = 0; i < rates.length; ++i) {
      for (let j = 0; j < draft.nr; ++j) {
        if (i < ids.length) paid[j] += baseline[i].cost[j];
        constraint(i, j, paid[j] - state.stocks[j]);
      }
    }
    constraint(ids.length, draft.nr, rules.goal - state.stocks[draft.nr]);
    for (let i = 0; i < locked; ++i) {
      const from = i ? baseline[i - 1].state.time : state.time;
      fixTimingVariable(rows, bounds, rates.length, i, (baseline[i].state.time - from) / 3600);
    }
    const solution = minimumIntervals(rows, bounds, rates.length, until);
    if (!solution) return null;
    const anchors = allocate(Float64Array, new Float64Array(ids.length), draft.allocations);
    let best = null;
    for (const durations of [solution.values, solution.fallback].filter(Boolean)) {
      let at = state.time;
      const times = Array.from(durations.subarray(0, ids.length), (duration, i) => {
        at = i < locked ? baseline[i].state.time : at + 3600 * Math.max(0, duration);
        return at;
      });
      // Try dropping anchors on purchases with no rate decrease.
      const reduced = times.map((time, i) => i < locked || rates[i].some((rate, j) => rate > rates[i + 1][j]) ? time : 0);
      for (const notBefore of [reduced, times]) {
        if (notBefore === reduced && performance.now() >= until) continue;
        notBefore.forEach((time, i) => memory().setFloat64(anchors + i * 8, time, true));
        const finish = engine._ie_replay(draft.model, draft.start, order, ids.length, anchors, rules.goal, draft.frame);
        if (!Number.isFinite(finish) || finish >= (best?.finish ?? asap) - 1e-4 ||
            memory().getInt32(draft.frame + offsets.depth, true) !== ids.length) continue;
        try {
          const steps = replayTimeline(draft, ids, notBefore);
          if (!sameLockedPurchaseTimes(baseline, steps, locked)) continue;
          if (steps.some((step) => step.extraWait > 1e-4)) best = { finish, steps };
        } catch { /* Keep trying anchors and the primary fallback. */ }
      }
      if (best) break;
    }
    return best ?? { finish: asap };
  } finally {
    dispose(draft);
  }
}

const presentationJobs = new Map();
let presentationRun, presentationInput, presentationDraft;

function resetPresentationModel() {
  dispose(presentationDraft);
  presentationDraft = presentationInput = undefined;
  presentationJobs.clear();
}
let presentationStats = null;

function snapshotPresentationStats() {
  if (!presentationStats) presentationStats = createPresentationStats();
  presentationStats.revision++;
  return { ...presentationStats, methods: Object.fromEntries(Object.entries(presentationStats.methods)
    .map(([kind, method]) => [kind, { ...method }])) };
}

function polishPurchaseOrder(message) {
  const input = JSON.stringify([message.rules, message.state, message.lockedPrefix ?? []]);
  if (presentationRun !== message.id) {
    resetPresentationModel();
    presentationRun = message.id; presentationStats = createPresentationStats();
  }
  if (!presentationDraft || presentationInput !== input) {
    resetPresentationModel();
    presentationDraft = buildModel(message.rules, message.state);
    presentationInput = input;
  }
  const draft = presentationDraft;
  try {
    const replay = (moves) => {
      if (moves.length < (message.lockedPrefix?.length ?? 0)) return null;
      const temp = [];
      try {
        const ids = moveIds(draft, moves);
        const finish = engine._ie_replay(draft.model, draft.start,
          ids.length ? allocate(Uint8Array, ids, temp) : 0, ids.length, 0, message.rules.goal, draft.frame);
        const value = plan(draft, finish);
        return value && value.moves.length >= (message.lockedPrefix?.length ?? 0) ? value : null;
      } finally { temp.forEach((ptr) => engine._free(ptr)); }
    };
    const legal = (moves) => {
      if (message.lockedPrefix?.some((token, i) => i < moves.length && moves[i] !== token)) return false;
      const levels = draft.initial.levels.slice();
      for (const token of moves) {
        const action = draft.actions[draft.actionIds.get(token)];
        if (!action || levels[action.slot] !== action.level - 1 ||
            (action.slot < draft.nc && action.slot > 0 && levels[action.slot - 1] === 0)) return false;
        levels[action.slot]++;
      }
      return true;
    };
    legal.lockedLength = message.lockedPrefix?.length ?? 0;
    legal.canMoveAcross = (moving, crossed, direction) => {
      const a = draft.actions[draft.actionIds.get(moving)];
      const b = draft.actions[draft.actionIds.get(crossed)];
      return presentationMoveAcross(a, b, draft.nc, direction);
    };
    function timing(value) {
      const ids = moveIds(draft, value.moves);
      if (draft.toggle) return { ...toggleAsapTimeline(draft, ids, message.rules.goal), moves: value.moves,
        asapFinish: value.finish };
      draft.next ??= blankFrame(draft.allocations);
      draft.flows ??= allocate(Float64Array, new Float64Array(5), draft.allocations);
      return { finish: value.finish, steps: replayTimeline(draft, ids), moves: value.moves, asapFinish: value.finish };
    }
    let job = presentationJobs.get(message.key);
    if (!job) {
      const initial = replay(message.moves);
      if (!initial) throw Error("Could not replay presentation candidate");
      presentationStats.plansStarted++;
      const original = timing(initial);
      job = { search: presentationDescent(initial, legal, presentationStats), original, selected: original,
        reportedOrder: initial.moves.join("|") };
      presentationJobs.set(message.key, job);
      // Bound retained cursors; an evicted candidate can restart safely.
      if (presentationJobs.size > 16) presentationJobs.delete(presentationJobs.keys().next().value);
    }
    const until = performance.now() + 100;
    let remaining = 256;
    advancePresentationDescent(job.search, replay, () => --remaining >= 0 && performance.now() < until);
    const order = job.search.current.moves.join("|");
    const asapImprovement = order !== job.reportedOrder ?
      { moves: job.search.current.moves.slice(), finish: job.search.current.finish } : null;
    if (order !== job.reportedOrder) {
      const refined = timing(job.search.current);
      if (refined.finish < job.selected.finish - 1e-4) job.selected = refined;
      job.reportedOrder = order;
    }
    let timingContenders;
    if (job.search.complete) {
      const seen = new Set();
      timingContenders = [job.search.current, job.original, ...job.search.timingCandidates]
        .filter(candidate => {
          const key = candidate.moves.join("|");
          if (seen.has(key)) return false;
          seen.add(key); return true;
        }).map(candidate => ({ moves: candidate.moves.slice(), finish: candidate.finish }));
      presentationJobs.delete(message.key);
      presentationStats.plansCompleted++;
    }
    const result = { timing: job.selected, originalTiming: job.original, asapImprovement, polishingComplete: job.search.complete, timingContenders,
      presentationStats: snapshotPresentationStats() };
    return result;
  } catch (error) {
    resetPresentationModel();
    throw error;
  }
}

let timingRun, timingStats;
function optimizeTimingContenders(message) {
  if (timingRun !== message.id) { timingRun = message.id; timingStats = createPresentationStats(); }
  const until = performance.now() + (message.rules.champions.some(champion => champion.has_swap) ? 1500 : 200);
  let timing = null;
  const seen = new Set();
  for (const candidate of message.candidates.slice(0, 8)) {
    if (performance.now() >= until) break;
    const key = candidate.moves.join("|");
    if (seen.has(key)) continue;
    seen.add(key);
    timingStats.methods.lp.attempts++;
    const optimized = improveWaitTiming({ ...message, moves: candidate.moves, timingDeadline: until });
    if (!optimized?.steps || optimized.finish >= candidate.finish - 1e-4) continue;
    recordPresentationGain(timingStats.methods.lp, candidate.finish - optimized.finish);
    if (optimized.finish < (timing?.finish ?? Infinity))
      timing = { ...optimized, moves: candidate.moves, asapFinish: candidate.finish };
  }
  timingStats.revision++;
  return { timing, presentationStats: { ...timingStats, methods: { lp: { ...timingStats.methods.lp } } } };
}

onmessage = ({ data: message }) => {
  if (message.type === "optimize-timings") {
    try {
      reply("lp-timing", { id: message.id, request: message.request, ...optimizeTimingContenders(message) });
    } catch {
      reply("lp-timing", { id: message.id, request: message.request, timing: null });
    }
    return;
  }
  if (message.type === "discard-polish") {
    if (message.id === presentationRun) presentationJobs.delete(message.key);
    return;
  }
  if (message.type === "reset") {
    resetPresentationModel(); presentationRun = timingRun = undefined; presentationStats = timingStats = null; return;
  }
  if (message.type !== "optimize-waits") return;
  try {
    reply("wait-timing", { id: message.id, key: message.key, ...polishPurchaseOrder(message) });
  } catch {
    reply("wait-timing", { id: message.id, key: message.key, timing: null,
      presentationStats: snapshotPresentationStats() });
  }
};
