"use strict";

const $ = (id) => document.getElementById(id);
const form = $("state-form");
const deadline = 72 * 3600;
const defaultBoosts = { adBoost: true, gemLevel: 0 };
const playerNameStorage = "idle-events-player-name";
const integer = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const quantity = new Intl.NumberFormat("en-US", { maximumFractionDigits: 3 });
const wholeQuantity = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0, signDisplay: "negative" });
const events = new Map(Object.entries(data.events));
const finishCheckSeconds = 30;
let eventId = events.keys().next().value;
let worker, ready = false, runId = 0, activeState = null, dirty = false, status = "loading";
let finishCheck = null, regularBest = null, solverUrl;

function currentEvent() { return events.get(eventId); }
function toggleEvent() { return currentEvent().rules.champions.some((champion) => champion.has_swap); }
function families() {
  const r = currentEvent().rules;
  return [...r.champions, ...r.resources, r.speed, r.damage, ...(r.speed2 ? [r.speed2] : [])];
}
function resources() { return [...currentEvent().rules.resources.map((x) => x.name), "Damage dealt"]; }
function sameState(a, b) {
  return Boolean(a && b && a.time === b.time && a.adBoost === b.adBoost && a.gemLevel === b.gemLevel &&
    ["levels", "stocks", "modes"].every((key) => {
      const left = a[key] || [], right = b[key] || [];
      return left.length === right.length && left.every((value, i) => value === right[i]);
    }));
}

function category(token) {
  return { c: "champion", r: "resource", s: "speed", z: "speed", d: "damage" }[token[0]];
}

function familyCategory(slot) {
  const { n_champions: nc, n_resources: nr } = currentEvent().rules;
  return slot < nc ? "champion" : slot < nc + nr ? "resource" : slot === nc + nr + 1 ? "damage" : "speed";
}

const categoryNames = { champion: "Champion", resource: "Resource boost", speed: "Speed boost",
  damage: "Damage boost", toggle: "Production switch", wait: "Wait" };

function markItem(element, type, resourceIndex) {
  element.dataset.category = type;
  if (type === "resource") element.style.setProperty("--item", colors[resourceIndex]);
  return element;
}

function resourceLabel(index, amount) {
  const names = resources();
  const type = index === names.length - 1 ? "damage" : "resource";
  const el = markItem(node("span", undefined, "resource-label"), type, index);
  const mark = node("i", undefined, "item-mark");
  mark.setAttribute("aria-hidden", "true");
  el.append(mark, amount === undefined ? names[index] : `${quantity.format(amount)} ${names[index]}`);
  return el;
}

function showCost(line, cost, caption = "Cost") {
  const labels = cost.slice(0, currentEvent().rules.n_resources).flatMap((value, i) => value ? [resourceLabel(i, value)] : []);
  const text = labels.length ? caption : caption === "Cost" ? "Free purchase" : caption ? `${caption} · Free` : "Free";
  line.replaceChildren(node("span", text, "cost-caption"), ...labels);
}

function node(tag, content, cls) {
  const el = document.createElement(tag);
  if (content !== undefined) el.textContent = content;
  if (cls) el.className = cls;
  return el;
}

function clockTime(value) {
  const total = Math.max(0, Math.round(value));
  const h = Math.floor(total / 3600), m = Math.floor(total / 60) % 60, s = total % 60;
  return `${h}h ${String(m).padStart(2, "0")}m ${String(s).padStart(2, "0")}s`;
}

function searchTime(value) {
  return value < 60 ? `${value.toFixed(1)}s` : `${Math.floor(value / 60)}m ${Math.floor(value % 60)}s`;
}

