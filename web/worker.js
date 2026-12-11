"use strict";

let engine, active, timer, running = false, searchSeconds = 0, clock = 0;
const maxProofSeconds = 30;
const defaultBoundMode = 2;
// Leave room for vector reallocation, graft indexes and temporary replay work.
const maxBrowserTreeNodes = 1000000;

const reply = (type, data = {}) => postMessage({ type, ...data });

function seedPlan(session, ids, polish = false) {
  const temp = [];
  try {
    const ptr = ids.length ? allocate(Uint8Array, ids, temp) : 0;
    return polish ? engine._ie_session_polish_plan(session.handle, ptr, ids.length)
      : engine._ie_session_seed_plan(session.handle, ptr, ids.length);
  } finally {
    temp.forEach((ptr) => engine._free(ptr));
  }
}

function buildSession(message) {
  const { rules, state, settings } = message;
  const session = buildModel(rules, state);
  session.id = message.id;
  const temp = [];
  try {
    session.estimatedNodes = session.toggle ? null : estimateProofNodes(state.levels, session.caps);
    if (message.role === "proof") {
      if (session.toggle) throw new Error("Finish verification is unavailable for this event.");
      session.proof = { status: "idle", revision: 0, budgetSeconds: 0, capReason: null, boundMode: null, lastSeed: null };
    }
    session.next = blankFrame(session.allocations);
    session.flows = allocate(Float64Array, new Float64Array(5), session.allocations);
    session.rolloutStats = allocate(Float64Array, new Float64Array(4), session.allocations);
    session.rolloutSamples = new Map();
    session.rolloutAttempts = 0;
    const options = allocate(Uint8Array, new Uint8Array(engine._ie_options_size()), temp);
    memory().setInt32(options, settings.acceptance === "greedy" ? 1 : 0, true);
    memory().setInt32(options + 4, ["mixed", "insert", "cycles"].indexOf(settings.mutation), true);
    memory().setFloat64(options + 8, settings.temperature_start, true);
    memory().setFloat64(options + 16, settings.temperature_end, true);
    const profiles = allocate(Float64Array, settings.profiles.flat(), temp);
    const args = [session.model, session.start, rules.goal, settings.seed,
      profiles, settings.profiles.length, settings.restart_probability, settings.prefix_every,
      settings.batch_evaluations, options, allocate(Int32Array, session.caps, temp), session.nc, session.nr];
    session.locked = message.lockedPrefix?.length ?? 0;
    if (session.locked) {
      const prefix = moveIds(session, message.lockedPrefix);
      session.handle = engine._ie_session_create_locked(...args, allocate(Uint8Array, prefix, temp), prefix.length);
    } else session.handle = engine._ie_session_create(...args);
    if (!session.handle) throw new Error(lastError("Could not start from those player levels.", true));
    if (message.role !== "proof") {
      setTreeOptions(session, { ...settings.tree, ...message.tree }, true);
      session.tree = allocate(Uint32Array, new Uint32Array(21), session.allocations);
    }
    if (message.savedMoves !== null && message.savedMoves !== undefined) {
      const ids = moveIds(session, message.savedMoves);
      if (typeof engine._ie_session_seed_plan !== "function" ||
          !seedPlan(session, ids)) {
        throw new Error("The saved plan could not be validated from this state.");
      }
    }
    return session;
  } catch (error) {
    dispose(session);
    throw error;
  } finally {
    temp.forEach((ptr) => engine._free(ptr));
  }
}

