"use strict";

// Improved ASAP orders feed MCTS; LP timings remain presentation-only.
function createPresentationStats() {
  const methods = {};
  for (const kind of ["relocate", "swap", "window", "paired-window", "lp"])
    methods[kind] = { attempts: 0, improvements: 0, savedSeconds: 0, largestGain: 0, skipped: 0 };
  return { revision: 0, plansStarted: 0, plansCompleted: 0, methods };
}

function recordPresentationGain(method, gain) {
  if (!method || !Number.isFinite(gain) || gain <= 1e-4) return;
  method.improvements++;
  method.savedSeconds += gain;
  method.largestGain = Math.max(method.largestGain, gain);
}

function presentationMoveAcross(a, b, champions, direction) {
  if (!a || !b || a.slot === b.slot) return false;
  if (a.slot >= champions || a.level !== 1 || b.slot >= champions || b.level !== 1) return true;
  return direction < 0 ? b.slot > a.slot : b.slot < a.slot;
}

function* presentationRelocationNeighbors(moves, legal = () => true) {
  const locked = legal.lockedLength ?? 0;
  for (let from = locked; from < moves.length; ++from) {
    for (const direction of [-1, 1]) {
      for (let to = from + direction; to >= locked && to < moves.length; to += direction) {
        // Once a prerequisite is crossed, every farther destination is invalid.
        if (legal.canMoveAcross && !legal.canMoveAcross(moves[from], moves[to], direction)) break;
        const next = moves.slice();
        next.splice(to, 0, next.splice(from, 1)[0]);
        if (!legal.canMoveAcross && !legal(next)) break;
        yield { kind: 'relocate', from, to, moves: next };
      }
    }
  }
}
function* presentationBasicNeighbors(moves, legal) {
  yield* presentationRelocationNeighbors(moves, legal);
  for (let i = legal?.lockedLength ?? 0; i < moves.length; ++i) for (let j = i + 1; j < moves.length; ++j) {
    const next = moves.slice(); [next[i], next[j]] = [next[j], next[i]];
    yield { kind: 'swap', moves: next };
  }
}
function presentationDescent(initial, legal, stats = null) {
  return { current: initial, cursor: presentationBasicNeighbors(initial.moves, legal),
    complete: false, proposals: 0, accepted: 0, legal, stats,
    timingCandidates: [], timingSeen: 0, timingRandom: 1 };
}

function retainTimingCandidate(search, value) {
  if (!value || !Number.isFinite(value.finish)) return;
  // Reservoir sampling includes rejected neighbors without favoring ASAP scores.
  const count = ++search.timingSeen;
  search.timingRandom = (Math.imul(search.timingRandom, 1664525) + 1013904223) >>> 0;
  const index = count <= 6 ? count - 1 : Math.floor(search.timingRandom / 4294967296 * count);
  if (index < 6) search.timingCandidates[index] = { moves: value.moves.slice(), finish: value.finish };
}

// Keep the live generator between grants so interrupted enumeration is not repeated.
function advancePresentationDescent(search, replay, canContinue) {
  while (!search.complete && canContinue()) {
    const next = search.cursor.next();
    if (next.done) { search.complete = true; break; }
    search.proposals++;
    const method = search.stats?.methods[next.value.kind];
    if (!search.legal(next.value.moves)) { if (method) method.skipped++; continue; }
    if (method) method.attempts++;
    const scored = replay(next.value.moves);
    retainTimingCandidate(search, scored);
    if (!scored || scored.finish >= search.current.finish - 1e-4) continue;
    recordPresentationGain(method, search.current.finish - scored.finish);
    search.current = scored;
    search.accepted++;
    search.cursor = presentationBasicNeighbors(scored.moves, search.legal);
  }
  return search;
}