// Animate display values only; plans, charts and saved results keep exact values.
const metricMotion = new Map();
const reducedMetricMotion = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)");
let metricFrame = null;
function animateMetric(key, target, render) {
  if (!Number.isFinite(target)) return;
  const previous = metricMotion.get(key);
  if (previous?.target === target) {
    previous.render = render;
    render(previous.value);
    return;
  }
  const immediate = !previous || reducedMetricMotion?.matches || document.hidden;
  const value = immediate ? target : previous.value;
  metricMotion.set(key, { value, from: value, target, render, start: performance.now() });
  render(value);
  if (value !== target && metricFrame === null) metricFrame = requestAnimationFrame(drawMetrics);
}
function drawMetrics(now) {
  metricFrame = null;
  let moving = false;
  for (const metric of metricMotion.values()) {
    if (metric.value === metric.target) continue;
    const t = reducedMetricMotion?.matches || document.hidden ? 1 : Math.min(1, (now - metric.start) / 450);
    metric.value = metric.from + (metric.target - metric.from) * (1 - (1 - t) ** 3);
    if (t === 1) metric.value = metric.target;
    metric.render(metric.value);
    moving ||= t < 1 && metric.from !== metric.target;
  }
  if (moving) metricFrame = requestAnimationFrame(drawMetrics);
}
function resetMetricMotion() {
  if (metricFrame !== null) cancelAnimationFrame(metricFrame);
  metricFrame = null;
  metricMotion.clear();
}

function waitTime(value) {
  const seconds = Math.ceil(value);
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return clockTime(seconds);
}

function freshState() {
  return { time: 0, levels: families().map(() => 0), stocks: resources().map(() => 0),
    ...defaultBoosts, ...(toggleEvent() ? { modes: currentEvent().rules.champions.map(() => false) } : {}) };
}

function cleanPlayerName(name) {
  return typeof name === "string" ? name.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 60) : "";
}

function playerName() {
  return cleanPlayerName($("player-name").value);
}

function setupPlayerName() {
  const input = $("player-name");
  try { input.value = cleanPlayerName(localStorage.getItem(playerNameStorage)); }
  catch { /* The input still works for this session. */ }
  input.addEventListener("change", () => {
    input.value = playerName();
    for (const record of localRecords.values()) {
      if (!record.earnedHere) continue;
      record.playerName = input.value;
      persistRecord(record);
    }
    showRecordCard();
    try { localStorage.setItem(playerNameStorage, input.value); }
    catch { /* The input still works for this session. */ }
  });
}

function modeResource(champion, alternate) {
  const table = currentEvent().rules.champions[champion];
  const outputs = alternate ? table.revenue_toggle : table.revenue;
  const index = outputs[0].findIndex((amount) => amount > 0);
  return index === 4 ? resources().length - 1 : index;
}

function modeName(champion, alternate) {
  return resources()[modeResource(champion, alternate)];
}

function showToggleTitle(element, champion, alternate) {
  const { name } = currentEvent().rules.champions[champion];
  element.replaceChildren(`${name} `, resourceLabel(modeResource(champion, !alternate)),
    " → ", resourceLabel(modeResource(champion, alternate)));
}

function notice(message = "") { if ($("state-notice").textContent !== message) $("state-notice").textContent = message; }
function waitNotice(message = "") { $("wait-notice").textContent = message; }
function error(message = "") { $("worker-error").hidden = !message; $("worker-error").textContent = message; }