function setTreeOptions(session, settings, starting = false) {
  const { expansionBatches, visitBonus, nodeLimit, grafts = 2,
    graftFingerprint = false, graftRecipientCounts = false,
    dominancePruning = Boolean(session.treeSettings?.dominancePruning) } = settings;
  if (!Number.isInteger(expansionBatches) || expansionBatches < 1 || expansionBatches > 0x7fffffff ||
      !Number.isInteger(nodeLimit) || nodeLimit < 1 || nodeLimit > 0x7fffffff ||
      !Number.isFinite(visitBonus) || visitBonus < 0 || typeof dominancePruning !== "boolean" ||
      (starting && (![0, 1, 2, 3].includes(grafts) ||
        typeof graftFingerprint !== "boolean" || typeof graftRecipientCounts !== "boolean"))) {
    throw new Error("Invalid tree search settings.");
  }
  if (!starting && dominancePruning !== Boolean(session.treeSettings.dominancePruning))
    throw new Error("Restart the search to change dominance pruning.");
  const effectiveLimit = Math.min(nodeLimit, maxBrowserTreeNodes);
  const updated = starting
    ? engine._ie_session_enable_tree(session.handle, expansionBatches, visitBonus, effectiveLimit, grafts,
      Number(graftFingerprint), Number(graftRecipientCounts))
    : engine._ie_session_update_tree_options(session.handle, expansionBatches, visitBonus, effectiveLimit);
  if (!updated) throw new Error("Invalid tree search settings.");
  if (starting && !engine._ie_session_dominance_policy(session.handle, Number(dominancePruning)))
    throw new Error("Could not configure dominance pruning.");
  session.treeSettings = { ...settings, dominancePruning };
}

function estimateProofNodes(levels, caps) {
  const limit = BigInt(Number.MAX_SAFE_INTEGER);
  let counts = [1n], total = 1n;
  for (const [slot, level] of levels.entries()) {
    const remaining = caps[slot] - level;
    if (!remaining) continue;
    const next = Array(counts.length + remaining).fill(0n);
    total = 0n;
    for (let length = 0; length < counts.length; ++length) {
      let placements = 1n;
      for (let take = 0; take <= remaining; ++take) {
        // Interleave the new chain without changing the order within either sequence.
        const added = counts[length] * placements;
        total += added;
        if (total >= limit) return Number.MAX_SAFE_INTEGER;
        next[length + take] += added;
        placements = placements * BigInt(length + take + 1) / BigInt(take + 1);
      }
    }
    counts = next;
  }
  return Number(total);
}

function quoteUpgrades(message) {
  // The draft is independent of the state the solver is searching from.
  const draft = buildModel(message.rules, message.state);
  try {
    const { levels, time } = message.state;
    const rates = draft.toggle ? toggleRates(togglePhases(draft, [])[0], draft.initial.modes) : null;
    const options = Array.from({ length: draft.slots }, (_, slot) => ({ slot, reason: "Maxed" }));
    draft.actions.forEach((action, id) => {
      const { slot, level, token } = action;
      if (level !== levels[slot] + 1) return;
      if (slot < draft.nc && levels.slice(0, slot).some((owned) => owned === 0)) {
        options[slot] = { slot, token, reason: "Locked" };
      } else if (rates) {
        const state = draft.initial;
        const wait = Math.max(0, ...action.cost.map((cost, i) =>
          cost > state.stocks[i] ? (cost - state.stocks[i]) / rates[i] : 0));
        if (!Number.isFinite(wait)) {
          options[slot] = { slot, token, reason: "Unavailable" };
        } else if (time + wait >= deadline) {
          options[slot] = { slot, token, reason: "Too late", wait };
        } else {
          const stocks = state.stocks.map((stock, i) => Math.max(0, stock + rates[i] * wait - (action.cost[i] ?? 0)));
          const owned = [...levels];
          owned[slot] = level;
          options[slot] = { slot, token, wait, state: { ...state, time: time + wait, stocks, levels: owned } };
        }
      } else if (!engine._ie_buy(draft.model, draft.start, id, 0, draft.frame)) {
        options[slot] = { slot, token, reason: "Unavailable" };
      } else {
        const state = frameState(draft.frame, draft);
        const wait = Math.max(0, state.time - time);
        options[slot] = state.time >= deadline ? { slot, token, reason: "Too late", wait }
          : { slot, token, state, wait };
      }
    });
    reply("upgrade-options", { revision: message.revision, options });
  } finally {
    dispose(draft);
  }
}

