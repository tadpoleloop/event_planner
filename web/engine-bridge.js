"use strict";

// Shared C++/WASM model ownership and wire-format decoding.
const offsets = { time: 0, stock: 8, levels: 48, moves: 63, depth: 168 };
const maxMoves = 104;
const maxChampions = 8, flowSlots = 5;
const deadline = 72 * 3600;

const memory = () => new DataView(engine.HEAPU8.buffer);

function lastError(fallback, session = false) {
  const ptr = session && engine._ie_session_error ? engine._ie_session_error() : engine._ie_last_error();
  const end = ptr ? engine.HEAPU8.indexOf(0, ptr) : -1;
  return end > ptr ? new TextDecoder().decode(engine.HEAPU8.subarray(ptr, end)) : fallback;
}

function allocate(Type, values, allocations) {
  const array = Type.from(values);
  const ptr = engine._malloc(array.byteLength);
  if (!ptr) throw new Error("Could not allocate solver memory.");
  engine.HEAPU8.set(new Uint8Array(array.buffer), ptr);
  allocations.push(ptr);
  return ptr;
}

function blankFrame(allocations) {
  return allocate(Uint8Array, new Uint8Array(engine._ie_frame_size()), allocations);
}

function writeFrame(ptr, state) {
  const space = memory();
  space.setFloat64(ptr + offsets.time, state.time, true);
  state.stocks.forEach((value, i) => space.setFloat64(ptr + offsets.stock + 8 * i, value, true));
  engine.HEAPU8.set(state.levels, ptr + offsets.levels);
}

function frameState(ptr, session) {
  const space = memory();
  return {
    time: space.getFloat64(ptr + offsets.time, true),
    adBoost: session.adBoost, gemLevel: session.gemLevel,
    stocks: Array.from({ length: session.nr + 1 }, (_, j) => space.getFloat64(ptr + offsets.stock + 8 * j, true)),
    levels: Array.from(engine.HEAPU8.subarray(ptr + offsets.levels, ptr + offsets.levels + session.slots)),
  };
}

function buildModel(rules, state) {
  const adBoost = state.adBoost ?? true, gemLevel = state.gemLevel ?? 0;
  const nc = rules.n_champions, nr = rules.n_resources;
  const families = [...rules.champions, ...rules.resources, rules.speed, rules.damage];
  if (rules.speed2) families.push(rules.speed2);
  const toggle = Boolean(rules.speed2 || rules.champions.some((champion) => champion.has_swap));
  const modes = toggle ? state.modes ?? Array(nc).fill(false) : null;
  const caps = new Int32Array(15), costs = new Float64Array(15 * 11 * 4);
  const revenue = new Float64Array(8 * 11 * 5), duration = new Float64Array(8);
  const alternate = toggle ? new Float64Array(revenue.length) : null;
  const flags = toggle ? new Int32Array(8) : null;
  const actions = [];
  families.forEach((family, slot) => {
    caps[slot] = family.max_level;
    const prefix = slot < nc ? `c${slot}` : slot < nc + nr ? `r${slot - nc}` : ["s0", "d0", "z0"][slot - nc - nr];
    family.upgrade_costs.forEach((cost, level) => {
      const price = cost.slice(0, nr);
      costs.set(price, (slot * 11 + level) * 4);
      actions.push({ token: `${prefix}${level}`, slot, name: family.name, level: level + 1, cost: price });
    });
  });
  rules.champions.forEach((champion, slot) => {
    duration[slot] = champion.duration;
    champion.revenue.forEach((row, level) => {
      revenue.set([...row.slice(0, nr), row[4]], (slot * 11 + level + 1) * 5);
    });
    if (toggle) {
      flags[slot] = Number(Boolean(champion.has_swap)) + 2 * Number(Boolean(champion.role));
      if (champion.has_swap) champion.revenue_toggle.forEach((row, level) => {
        alternate.set([...row.slice(0, nr), row[4]], (slot * 11 + level + 1) * 5);
      });
    }
  });
  if (state.levels.length !== families.length || state.stocks.length !== nr + 1 ||
      !Number.isFinite(state.time) || state.time < 0 || state.time >= deadline ||
      typeof adBoost !== "boolean" || !Number.isInteger(gemLevel) || gemLevel < 0 || gemLevel > 5 ||
      state.stocks.some((x) => !Number.isFinite(x) || x < 0) ||
      state.levels.some((x, i) => !Number.isInteger(x) || x < 0 || x > caps[i]) ||
      (toggle && (!Array.isArray(modes) || modes.length !== nc ||
        Array.from(modes).some((mode, i) => typeof mode !== "boolean" ||
          (mode && (!rules.champions[i].has_swap || !state.levels[i])))))) {
    throw new Error("The player state has invalid levels, inventory or event time.");
  }
  const initial = { ...state, adBoost, gemLevel, ...(toggle ? { modes } : {}) };
  const actionIds = new Map(actions.map(({ token }, id) => [token, id]));
  const session = { nc, nr, slots: families.length, caps, actions, actionIds, rules, initial,
    toggle, adBoost, gemLevel, allocations: [] };
  const temp = [];
  try {
    const capsPtr = allocate(Int32Array, caps, temp);
    const modelArgs = [capsPtr, allocate(Float64Array, costs, temp),
      allocate(Float64Array, revenue, temp), allocate(Float64Array, duration, temp), nc, nr,
      adBoost ? 1 : 0, gemLevel];
    session.model = toggle ? engine._ie_model_create_toggle(...modelArgs,
      allocate(Float64Array, alternate, temp), allocate(Int32Array, flags, temp)) :
      engine._ie_model_create_boosted(...modelArgs);
    if (!session.model) throw new Error(lastError("Event rules could not be loaded."));
    session.start = blankFrame(session.allocations);
    session.frame = blankFrame(session.allocations);
    writeFrame(session.start, state);
    return session;
  } catch (error) {
    dispose(session);
    throw error;
  } finally {
    temp.forEach((ptr) => engine._free(ptr));
  }
}

function dispose(session) {
  if (!session) return;
  if (session.handle) engine._ie_session_delete(session.handle);
  if (session.model) engine._ie_model_delete(session.model);
  session.allocations.forEach((ptr) => engine._free(ptr));
}

function moveIds(session, moves) {
  if (!Array.isArray(moves) || moves.length > maxMoves) throw new Error("Invalid purchase order.");
  return Array.from(moves, (token) => {
    const id = session.actionIds.get(token);
    if (id === undefined) throw new Error("The plan has an unknown purchase.");
    return id;
  });
}

function plan(session, finish) {
  if (!Number.isFinite(finish)) return null;
  const depth = memory().getInt32(session.frame + offsets.depth, true);
  if (depth < 0 || depth > maxMoves) throw new Error("Invalid solver output.");
  return { finish, moves: Array.from(engine.HEAPU8.subarray(session.frame + offsets.moves,
    session.frame + offsets.moves + depth), (id) => session.actions[id].token),
    ...(session.locked ? { treeDepth: session.locked } : {}) };
}