function updateControls() {
  const result = finishCheck?.result;
  const refining = refinement && !refinement.done;
  const verified = !refining && result?.status === "certified" && result.best?.finish === best?.finish;
  const finished = !refining && (verified || (result?.status === "exhausted" && !best));
  const labels = { loading: "Loading solver", idle: "Ready", starting: "Starting", searching: "Searching live",
    pausing: "Pausing", paused: "Paused", complete: "Search complete", refining: "Refining", error: "Solver error" };
  $("status").dataset.status = status;
  $("status-text").textContent = verified ? "Fastest finish verified" : finished ? "No finish possible" : labels[status] || status;
  const busy = !finished && ["searching", "starting", "pausing", "refining"].includes(status);
  $("pause").hidden = !busy;
  $("resume").hidden = finished || status !== "paused" || dirty;
  $("pause").disabled = !["searching", "starting", "refining"].includes(status);
  $("resume").disabled = !ready || !activeState || status !== "paused" || dirty;
  $("apply").disabled = !ready || ((busy || status === "paused" || finished) && !dirty);
  $("apply").textContent = activeState && dirty ? "Replan from amended state" : verified ? "Fastest finish verified" : activeState && busy ? "Search running" : "Start search";
  $("quick-start").hidden = $("apply").disabled;
  $("quick-start").textContent = activeState && dirty ? "Replan" : "Start search";
  $("restart-search").hidden = !activeState;
  $("restart-search").disabled = !ready || status === "starting";
  $("discard").hidden = !activeState || !dirty;
  $("wait").disabled = !ready || pendingWait !== null;
  updateFinishControls();
}

function updateFinishControls() {
  const proof = finishCheck?.result;
  const checking = finishCheck?.intent === "run";
  const check = $("check-proof");
  const pauseCheck = $("pause-proof"), focused = document.activeElement;
  const finished = ["certified", "exhausted"].includes(proof?.status);
  check.hidden = toggleEvent() || !["searching", "paused"].includes(status) || checking || finished || dirty;
  check.textContent = proof && proof.status !== "error" ? "Continue finish check" : "Check fastest finish";
  pauseCheck.hidden = !checking;
  if (focused === check && check.hidden && !pauseCheck.hidden) pauseCheck.focus();
  if (focused === pauseCheck && pauseCheck.hidden && !$("pause").hidden) $("pause").focus();
  const proofNote = $("proof-note");
  const verified = proof?.status === "certified" && proof.best?.finish === best?.finish && Boolean(best);
  const message = verified ? "Fastest finish verified in this simulation from the searched state. This assumes you buy each planned upgrade as soon as you can afford it."
    : proof?.status === "exhausted" && !best ? "From the searched state, no plan reaches the goal when each planned upgrade is bought as soon as you can afford it."
    : checking ? "Searching for the fastest finish…"
    : proof?.status === "capped" ? "Finish check reached its time or work limit. Regular search can continue."
    : proof?.status === "error" ? proof.message || "The finish check stopped before it could verify a result."
    : finishCheck && !finished ? "Finish check paused." : "";
  if (proofNote.textContent !== message) proofNote.textContent = message;
  proofNote.hidden = !message;
  proofNote.toggleAttribute("data-optimal", verified);
}

function proofMessage(type, fields = {}) {
  if (finishCheck?.ready) finishCheck.worker.postMessage({ type, id: runId, ...fields });
}

function seedFinishCheck() {
  if (!finishCheck?.ready || finishCheck.intent !== "run" || !regularBest || regularBest.finish >= finishCheck.seededFinish) return;
  finishCheck.seededFinish = regularBest.finish;
  proofMessage("seed-proof", { moves: regularBest.moves });
}

function controlFinishCheck(type) {
  if (!finishCheck.ready) return;
  proofMessage(type, { revision: ++finishCheck.revision, checking: true, budgetSeconds: finishCheckSeconds });
}

function failFinishCheck(job, message) {
  if (finishCheck !== job) return;
  job.worker?.terminate();
  job.intent = "off";
  job.ready = false;
  job.result = { status: "error", message };
  updateFinishControls();
}

function beginFinishCheck() {
  if (toggleEvent() || dirty || !["searching", "paused"].includes(status)) return;
  if (finishCheck && finishCheck.result?.status !== "error") {
    finishCheck.intent = "run";
    seedFinishCheck();
    controlFinishCheck("search-mode");
  } else {
    const job = { intent: "run", ready: false, revision: 0, seededFinish: Infinity, result: null };
    finishCheck = job;
    const fail = () => failFinishCheck(job);
    try {
      job.worker = openSolverWorker((message) => handleFinishMessage(job, message), fail);
    } catch {
      fail();
    }
  }
  updateFinishControls();
}