function waitWithoutBuying({ rules, state, duration }) {
  const time = state.time + duration;
  if (!Number.isFinite(duration) || duration <= 0 || time <= state.time) {
    throw new Error("Enter a positive wait duration.");
  }
  if (time >= deadline) throw new Error("This wait would reach or pass the 72-hour deadline.");
  const draft = buildModel(rules, state);
  try {
    let rates;
    if (draft.toggle) {
      rates = toggleRates(togglePhases(draft, [])[0], draft.initial.modes);
    } else {
      engine._ie_rates(draft.model, draft.start, draft.frame);
      rates = Array.from({ length: draft.nr + 1 }, (_, i) => memory().getFloat64(draft.frame + i * 8, true));
    }
    const result = draft.toggle ? { ...draft.initial } : frameState(draft.start, draft);
    result.time = time;
    result.stocks = result.stocks.map((stock, i) => {
      const remaining = stock + rates[i] * (time - state.time);
      if (!Number.isFinite(remaining)) throw new Error("Production could not be calculated for this state.");
      if (remaining < -1e-7) throw new Error(`${rules.resources[i]?.name ?? "Damage"} would run out. Enter a shorter wait.`);
      return Math.max(0, remaining);
    });
    return result;
  } finally {
    dispose(draft);
  }
}

function inspectTree(session, message) {
  const read = (id, detail = false) => {
    const { tree, handle, next, frame } = session;
    const finish = engine._ie_session_tree_node(handle, id, tree, next, frame);
    const info = Array.from({ length: 21 }, (_, slot) => memory().getUint32(tree + 4 * slot, true));
    const depth = memory().getInt32(next + offsets.depth, true);
    if (depth < 0) return null;
    const prefix = Array.from(engine.HEAPU8.subarray(next + offsets.moves, next + offsets.moves + depth),
      (action) => session.actions[action].token);
    return { id, parent: info[0] - 1, visits: info[1], batches: info[2], expansion: info[3],
      graftsReceived: engine._ie_session_node_grafts_received(handle, id),
      polishUpdates: engine._ie_session_node_polish_updates(handle, id),
      score: id ? engine._ie_session_tree_score(handle, id) : null,
      prefix, time: memory().getFloat64(next + offsets.time, true),
      finish: Number.isFinite(finish) ? finish : null,
      ...(detail ? {
        plan: plan(session, finish), preferred: info[5] - 1, children: info.slice(6, 6 + info[4]) } : {}) };
  };
  const validId = Number.isInteger(message.node) && message.node >= 0 && message.node <= 0x7fffffff;
  const selected = session.tree && validId ? read(message.node, true) : null;
  if (!selected) {
    reply("tree-node", { id: session.id, request: message.request });
    return;
  }
  const children = selected.children.map((id) => read(id));
  const path = [selected.id];
  for (let parent = selected.parent; parent >= 0;) {
    const ancestor = read(parent);
    if (ancestor.expansion === 4) selected.suppressed = true;
    path.unshift(parent);
    parent = ancestor.parent;
  }
  reply("tree-node", { id: session.id, request: message.request, selected, children, path });
}

function presentationCandidates(session, message) {
  const excluded = new Set(Array.isArray(message.exclude) ? message.exclude.slice(0, 1100) : []);
  const candidates = new Map();
  const offer = finish => {
    if (!Number.isFinite(finish)) return;
    const value = plan(session, finish);
    if (!value?.moves.length) return;
    const key = value.moves.join("|");
    if (!excluded.has(key)) candidates.set(key, value);
  };
  const count = engine._ie_session_candidate_count(session.handle);
  for (let i = 0; i < Math.min(count, 12); ++i)
    offer(engine._ie_session_candidate(session.handle, i, session.frame));
  const nodes = engine._ie_session_node_count(session.handle);
  const start = (session.presentationCursor ?? 0) < nodes ? (session.presentationCursor ?? 0) : 0;
  const end = Math.min(nodes, start + 256);
  for (let i = start; i < end; ++i)
    offer(engine._ie_session_tree_node(session.handle, i, session.tree, session.next, session.frame));
  session.presentationCursor = end === nodes ? 0 : end;
  reply("presentation-candidates", { id: session.id, request: message.request,
    candidates: [...candidates.values()].sort((a, b) => a.finish - b.finish).slice(0, 8),
    exhausted: end === nodes, batches: engine._ie_session_batches(session.handle) });
}

