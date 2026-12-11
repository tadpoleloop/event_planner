function replayTimeline(session, ids, notBefore) {
  let from = session.frame, to = session.next;
  engine.HEAPU8.copyWithin(from, session.start, session.start + engine._ie_frame_size());
  const steps = [];
  for (let index = 0; index < ids.length; ++index) {
    const action = session.actions[ids[index]];
    const anchor = notBefore?.[index] ?? 0;
    const earliest = anchor > 0 && engine._ie_buy(session.model, from, ids[index], 0, to)
      ? memory().getFloat64(to + offsets.time, true) : null;
    if (!engine._ie_buy(session.model, from, ids[index], anchor, to)) {
      throw new Error("The purchase could not be replayed.");
    }
    const before = frameState(from, session);
    const state = frameState(to, session);
    engine._ie_rates(session.model, to, session.flows);
    const view = memory();
    const rates = Array.from({ length: session.nr + 1 }, (_, i) => view.getFloat64(session.flows + i * 8, true));
    const step = { ...action, state, wait: Math.max(0, state.time - before.time), rates };
    if (earliest !== null && state.time > earliest + 1e-4) step.extraWait = state.time - earliest;
    steps.push(step);
    [from, to] = [to, from];
  }
  return steps;
}

function toggleRates(phase, modes) {
  const rates = [...phase.pure];
  for (const [champion, options] of phase.hybrid) {
    options[Number(modes[champion])].forEach((rate, i) => { rates[i] += rate; });
  }
  return rates;
}

function togglePhases(session, ids) {
  const allocations = [], stride = flowSlots * (1 + 2 * maxChampions);
  try {
    const order = ids.length ? allocate(Uint8Array, ids, allocations) : 0;
    const phases = allocate(Float64Array, new Float64Array((ids.length + 1) * stride), allocations);
    if (!engine._ie_toggle_phases(session.model, session.start, order, ids.length, phases)) {
      throw new Error("The toggle order contains an illegal purchase.");
    }
    const output = new Float64Array(engine.HEAPU8.buffer, phases, (ids.length + 1) * stride);
    const rates = (start) => Array.from(output.subarray(start, start + session.nr + 1));
    return Array.from({ length: ids.length + 1 }, (_, i) => {
      const start = i * stride, pure = rates(start), hybrid = new Map();
      for (let champion = 0; champion < session.nc; ++champion) {
        const regularStart = start + flowSlots * (1 + 2 * champion);
        const regular = rates(regularStart);
        if (regular.some((rate) => rate > 0)) {
          hybrid.set(champion, [regular, rates(regularStart + flowSlots)]);
        }
      }
      return { pure, hybrid, cost: session.actions[ids[i]]?.cost ?? null };
    });
  } finally {
    allocations.forEach((ptr) => engine._free(ptr));
  }
}

function toggleTimeline(session, phases, ids, waits, split, goal, showDeliberateWaits = false) {
  const initial = session.initial;
  const levels = [...initial.levels], modes = [...initial.modes], stocks = [...initial.stocks];
  const steps = [];
  let time = initial.time;
  function snapshot(action, wait, phase) {
    return { ...action, state: { ...initial, time, levels: [...levels], modes: [...modes], stocks: [...stocks] },
      wait, rates: toggleRates(phase, modes) };
  }
  for (const [i, phase] of phases.entries()) {
    const seconds = waits[i], end = time + seconds, switches = [];
    let affordableAt;
    function advance(to) {
      const wait = Math.max(0, to - time), rates = toggleRates(phase, modes);
      if (showDeliberateWaits && phase.cost && affordableAt === undefined) {
        const needed = Math.max(0, ...phase.cost.map((cost, j) =>
          cost > stocks[j] ? (cost - stocks[j]) / rates[j] : 0));
        if (needed <= wait) affordableAt = time + needed;
      }
      rates.forEach((rate, j) => { stocks[j] += wait * rate; });
      time = Math.max(time, to);
      return wait;
    }
    if (!Number.isFinite(end) || seconds < 0 ||
        Array.from(split[i]).some(([champion, alternate]) => !phase.hybrid.has(champion) ||
          !Number.isFinite(alternate) || alternate < -1e-7 || alternate > seconds + 1e-7)) {
      throw new Error("Invalid toggle interval.");
    }
    if (seconds > 0) {
      for (const champion of phase.hybrid.keys()) {
        const splitAt = Math.min(seconds, Math.max(0, split[i].get(champion) ?? 0));
        // Start in the current mode and switch only for time actually spent in the other mode.
        const other = modes[champion] ? seconds - splitAt : splitAt;
        if (other > 1e-7) switches.push([Math.max(time, end - other), champion, !modes[champion]]);
      }
    }
    switches.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    for (const [at, champion, alternate] of switches) {
      const wait = advance(at);
      modes[champion] = alternate;
      steps.push(snapshot({
        kind: "toggle", token: `toggle-${steps.length}-${champion}`, champion, alternate,
        name: session.rules.champions[champion].name,
      }, wait, phase));
    }
    const wait = advance(end);
    if (i === ids.length) break;
    const action = session.actions[ids[i]];
    phase.cost.forEach((cost, j) => {
      const stock = stocks[j] - cost;
      if (stock < -Math.max(1e-6, cost * 1e-9)) {
        throw new Error(`The toggle schedule could not afford ${action.name}.`);
      }
      stocks[j] = Math.max(0, stock);
    });
    levels[action.slot] = action.level;
    const extraWait = affordableAt === undefined ? 0 : time - affordableAt;
    steps.push(snapshot(extraWait > 1e-4 ? { ...action, extraWait } : action, wait, phases[i + 1]));
  }
  if (Number.isFinite(goal) && stocks[session.nr] < goal - Math.max(1e-6, goal * 1e-9)) {
    throw new Error("The toggle schedule did not reach the goal.");
  }
  return { finish: time, steps };
}

function toggleAsapTimeline(session, ids, goal, phases = togglePhases(session, ids), includeSchedule = false) {
  const temp = [];
  try {
    const order = ids.length ? allocate(Uint8Array, ids, temp) : 0;
    const stride = engine._ie_frame_size();
    const frames = allocate(Float64Array, new Float64Array((ids.length + 1) * stride / 8), temp);
    const alternates = allocate(Float64Array, new Float64Array((ids.length + 1) * maxChampions), temp);
    const finish = engine._ie_toggle_trace(session.model, session.start, order, ids.length, goal, frames, alternates);
    if (!Number.isFinite(finish)) throw new Error("The toggle plan could not be replayed.");
    const view = memory();
    const ends = ids.map((_, i) => view.getFloat64(frames + (i + 1) * stride + offsets.time, true));
    ends.push(finish);
    const waits = ends.map((end, i) => end - (i ? ends[i - 1] : session.initial.time));
    const split = phases.map((phase, i) => new Map(Array.from(phase.hybrid.keys(), (champion) =>
      [champion, view.getFloat64(alternates + 8 * (maxChampions * i + champion), true)])));
    const timing = toggleTimeline(session, phases, ids, waits, split, goal);
    if (includeSchedule) timing.intervalSchedule = { waits, split };
    return timing;
  } finally {
    temp.forEach((ptr) => engine._free(ptr));
  }
}