function handleFinishMessage(job, message) {
  if (finishCheck !== job) return;
  if (message.type === "error") {
    failFinishCheck(job);
    return;
  }
  if (message.type === "ready") {
    job.ready = true;
    proofMessage("start", { role: "proof", rules: currentEvent().rules, state: activeState, settings: data.settings, run: false });
    seedFinishCheck();
    if (job.intent === "run") controlFinishCheck("search-mode");
    return;
  }
  if (message.id !== runId || message.type !== "proof-snapshot") return;
  if (message.revision !== undefined && message.revision < job.revision) return;
  if (message.best && (!best || message.best.finish < best.finish)) {
    updatePlans(message);
    drawSoon();
    askTree();
  }
  job.result = message;
  if (["capped", "certified", "exhausted", "error"].includes(message.status)) job.intent = "off";
  if (["certified", "exhausted", "error"].includes(message.status)) {
    job.worker.terminate();
    job.ready = false;
  }
  checkForConflictingFinish();
  if (["certified", "exhausted"].includes(job.result.status)) {
    if (!refinement) worker.postMessage({ type: "pause", id: runId });
    if (job.result.status === "certified") {
      followBest = true;
      refreshPlanPicker();
    }
  }
  updateControls();
}

function checkForConflictingFinish() {
  const proof = finishCheck?.result;
  if (best && (proof?.status === "exhausted" || (proof?.status === "certified" && best.finish < proof.best.finish))) {
    failFinishCheck(finishCheck, "Regular search found a faster plan. Run the finish check again to verify it.");
    if (!refinement) worker.postMessage({ type: "resume", id: runId });
  }
}

function resetDisplay() {
  resetPresentationStatistics();
  resetPresentationSampling();
  resetTree();
  savedPlanCredit = null;
  $("plan-credit").hidden = true;
  waitWorker?.terminate();
  waitWorker = undefined;
  waitTimings.clear();
  refinement = null;
  treeCompletionShown = false;
  $("tree-complete-dialog").hidden = true;
  pendingTiming = shownTiming = null;
  best = null; points = []; resetRolloutChart(); plans = new Map(); timelines = new Map(); selected = null;
  finishCheck?.worker?.terminate();
  finishCheck = null;
  regularBest = null;
  $("search-options").open = false;
  clearTimeout(timelineTimer); timelineTimer = undefined;
  pendingTimelines.clear(); displayedPlan = null; lastTimelineRequest = -Infinity; planOptions = ""; inspectSignature = "";
  stepIndex = 0; elapsed = 0; lastTimeline = null; followBest = true;
  resetMetricMotion();
  $("finish").textContent = "—";
  showPlanFinish();
  $("open-follow-plan").hidden = true;
  $("finish-note").textContent = "Waiting for a plan";
  $("finish-note").removeAttribute("data-deadline");
  $("elapsed").textContent = "0.0s";
  $("since-improvement").textContent = "—";
  $("evaluations").textContent = "0";
  $("expanded-nodes").textContent = "Total nodes · 0";
  $("searched-from").textContent = !activeState || sameState(activeState, freshState()) ? "From fresh start"
    : `From ${clockTime(activeState.time)} elapsed`;
  $("timeline").replaceChildren(); $("inspect").replaceChildren();
  $("timeline-empty").hidden = false;
  $("timeline-empty-title").textContent = "No plan selected";
  $("timeline-empty-detail").textContent = "Start a search to see a legal purchase order.";
  $("timeline-layout").hidden = true;
  $("plan-picker").hidden = true;
  $("plan").replaceChildren();
  $("follow").hidden = true;
  $("chart-empty").hidden = false;
  $("chart-hint").textContent = "Earlier finish is better";
  $("chart-empty").textContent = lockedPrefix.length
    ? "This search keeps its starting branch’s purchase times fixed."
    : "Search results will appear here.";
  if (upgradeOptions.length) showUpgradeOptions();
  drawSoon();
}