function* refinementCandidates(session) {
  const retained = new Set(), heap = [];
  const offer = (finish) => {
    if (!Number.isFinite(finish) || (heap.length === 10000 && finish >= heap[0].finish)) return;
    const candidate = plan(session, finish);
    if (!candidate) return;
    delete candidate.treeDepth;
    const key = candidate.moves.join("|");
    if (retained.has(key)) return;
    candidate.key = key;
    retained.add(key);
    if (heap.length < 10000) {
      let i = heap.length;
      heap.push(candidate);
      while (i && heap[Math.floor((i - 1) / 2)].finish < candidate.finish) {
        heap[i] = heap[Math.floor((i - 1) / 2)];
        i = Math.floor((i - 1) / 2);
      }
      heap[i] = candidate;
    } else {
      retained.delete(heap[0].key);
      let i = 0;
      while (2 * i + 1 < heap.length) {
        let child = 2 * i + 1;
        if (child + 1 < heap.length && heap[child + 1].finish > heap[child].finish) ++child;
        if (heap[child].finish <= candidate.finish) break;
        heap[i] = heap[child];
        i = child;
      }
      heap[i] = candidate;
    }
  };
  for (let i = 0; i < engine._ie_session_candidate_count(session.handle); ++i)
    offer(engine._ie_session_candidate(session.handle, i, session.frame));
  const count = engine._ie_session_node_count(session.handle);
  for (let i = 0; i < count; ++i) {
    offer(engine._ie_session_tree_node(session.handle, i, session.tree, session.next, session.frame));
    if ((i + 1) % 256 === 0) yield;
  }
  return heap.sort((a, b) => a.finish - b.finish).map(({ key, ...candidate }) => candidate);
}

function report(status) {
  if (!active) return;
  const session = active, { handle, frame } = session;
  const revision = session.reportRevision = (session.reportRevision ?? 0) + 1;
  let treeSolved = false;
  if (session.tree) {
    engine._ie_session_tree_node(handle, 0, session.tree, session.next, frame);
    treeSolved = memory().getUint32(session.tree + 12, true) === 2;
  }
  if (status !== "complete" || !treeSolved) {
    publishSnapshot(session, status, treeSolved);
    return;
  }
  const scan = refinementCandidates(session);
  function collect() {
    if (active !== session || session.reportRevision !== revision) return;
    try {
      const next = scan.next();
      if (next.done) publishSnapshot(session, status, treeSolved, next.value);
      else setTimeout(collect, 0);
    } catch (error) {
      reply("error", { id: session.id, message: error.message });
    }
  }
  collect();
}

function publishSnapshot(session, status, treeSolved, refinementPlans) {
  const { handle, frame, id } = session;
  const best = plan(session, engine._ie_session_best(handle, frame));
  const candidates = [];
  if (typeof engine._ie_session_candidate_count === "function") {
    const count = Math.min(6, engine._ie_session_candidate_count(handle));
    for (let index = 0; index < count; ++index) {
      const candidate = plan(session, engine._ie_session_candidate(handle, index, frame));
      if (candidate) candidates.push(candidate);
    }
  }
  const rollouts = { samples: [...session.rolloutSamples], attempted: session.rolloutAttempts };
  session.rolloutSamples.clear(); session.rolloutAttempts = 0;
  reply("snapshot", { id, status, best, candidates, treeSolved, refinementPlans, rollouts, elapsed: elapsed(), estimatedNodes: session.estimatedNodes,
    evaluations: engine._ie_session_evaluations(handle), batches: engine._ie_session_batches(handle),
    ...(session.tree ? { totalNodes: engine._ie_session_node_count(handle), expandedNodes: engine._ie_session_expanded_nodes(handle),
      browserTreeLimit: session.treeSettings.nodeLimit > maxBrowserTreeNodes ? maxBrowserTreeNodes : null,
      graftAttempts: engine._ie_session_graft_attempts(handle),
      graftImprovements: engine._ie_session_graft_improvements(handle),
      broadcastAttempts: engine._ie_session_broadcast_attempts(handle),
      maxBroadcastFanout: engine._ie_session_max_broadcast_fanout(handle),
      graftRepeatSkips: engine._ie_session_graft_repeat_skips(handle) } : {}),
  });
}

function elapsed() {
  return searchSeconds + (running ? (performance.now() - clock) / 1000 : 0);
}