let lockedPrefix = [];

function start(state, run = true, savedMoves = null, prepareState, prefix = []) {
  if (!ready) { notice("Wait for the solver to finish loading."); return; }
  const problem = validate(state);
  if (problem) { notice(problem); return; }
  let tree;
  try { tree = readTreeSettings(); }
  catch (cause) { error(cause.message); return; }
  saveTreePreferences(tree);
  prepareState?.();
  const history = histories.get(eventId);
  if (run && history && !sameState(state, history.steps[history.position].state)) {
    histories.delete(eventId);
    renderHistory();
  }
  runId++;
  pendingWait = null; waitNotice();
  activeState = state;
  lockedPrefix = prefix;
  dirty = false;
  error(); notice(); resetDisplay();
  status = "starting";
  $("tree-open").hidden = false;
  updateControls();
  worker.postMessage({ type: "start", id: runId, rules: currentEvent().rules, settings: data.settings,
    state, run, savedMoves, tree, ...(prefix.length ? { lockedPrefix: prefix } : {}) });
}

$("restart-search").addEventListener("click", () => {
  if (lockedPrefix.length) start(activeState, true, null, undefined, lockedPrefix);
  else startAtPrefix([], null);
});
$("tree-open").addEventListener("click", () => {
  const open = $("tree-panel").hidden;
  $("tree-panel").hidden = !open;
  $("tree-open").setAttribute("aria-expanded", String(open));
  $("tree-open").textContent = open ? "Hide search tree" : "Explore search tree";
  if (!open) clearTreeMetricMotion();
  if (open) askTree(treeNode, true);
  else pendingTreeStart = null;
});
$("tree-start").addEventListener("click", () => {
  if (!treePrefix || pendingTreeStart) return;
  if (!treePrefix.length) { startAtPrefix([], null); return; }
  if (toggleEvent()) {
    start(activeState, true, treePreview?.moves ?? null, undefined, treePrefix);
    return;
  }
  const key = `tree-start:${treeRequest}`;
  pendingTreeStart = { key, remaining: treePreview?.moves.slice(treePrefix.length) ?? null };
  $("tree-start").disabled = true;
  worker.postMessage({ type: "inspect", id: runId, key, moves: treePrefix });
});

function changeEvent(id, draft) {
  if (!events.has(id)) throw new Error("Unknown event in save.");
  if (worker) worker.postMessage({ type: "reset" });
  runId++;
  pendingWait = null; waitNotice();
  activeState = null; dirty = false; eventId = id;
  showTreePreferences();
  lockedPrefix = [];
  if (draft) drafts.set(eventId, draft);
  $("event").value = eventId;
  status = ready ? "idle" : "loading";
  error(); notice(); resetDisplay(); renderInputs(); renderHistory(); updateHistorySelection(readState()); updateControls();
  showRecordCard();
  requestUpgradeOptions();
}

function handleMessage(message) {
  if (message.type === "ready") {
    ready = true; status = "idle"; updateControls(); showRecordCard(); restoreRecords();
    void onlinePlanner?.loadRecords();
    requestUpgradeOptions(); return;
  }
  if (message.type === "record-replay") { receiveRecord(message); return; }
  if (message.type === "upgrade-options") {
    if (message.revision !== quoteRevision) return;
    upgradeOptions = message.options || [];
    showUpgradeOptions("Unavailable");
    if (message.error) notice(message.error);
    return;
  }
  if (message.type === "wait-result") {
    if (message.request !== pendingWait?.request) return;
    const state = pendingWait.state;
    pendingWait = null;
    updateControls();
    if (!sameState(readState(), state)) return;
    if (message.error) { waitNotice(message.error); return; }
    playSteps(state, [{ state: message.state, slot: null }]);
    waitNotice(`Advanced to ${clockTime(message.state.time)} elapsed.`);
    return;
  }
  if (message.id !== undefined && message.id !== runId) return;
  if (message.type === "tree-node") { showTree(message); return; }
  if (message.type === "presentation-candidates") { receivePresentationCandidates(message); return; }
  if (message.type === "tree-settings") {
    if (message.request !== treeSettingsRequest) return;
    $("tree-settings-status").textContent = message.error || "";
    if (!message.error) askTree(treeNode, false, true);
    return;
  }
  if (message.key?.startsWith("tree-start:") &&
      (message.type === "timeline" || message.type === "error")) {
    if (message.key !== pendingTreeStart?.key) return;
    const { remaining } = pendingTreeStart;
    pendingTreeStart = null;
    $("tree-start").disabled = false;
    if (message.type === "timeline") startAtPrefix(message.steps, remaining);
    else error(message.message);
    return;
  }
  if (message.type === "error") {
    if (message.inspect) pendingTimelines.delete(message.key);
    error(message.message);
    if (!message.inspect) {
      status = "error";
      onlinePlanner?.recordWork(runId, eventId, elapsed, status);
      updateControls();
    }
    return;
  }
  if (message.type === "snapshot") {
    const wasPaused = status === "paused";
    if (status !== "pausing" || message.status !== "searching") status = message.status;
    elapsed = message.elapsed;
    recordRollouts(message.rollouts, elapsed);
    onlinePlanner?.recordWork(runId, eventId, elapsed, status);
    if (!wasPaused && status === "paused") onlinePlanner?.flushRecords();
    regularBest = message.best || regularBest;
    animateMetric("elapsed", elapsed, (value) => { $("elapsed").textContent = searchTime(value); });
    animateMetric("evaluations", message.evaluations, (value) => { $("evaluations").textContent = integer.format(value); });
    animateMetric("total-nodes", message.totalNodes ?? 0, (value) => {
      $("expanded-nodes").textContent = `Total nodes · ${integer.format(value)}${message.browserTreeLimit ? ` · Browser tree capped at ${integer.format(message.browserTreeLimit)} total ${message.browserTreeLimit === 1 ? "node" : "nodes"}` : ""}`;
    });
    updatePlans(message);
    if (message.status === "complete") {
      showTreeCompletion();
      if (message.treeSolved) startRefinement(message);
    }
    if (refinement && !refinement.done) status = refinement.paused ? "paused" : "refining";
    checkForConflictingFinish();
    seedFinishCheck();
    updateControls(); drawSoon();
    askTree();
  }
  if (message.type === "timeline") {
    pendingTimelines.delete(message.key);
    timelines.set(message.key, message.steps);
    while (timelines.size > 16) timelines.delete(timelines.keys().next().value);
    if (message.key === selected) showSelectedTimeline();
  }
}

function setSearchPaused(paused) {
  if (refinement && !refinement.done) {
    refinement.paused = paused;
    status = paused ? "paused" : "refining";
    updateRefinementProgress();
    if (!paused) optimizeDisplayedPlan();
    return;
  }
  status = paused ? "pausing" : "starting";
  worker.postMessage({ type: paused ? "pause" : "resume", id: runId });
  if (finishCheck?.intent === (paused ? "run" : "hold")) {
    finishCheck.intent = paused ? "hold" : "run";
    controlFinishCheck(paused ? "pause" : "resume");
  }
  updateControls();
}

function openSolverWorker(onMessage, onError) {
  solverUrl ||= URL.createObjectURL(new Blob([data.worker], { type: "text/javascript" }));
  const instance = new Worker(solverUrl);
  instance.addEventListener("message", ({ data: message }) => onMessage(message));
  instance.addEventListener("error", onError);
  return instance;
}