function pause(publish = true) {
  if (active) active.reportRevision = (active.reportRevision ?? 0) + 1;
  clearTimeout(timer);
  searchSeconds = elapsed();
  running = false;
  if (!publish || !active) return;
  if (active.proof) {
    if (active.proof.status === "checking") active.proof.status = "paused";
    reportProof();
  } else report("paused");
}

function stepSearch(session) {
  const completed = engine._ie_session_step(session.handle, 1);
  if (completed < 0) return completed;
  // One result per batch: retain exact multiplicities, not individual trial scores.
  engine._ie_session_take_rollout_stats(session.handle, session.rolloutStats);
  const stats = memory(), count = stats.getFloat64(session.rolloutStats + 8, true);
  const attempted = stats.getFloat64(session.rolloutStats + 16, true);
  if (count > 1 || attempted > 1) throw new Error("Expected one rollout result per search batch.");
  session.rolloutAttempts += attempted;
  if (count === 1) {
    const finish = stats.getFloat64(session.rolloutStats, true);
    session.rolloutSamples.set(finish, (session.rolloutSamples.get(finish) ?? 0) + 1);
  }
  return completed;
}

function search() {
  if (!active || running || active.proof) return;
  running = true;
  clock = performance.now();
  let nextReport = clock;
  function work() {
    if (!running) return;
    try {
      const until = performance.now() + 8;
      let calls = 0;
      do {
        const completed = stepSearch(active);
        if (completed < 0) throw new Error(lastError("The search stopped unexpectedly.", true));
        if (completed === 0) {
          pause(false);
          report("complete");
          return;
        }
      } while (++calls < 64 && performance.now() < until);
      const now = performance.now();
      if (now >= nextReport) {
        report("searching");
        nextReport = now + 90;
      }
      timer = setTimeout(work, 0);
    } catch (error) {
      pause(false);
      reply("error", { id: active.id, message: error.message });
    }
  }
  work();
}

function reportProof(extra = {}) {
  const { id, handle, frame, proof } = active;
  const best = plan(active, engine._ie_session_best(handle, frame));
  const nodes = engine._ie_session_proof_nodes(handle);
  const { status, budgetSeconds, capReason, boundMode } = proof;
  reply("proof-snapshot", { id, status, revision: proof.revision, checking: running, best, nodes, elapsed: elapsed(),
    budgetSeconds, capReason, boundMode,
    ...extra });
}

function stopProof(status, capReason = null, extra) {
  pause(false);
  active.proof.status = status;
  active.proof.capReason = capReason;
  reportProof(extra);
}

function runProof() {
  const { handle, frame, proof } = active;
  running = true;
  proof.status = "checking";
  clock = performance.now();
  let nextReport = clock;

  function work() {
    if (!running) return;
    try {
      const until = performance.now() + 8;
      do {
        if (elapsed() >= proof.budgetSeconds) {
          stopProof("capped", "time");
          return;
        }
        const status = engine._ie_session_proof_step(handle, 128);
        if (status === 2) {
          stopProof(Number.isFinite(engine._ie_session_best(handle, frame)) ? "certified" : "exhausted");
          return;
        }
        if (status === 3) {
          stopProof("capped", "nodes");
          return;
        }
        if (status !== 1) throw new Error(lastError("The finish check stopped unexpectedly.", true));
      } while (performance.now() < until);
      const now = performance.now();
      if (now >= nextReport) {
        reportProof();
        nextReport = now + 140;
      }
      timer = setTimeout(work, 0);
    } catch (error) {
      stopProof("error", null, { message: error.message });
    }
  }
  work();
}

function resumeProof(message) {
  if (active.proof.status === "idle" && message) setSearchMode(message);
  else if (!running && active.proof.status === "paused") runProof();
  else reportProof();
}