function downloadSave() {
  if (!form.reportValidity()) return;
  const draft = readState();
  const state = activeState || draft;
  const problem = validate(state) || validate(draft);
  if (problem) { notice(problem); return; }
  const history = histories.get(eventId);
  const savedPlan = best ? plans.get(bestPlanKey()) ?? best : null;
  const credit = savedPlan && savedPlanCredit?.key === planKey(savedPlan) ? savedPlanCredit.name : playerName();
  downloadJson({ version: 1, event: eventId, state, draft, best: savedPlan?.moves ?? null, history,
    ...(credit ? { playerName: credit } : {}),
    ...(lockedPrefix.length ? { lockedPrefix } : {}) }, `${eventId}-planner.json`);
}

function downloadJson(content, name) {
  const file = new Blob([JSON.stringify(content)], { type: "application/json" });
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = url; link.download = name; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function validHistory(history) {
  if (!history || !Array.isArray(history.steps) || history.steps.length < 2 || !Number.isInteger(history.position) ||
      history.position < 0 || history.position >= history.steps.length) return false;
  return history.steps.every((step, i) => {
    if (!step || validate(step.state)) return false;
    const { state, slot, champion } = step;
    if (i === 0) return slot === null && champion === undefined;
    const previous = history.steps[i - 1].state;
    if (state.time < previous.time || state.adBoost !== previous.adBoost || state.gemLevel !== previous.gemLevel) return false;
    if (champion !== undefined) {
      if (slot !== null || !Number.isInteger(champion) || !state.levels[champion] ||
          !currentEvent().rules.champions[champion]?.has_swap || state.modes[champion] === previous.modes[champion]) return false;
    } else if (slot === null && state.time <= previous.time) return false;
    if (slot !== null && (!Number.isInteger(slot) || slot < 0 || slot >= state.levels.length)) return false;
    return state.levels.every((level, j) => level === previous.levels[j] + Number(j === slot)) &&
      (state.modes || []).every((mode, j) => j === champion || mode === previous.modes[j]);
  });
}

async function openSave(file) {
  try {
    if (!file || file.size > 1_000_000) throw new Error("Choose a planner save smaller than 1 MB.");
    const saved = JSON.parse(await file.text());
    if (saved.kind === recordKind && saved.version === 1) {
      if (!ready) throw new Error("Wait for the planner to finish loading before opening a record.");
      replayRecord(saved, "import");
      return;
    }
    if (saved.version !== 1 || !events.has(saved.event)) throw new Error("This is not a supported planner save.");
    if (!ready) throw new Error("Wait for the solver to finish loading before opening a save.");
    saved.state = { ...defaultBoosts, ...saved.state };
    if (saved.draft) saved.draft = { ...defaultBoosts, ...saved.draft };
    const previousEvent = eventId;
    eventId = saved.event;
    let problem;
    try {
      problem = validate(saved.state) || validate(saved.draft || saved.state);
      if (!problem && saved.history !== undefined && !validHistory(saved.history)) problem = "The saved played steps are invalid.";
    } finally {
      eventId = previousEvent;
    }
    if (problem) throw new Error(problem);
    const validMoves = (moves) => Array.isArray(moves) && moves.length <= 104 &&
      moves.every((x) => typeof x === "string");
    if (saved.best !== null && !validMoves(saved.best)) {
      throw new Error("The saved plan has an invalid purchase list.");
    }
    if (saved.lockedPrefix !== undefined && (!validMoves(saved.lockedPrefix) ||
        saved.lockedPrefix.length && !events.get(saved.event).rules.champions.some((champion) => champion.has_swap) ||
        saved.best && !saved.lockedPrefix.every((move, i) => move === saved.best[i]))) {
      throw new Error("The saved tree prefix is invalid.");
    }
    readTreeSettings();
    if (saved.history) histories.set(saved.event, saved.history);
    else histories.delete(saved.event);
    changeEvent(saved.event, saved.draft || saved.state);
    start(saved.state, false, saved.best, undefined, saved.lockedPrefix);
    const credit = cleanPlayerName(saved.playerName);
    if (credit && saved.best) savedPlanCredit = { key: planKey({ moves: saved.best }), name: credit };
    noteDraft();
  } catch (cause) { error(cause.message); }
}

$("search-played-step").addEventListener("click", searchFromPlayedStep);
setupTreePreferences();
setupPlayerName();
$("event").replaceChildren(...[...events].map(([id, event]) => new Option(event.title, id)));
$("event").addEventListener("change", (event) => changeEvent(event.target.value));
form.addEventListener("input", (event) => {
  if (event.target.id === "wait-duration" || event.target.id === "wait-unit") return;
  const mode = modeInputs.find(({ input }) => input === event.target);
  if (mode && !mode.input.disabled) {
    changeProductionMode(mode.champion);
    return;
  }
  if (["hours", "minutes", "seconds"].includes(event.target.name)) displayedTime = null;
  displayedStocks.delete(event.target);
  noteDraft();
});
form.addEventListener("submit", (event) => { event.preventDefault(); start(readState()); });
$("wait").addEventListener("click", waitDraft);
$("wait-duration").addEventListener("keydown", (event) => {
  if (event.key === "Enter") { event.preventDefault(); waitDraft(); }
});
$("fresh").addEventListener("click", () => {
  histories.delete(eventId);
  showState(freshState()); renderHistory(); noteDraft();
});
$("discard").addEventListener("click", () => {
  if (!activeState) return;
  const history = histories.get(eventId);
  const position = history?.steps.findLastIndex(({ state }) => sameState(state, activeState)) ?? -1;
  if (position >= 0) { restoreStep(position); return; }
  showState(activeState); noteDraft();
});
$("pause").addEventListener("click", () => setSearchPaused(true));
$("resume").addEventListener("click", () => setSearchPaused(false));
$("check-proof").addEventListener("click", () => beginFinishCheck());
$("pause-proof").addEventListener("click", () => {
  if (!finishCheck) return;
  finishCheck.intent = "off";
  controlFinishCheck("pause");
  updateFinishControls();
});
$("plan").addEventListener("change", (event) => { followBest = false; $("follow").hidden = false; stepIndex = 0; selectPlan(event.target.value); });
$("plan").addEventListener("blur", refreshPlanPicker);
$("follow").addEventListener("click", followBestPlan);
$("presentation-statistics").addEventListener("toggle", renderPresentationStatistics);
$("open-follow-plan").addEventListener("click", openFollowPlan);
$("close-tree-complete").addEventListener("click", () => { $("tree-complete-dialog").hidden = true; });
$("close-follow-plan").addEventListener("click", () => $("follow-plan-dialog").close());
$("copy-follow-plan").addEventListener("click", copyFollowPlan);
$("print-follow-plan").addEventListener("click", () => window.print());
$("follow-plan-dialog").addEventListener("close", () => {
  delete document.body.dataset.printPlan;
  $("printed-plan").replaceChildren();
});
$("export").addEventListener("click", downloadSave);
$("import").addEventListener("click", () => $("save-file").click());
$("record-view").addEventListener("click", openRecordView);
$("record-download").addEventListener("click", downloadRecord);
$("record-close").addEventListener("click", () => $("record-dialog").close());
$("save-file").addEventListener("change", (event) => { const file = event.target.files[0]; event.target.value = ""; if (file) void openSave(file); });
new ResizeObserver(drawSoon).observe($("chart"));
$("chart-simulations").addEventListener("change", drawSoon);

$("chart-window").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-window]");
  if (!button) return;
  chartWindowSeconds = Number(button.dataset.window);
  for (const option of $("chart-window").querySelectorAll("button"))
    option.setAttribute("aria-pressed", String(option === button));
  drawSoon();
});
changeEvent(eventId);
try {
  worker = openSolverWorker(handleMessage, (event) => handleMessage({ type: "error", message: event.message || "The browser could not run the solver worker." }));
} catch (cause) { handleMessage({ type: "error", message: cause.message }); }