function setSearchMode(message) {
  const { handle, proof } = active;
  if (message.checking !== true) {
    pause();
    return;
  }
  if (running || ["certified", "exhausted"].includes(proof.status)) {
    reportProof();
    return;
  }
  if (proof.status === "paused") {
    resumeProof();
    return;
  }
  const seconds = message.budgetSeconds ?? maxProofSeconds;
  const maxNodes = message.maxNodes ?? Number.MAX_SAFE_INTEGER;
  const mode = message.boundMode ?? proof.boundMode ?? defaultBoundMode;
  if (!Number.isFinite(seconds) || seconds <= 0 || !Number.isSafeInteger(maxNodes) || maxNodes < 1 ||
      ![0, 1, 2].includes(mode)) throw new Error("Invalid finish check settings.");
  if (proof.boundMode !== mode && !engine._ie_session_proof_bound_mode?.(handle, mode)) {
    throw new Error(lastError("Could not set the finish check bound.", true));
  }
  proof.boundMode = mode;
  const visited = engine._ie_session_proof_nodes(handle);
  const limit = visited + Math.min(maxNodes, Number.MAX_SAFE_INTEGER - visited);
  if (!engine._ie_session_proof_start(handle, limit)) {
    throw new Error(lastError("Could not start the finish check.", true));
  }
  proof.budgetSeconds = searchSeconds + Math.min(seconds, maxProofSeconds);
  proof.capReason = null;
  runProof();
}

function seedProof(moves) {
  const ids = moveIds(active, moves);
  const key = ids.join(",");
  if (key === active.proof.lastSeed) return;
  const finished = ["certified", "exhausted"].includes(active.proof.status);
  const prior = finished ? engine._ie_session_best(active.handle, active.frame) : null;
  if (!seedPlan(active, ids)) {
    throw new Error("The plan could not be replayed from the finish check’s state.");
  }
  active.proof.lastSeed = key;
  if (finished && engine._ie_session_best(active.handle, active.frame) < prior) {
    stopProof("error", null, { message: "A verified plan beat the finished check. The result is not certified." });
    return;
  }
  reportProof();
}

function inspect(message) {
  const ids = moveIds(active, message.moves);
  const timeline = active.toggle ? toggleAsapTimeline(active, ids, message.partial ? Infinity : active.rules.goal) :
    { steps: replayTimeline(active, ids) };
  reply("timeline", { id: active.id, key: message.key, ...timeline });
}

function replayRecord({ rules, adBoost, gemLevel, moves, notBefore, switchTiming }) {
  if (!Number.isInteger(gemLevel) || gemLevel < 0 || gemLevel > 5 || typeof adBoost !== "boolean") {
    throw new Error("Record replay requires a valid gem level and a definite ad setting.");
  }
  if (!Array.isArray(moves) || moves.length > maxMoves) throw new Error("Invalid purchase order.");
  if (notBefore !== undefined && (!Array.isArray(notBefore) || notBefore.length !== moves.length ||
      Array.from(notBefore).some((time) => !Number.isFinite(time) || time < 0))) {
    throw new Error("Every purchase anchor must be a finite, nonnegative event time.");
  }
  const { n_champions: nc, n_resources: nr } = rules;
  const fresh = { time: 0, levels: Array(nc + nr + 2 + Number(Boolean(rules.speed2))).fill(0),
    stocks: Array(nr + 1).fill(0), adBoost, gemLevel };
  const draft = buildModel(rules, fresh);
  try {
    const ids = moveIds(draft, moves);
    if (draft.toggle) {
      if (notBefore !== undefined) throw new Error("Purchase anchors are unavailable for toggle records.");
      if (switchTiming !== undefined) {
        const { waits, split } = switchTiming;
        if (!Array.isArray(waits) || waits.length !== ids.length + 1 || !Array.isArray(split) ||
            split.length !== waits.length || !split.every((entries) => Array.isArray(entries) &&
              entries.length <= nc && entries.every((entry) => Array.isArray(entry) && entry.length === 2))) {
          throw new Error("The record has an invalid switch schedule.");
        }
        return toggleTimeline(draft, togglePhases(draft, ids), ids,
          waits, split.map((entries) => new Map(entries)), rules.goal, true);
      }
      return toggleAsapTimeline(draft, ids, rules.goal);
    }
    if (switchTiming !== undefined) throw new Error("This event has no production switches.");
    const ptr = ids.length ? allocate(Uint8Array, ids, draft.allocations) : 0;
    const anchors = notBefore?.length ? allocate(Float64Array, notBefore, draft.allocations) : 0;
    const finish = engine._ie_replay(draft.model, draft.start, ptr, ids.length, anchors, rules.goal, draft.frame);
    if (!Number.isFinite(finish)) throw new Error("The plan does not reach the goal with sustainable resources.");
    if (memory().getInt32(draft.frame + offsets.depth, true) !== ids.length) {
      throw new Error("The full purchase order does not lead to the replayed finish. Check for invalid or unnecessary final purchases.");
    }
    draft.next = blankFrame(draft.allocations);
    draft.flows = allocate(Float64Array, new Float64Array(5), draft.allocations);
    return { finish, steps: replayTimeline(draft, ids, notBefore) };
  } finally {
    dispose(draft);
  }
}

onmessage = ({ data: message }) => {
  try {
    if (message.type === "quote-upgrades") {
      quoteUpgrades(message);
    } else if (message.type === "replay-record") {
      reply("record-replay", { request: message.request, ...replayRecord(message) });
    } else if (message.type === "wait-draft") {
      reply("wait-result", { request: message.request, state: waitWithoutBuying(message) });
    } else if (message.type === "start") {
      pause(false);
      dispose(active);
      active = null;
      searchSeconds = 0;
      active = buildSession(message);
      if (active.proof) reportProof();
      else if (message.run) search();
      else report("paused");
    } else if (message.type === "reset") {
      pause(false);
      dispose(active);
      active = null;
    } else if (active?.id === message.id) {
      if (active.proof && ["pause", "resume", "search-mode"].includes(message.type) && Number.isSafeInteger(message.revision)) {
        active.proof.revision = message.revision;
      }
      if (message.type === "pause") pause();
      if (message.type === "resume") {
        if (active.proof) resumeProof({ ...message, checking: true });
        else search();
      }
      if (message.type === "inspect") inspect(message);
      if (message.type === "inspect-tree") inspectTree(active, message);
      if (message.type === "presentation-candidates") presentationCandidates(active, message);
      if (message.type === "polish-plan" && !active.proof) {
        // Replay the order here; presentation/LP finish values never score the tree.
        const accepted = seedPlan(active, moveIds(active, message.moves), true);
        reply("polish-plan", { id: active.id, accepted: Boolean(accepted) });
      }
      if (message.type === "tree-settings") {
        setTreeOptions(active, message.settings);
        reply("tree-settings", { id: message.id, request: message.request, settings: message.settings });
      }
      if (message.type === "search-mode" && active.proof) setSearchMode(message);
      if (message.type === "seed-proof" && active.proof) seedProof(message.moves);
    }
  } catch (error) {
    if (message.type === "quote-upgrades") {
      reply("upgrade-options", { revision: message.revision, error: error.message });
    } else if (message.type === "replay-record") {
      reply("record-replay", { request: message.request, error: error.message });
    } else if (message.type === "wait-draft") {
      reply("wait-result", { request: message.request, error: error.message });
    } else if (message.type === "inspect-tree") {
      reply("tree-node", { id: message.id, request: message.request, error: error.message });
    } else if (message.type === "presentation-candidates") {
      reply("presentation-candidates", { id: message.id, request: message.request,
        candidates: [], error: error.message });
    } else if (message.type === "tree-settings") {
      reply("tree-settings", { id: message.id, request: message.request, error: error.message });
    } else if (message.type === "seed-proof") {
      reply("seed-rejected", { id: message.id, message: error.message });
    } else if (message.type === "start" && message.role === "proof") {
      reply("proof-snapshot", { id: message.id, status: "error", checking: false, best: null, nodes: 0,
        elapsed: 0, budgetSeconds: 0, message: error.message });
    } else if (active?.proof && message.type !== "inspect") {
      stopProof("error", null, { message: error.message });
    } else {
      if (message.type !== "inspect") pause(false);
      reply("error", { id: message.id, key: message.key, inspect: message.type === "inspect", message: error.message });
    }
  }
};

IdleEventsModule().then((module) => {
  engine = module;
  if (engine._ie_frame_size() !== 176 || engine._ie_options_size() !== 24 || !engine._ie_session_create ||
      !engine._ie_session_create_locked || !engine._ie_model_create_boosted ||
      !engine._ie_model_create_toggle || !engine._ie_toggle_trace || !engine._ie_toggle_phases ||
      !engine._ie_session_proof_start) {
    throw new Error("The embedded solver has an incompatible interface.");
  }
  reply("ready");
}).catch((error) => reply("error", { message: `Could not load the solver. ${error.message}` }));
