const colors = ["#82c5ff", "#8cf0ad", "#ff9dcc", "#ffe17d"];
const pendingTimelines = new Set();
const waitTimings = new Map();
let best = null, points = [], plans = new Map(), timelines = new Map(), selected = null;
let savedPlanCredit = null;
let stepIndex = 0, elapsed = 0, lastTimeline = null, chartFrame, followBest = true;
let timelineTimer, displayedPlan = null, lastTimelineRequest = -Infinity, planOptions = "", inspectSignature = "";
let waitWorker, waitWorkerUrl, pendingTiming = null, shownTiming = null;
let activePolish = null;
let timingWorker, pendingLP = null, timingRequest = 0;
const timingQueue = [];
let refinement = null, treeCompletionShown = false;
const presentationMethodLabels = {
  relocate: "Single move", swap: "Swap two", lp: "Optimize waits and toggles",
};
let presentationStatistics = emptyPresentationStatistics(), previousPresentationStatistics = null;
let previousTimingStatistics = null;

function emptyPresentationStatistics() {
  return { plansStarted: 0, plansCompleted: 0,
    methods: Object.fromEntries(Object.keys(presentationMethodLabels).map(kind => [kind,
      { attempts: 0, improvements: 0, savedSeconds: 0, largestGain: 0 }])) };
}

function resetPresentationStatisticsSource() { previousPresentationStatistics = null; }

function resetPresentationStatistics() {
  presentationStatistics = emptyPresentationStatistics();
  resetPresentationStatisticsSource();
  previousTimingStatistics = null;
  renderPresentationStatistics();
}

function receivePresentationStatistics(snapshot, timingOnly = false) {
  const prior = timingOnly ? previousTimingStatistics : previousPresentationStatistics;
  if (!snapshot || !Number.isSafeInteger(snapshot.revision) ||
      snapshot.revision <= (prior?.revision ?? 0)) return;
  if (!timingOnly) for (const field of ["plansStarted", "plansCompleted"])
    presentationStatistics[field] += Math.max(0, (snapshot[field] ?? 0) - (prior?.[field] ?? 0));
  for (const kind of timingOnly ? ["lp"] : Object.keys(presentationMethodLabels).filter(kind => kind !== "lp")) {
    const current = snapshot.methods?.[kind], previous = prior?.methods?.[kind];
    if (!current) continue;
    const total = presentationStatistics.methods[kind];
    for (const field of ["attempts", "improvements", "savedSeconds"])
      if (Number.isFinite(current[field]) && current[field] >= 0)
        total[field] += Math.max(0, current[field] - (previous?.[field] ?? 0));
    if (Number.isFinite(current.largestGain)) total.largestGain = Math.max(total.largestGain, current.largestGain);
  }
  if (timingOnly) previousTimingStatistics = snapshot;
  else previousPresentationStatistics = snapshot;
  renderPresentationStatistics();
}

function presentationGain(seconds) {
  if (!(seconds > 0)) return "—";
  if (seconds < .01) return "<0.01s";
  const value = seconds < 60 ? seconds : seconds < 3600 ? seconds / 60 : seconds / 3600;
  return `${value.toLocaleString("en-US", { maximumFractionDigits: 2 })}${seconds < 60 ? "s" : seconds < 3600 ? "m" : "h"}`;
}

function renderPresentationStatistics() {
  const methods = Object.values(presentationStatistics.methods);
  const successes = methods.reduce((sum, method) => sum + method.improvements, 0);
  $("presentation-stats-count").textContent = `${integer.format(successes)} ${successes === 1 ? "improvement" : "improvements"}`;
  if (!$("presentation-statistics").open) return;
  $("presentation-stats-plans").textContent = `${integer.format(presentationStatistics.plansCompleted)} polishing ${presentationStatistics.plansCompleted === 1 ? "job" : "jobs"} finished`;
  $("presentation-stats-rows").replaceChildren(...Object.entries(presentationMethodLabels).map(([kind, label]) => {
    const method = presentationStatistics.methods[kind], row = node("tr");
    const heading = node("th", label); heading.scope = "row";
    const rate = !method.attempts ? "—" : method.improvements && method.improvements / method.attempts < .0001
      ? "<0.01%" : `${(100 * method.improvements / method.attempts).toLocaleString("en-US", { maximumFractionDigits: 2 })}%`;
    row.append(heading, ...[integer.format(method.attempts), integer.format(method.improvements), rate,
      presentationGain(method.largestGain)].map(value => node("td", value)));
    return row;
  }));
}
const presentationQueue = new Map(), presentationSeen = new Set();
let presentationSampleRequest = 0, pendingPresentationSample = null, presentationSampleTimer;
let lastPresentationSample = -Infinity, presentationBatches = 0, presentationExhaustedAt = -1;
let presentationSweepHadCandidates = false;

function resetPresentationSampling() {
  timingWorker?.terminate(); timingWorker = undefined;
  timingQueue.length = 0; pendingLP = null; previousTimingStatistics = null;
  clearTimeout(presentationSampleTimer); presentationSampleTimer = undefined;
  presentationQueue.clear(); presentationSeen.clear(); pendingPresentationSample = null;
  lastPresentationSample = -Infinity; presentationBatches = 0; presentationExhaustedAt = -1;
  presentationSweepHadCandidates = false;
  activePolish = null;
}

function rememberPresentation(key) {
  presentationSeen.add(key);
  if (presentationSeen.size > 1024) presentationSeen.delete(presentationSeen.values().next().value);
}

function queuePresentationCandidates(candidates) {
  for (const plan of candidates) {
    if (!plan?.moves.length || !Number.isFinite(plan.finish) ||
        (plan.treeDepth ?? 0) > lockedPrefix.length) continue;
    const key = planKey(plan);
    if (presentationSeen.has(key) || waitTimings.has(key) && waitTimings.get(key)?.polishingComplete !== false) continue;
    presentationQueue.set(key, plan);
  }
  const retained = [...presentationQueue].sort((a, b) => a[1].finish - b[1].finish).slice(0, 16);
  presentationQueue.clear();
  for (const [key, plan] of retained) presentationQueue.set(key, plan);
}

function samplePresentationCandidates() {
  if (refinement || pendingPresentationSample !== null || !activeState || !best ||
      !["searching", "complete"].includes(status) || presentationExhaustedAt === presentationBatches) return;
  const delay = lastPresentationSample + 1000 - performance.now();
  if (delay > 0) {
    if (presentationSampleTimer === undefined) {
      const id = runId;
      presentationSampleTimer = setTimeout(() => {
        presentationSampleTimer = undefined;
        if (id === runId) optimizeDisplayedPlan();
      }, delay);
    }
    return;
  }
  lastPresentationSample = performance.now();
  pendingPresentationSample = ++presentationSampleRequest;
  worker.postMessage({ type: "presentation-candidates", id: runId, request: pendingPresentationSample,
    exclude: [...new Set([...presentationSeen, ...presentationQueue.keys(), ...waitTimings.keys()])].slice(-1100) });
}

function receivePresentationCandidates(message) {
  if (message.id !== runId || message.request !== pendingPresentationSample) return;
  pendingPresentationSample = null;
  presentationSweepHadCandidates ||= Boolean(message.candidates?.length);
  if (message.error || message.exhausted && !presentationSweepHadCandidates)
    presentationExhaustedAt = message.batches ?? presentationBatches;
  if (message.exhausted) presentationSweepHadCandidates = false;
  queuePresentationCandidates(message.candidates || []);
  optimizeDisplayedPlan();
}

function planKey(plan) { return plan.moves.join("|"); }

function bestPlanKey() { return points.at(-1)?.key ?? planKey(best); }

function followBestPlan() {
  if (!best) return;
  followBest = true;
  $("follow").hidden = true;
  const key = bestPlanKey();
  $("plan").value = key;
  selectPlan(key);
}

function trimPlans() {
  const ranked = [...plans].sort(([a, first], [b, second]) =>
    (waitTimings.get(a)?.finish ?? first.finish) - (waitTimings.get(b)?.finish ?? second.finish));
  const retained = new Map(ranked.slice(0, 10));
  for (const key of [selected, displayedPlan, pendingTiming, activePolish?.key, points.at(-1)?.key])
    if (plans.has(key)) retained.set(key, plans.get(key));
  if (document.activeElement === $("plan"))
    for (const option of $("plan").options)
      if (plans.has(option.value)) retained.set(option.value, plans.get(option.value));
  plans = retained;
  for (const key of waitTimings.keys()) if (!plans.has(key)) waitTimings.delete(key);
}

function updatePlans(snapshot) {
  presentationBatches = snapshot.batches ?? presentationBatches;
  if (snapshot.best && (!best || snapshot.best.finish < best.finish)) {
    best = snapshot.best;
    checkLocalRecord(activeState, best);
  }
  if (!best) return;
  const key = planKey(best);
  for (const plan of [snapshot.best, ...(snapshot.candidates || []), best]) if (plan) plans.set(planKey(plan), plan);
  plotOptimizedFinish(best.finish, key);
  queuePresentationCandidates(snapshot.candidates || []);
  trimPlans();
  refreshPlanPicker();
  $("follow").hidden = followBest;
  showOverallFinish();
  optimizeDisplayedPlan();
}

function refreshPlanPicker() {
  const picker = $("plan");
  if (!best || document.activeElement === picker) return;
  const key = bestPlanKey();
  if (selected === null || (followBest && selected !== key)) selectPlan(key, true);
  const ordered = [...plans].sort(([a, first], [b, second]) => a === b ? 0 : a === key ? -1 : b === key ? 1
    : (waitTimings.get(a)?.finish ?? first.finish) - (waitTimings.get(b)?.finish ?? second.finish));
  const top = ordered.slice(0, 10);
  if (!top.some(([id]) => id === selected) && top.length) selectPlan(top[0][0], true);
  const labels = top.map(([id, item], i) => [id,
    `${id === key ? "Best" : `Alternative ${i}`} · ${clockTime(waitTimings.get(id)?.finish ?? item.finish)}`]);
  const signature = JSON.stringify(labels);
  if (signature !== planOptions) {
    picker.replaceChildren(...labels.map(([id, label]) => new Option(label, id)));
    planOptions = signature;
  }
  $("plan-picker").hidden = plans.size < 2;
  if (picker.value !== selected) picker.value = selected;
}

function requestTimeline() {
  timelineTimer = undefined;
  if (!plans.has(selected) || pendingTimelines.has(selected) || timelines.has(selected)) return;
  pendingTimelines.add(selected);
  lastTimelineRequest = performance.now();
  worker.postMessage({ type: "inspect", id: runId, key: selected, moves: plans.get(selected).moves });
}

function selectPlan(key, live = false) {
  if (!plans.has(key)) return;
  selected = key;
  const credit = savedPlanCredit?.key === planKey(plans.get(key)) ? savedPlanCredit.name : "";
  $("plan-credit").hidden = !credit;
  $("plan-credit").textContent = credit ? `Plan by ${credit}` : "";
  const depth = plans.get(key).treeDepth;
  $("plan-subtitle").textContent = depth === undefined
    ? (toggleEvent() ? "Inspect purchases, production switches and waits." : "Inspect purchase times, costs and production.")
    : depth ? `Branch plan · First ${depth} purchases are fixed.` : "Best plan found in the search tree.";
  clearTimeout(timelineTimer); timelineTimer = undefined;
  if (timelines.has(key) || waitTimings.get(key)?.steps) {
    showSelectedTimeline();
    return;
  }
  if (!lastTimeline) {
    $("timeline-empty-title").textContent = "Loading purchases";
    $("timeline-empty-detail").textContent = "Replaying this plan from the player state.";
  }
  const delay = live && lastTimeline ? Math.max(0, lastTimelineRequest + 250 - performance.now()) : 0;
  if (delay) timelineTimer = setTimeout(requestTimeline, delay);
  else requestTimeline();
}

function showSelectedTimeline() {
  const timing = waitTimings.get(selected);
  renderTimeline(timing?.steps ?? timelines.get(selected), timing?.steps ? selected : null);
  optimizeDisplayedPlan();
}

function updateRefinementProgress() {
  if (!refinement) return;
  const completed = refinement.checked.size;
  refinement.done = completed === refinement.keys.length && activePolish === null && pendingLP === null && !timingQueue.length;
  if (refinement.done && ["refining", "paused"].includes(status)) status = "complete";
  updateControls();
}

function showTreeCompletion() {
  if (treeCompletionShown) return;
  treeCompletionShown = true;
  $("tree-complete-dialog").hidden = false;
}

function startRefinement(snapshot) {
  if (refinement || !snapshot.treeSolved) return;
  const candidates = new Map();
  for (const plan of [snapshot.best, ...(snapshot.refinementPlans || [])])
    if (plan?.moves.length) candidates.set(planKey(plan), plan);
  const selectedPlans = [...candidates].sort((a, b) => a[1].finish - b[1].finish).slice(0, 10000);
  for (const [key, plan] of selectedPlans.slice(0, 10)) plans.set(key, plan);
  refinement = { keys: selectedPlans.map(([key]) => key), plans: new Map(selectedPlans),
    checked: new Set(selectedPlans.filter(([key]) => waitTimings.has(key) &&
      waitTimings.get(key)?.polishingComplete !== false).map(([key]) => key)),
    paused: false, done: false };
  trimPlans();
  status = "refining";
  updateRefinementProgress();
  showTreeCompletion();
  refreshPlanPicker();
  optimizeDisplayedPlan();
}

function dispatchTimingJob() {
  if (!ready || !activeState || pendingLP || !timingQueue.length ||
      !["searching", "refining", "complete"].includes(status) || refinement?.paused) return;
  const job = pendingLP = timingQueue.shift();
  const message = { ...job, type: "optimize-timings" };
  delete message.plan; delete message.key;
  try {
    if (timingWorker) { timingWorker.postMessage(message); return; }
    waitWorkerUrl ||= URL.createObjectURL(new Blob([data.worker, "\n", data.waitWorker], { type: "text/javascript" }));
    const instance = timingWorker = new Worker(waitWorkerUrl);
    previousTimingStatistics = null;
    const fail = () => {
      if (timingWorker !== instance) return;
      const failed = pendingLP;
      instance.terminate(); timingWorker = undefined;
      if (failed) receiveLPTiming({ type: "lp-timing", id: failed.id, request: failed.request, timing: null });
    };
    instance.addEventListener("message", ({ data: reply }) => {
      if (timingWorker !== instance) return;
      if (reply.type === "ready") instance.postMessage(message);
      else if (reply.type === "error") fail();
      else receiveLPTiming(reply);
    });
    instance.addEventListener("error", fail);
  } catch {
    timingWorker?.terminate(); timingWorker = undefined;
    receiveLPTiming({ type: "lp-timing", id: job.id, request: job.request, timing: null });
  }
}

function receiveLPTiming({ type, id, request, timing, presentationStats }) {
  if (type !== "lp-timing" || id !== runId || !pendingLP || request !== pendingLP.request) return;
  const job = pendingLP;
  pendingLP = null;
  receivePresentationStatistics(presentationStats, true);
  if (timing?.steps && Number.isFinite(timing.finish) && timing.moves) {
    const key = planKey(timing), previous = waitTimings.get(key);
    if (!previous || timing.finish < previous.finish - 1e-4) {
      const plan = plans.get(key) ?? { ...job.plan, moves: timing.moves, finish: timing.asapFinish };
      plans.set(key, plan);
      waitTimings.set(key, { ...timing, polishingComplete: previous?.polishingComplete ?? true });
      plotOptimizedFinish(timing.finish, key);
      checkLocalRecord(activeState, { ...plan, finish: timing.finish }, timing);
      if (activePolish?.key === key)
        activePolish.bestFinish = Math.min(activePolish.bestFinish ?? activePolish.plan.finish, timing.finish);
      trimPlans(); refreshPlanPicker();
      if (key === selected && key === displayedPlan) showSelectedTimeline();
    }
  }
  updateRefinementProgress();
  optimizeDisplayedPlan();
}

function optimizeDisplayedPlan() {
  dispatchTimingJob();
  if (!ready || !activeState || pendingTiming !== null) return;
  if (!["searching", "refining", "complete"].includes(status)) return;
  if (refinement?.paused || refinement?.done) return;
  let startupBest;
  // Briefly follow improving startup plans, then let each sweep finish.
  if (!refinement && status === "searching" && elapsed < 5 && activePolish &&
      elapsed - activePolish.startedAt >= .5 && best?.moves.length && planKey(best) !== activePolish.key &&
      (best.treeDepth ?? 0) <= lockedPrefix.length && !presentationSeen.has(planKey(best)) &&
      !(waitTimings.has(planKey(best)) && waitTimings.get(planKey(best))?.polishingComplete !== false) &&
      best.finish < (activePolish.bestFinish ?? activePolish.plan.finish) - 1e-4) {
    waitWorker?.postMessage({ type: "discard-polish", id: runId, key: activePolish.key });
    activePolish = null;
    startupBest = planKey(best);
  }
  // Finish the current neighborhood sweep before choosing another candidate.
  const key = activePolish?.key ?? startupBest ?? (refinement ? refinement.keys : [selected === displayedPlan ? displayedPlan : null,
    best ? planKey(best) : null, ...(["searching", "complete"].includes(status) ? presentationQueue.keys() : [])])
    .find((candidate) => {
      const plan = refinement ? refinement.plans.get(candidate) : plans.get(candidate) ?? presentationQueue.get(candidate);
      return plan?.moves.length && (refinement || (plan.treeDepth ?? 0) <= lockedPrefix.length) &&
        (refinement || !presentationSeen.has(candidate)) &&
        !(refinement ? refinement.checked.has(candidate) :
          waitTimings.has(candidate) && waitTimings.get(candidate)?.polishingComplete !== false);
    });
  if (key === undefined) { samplePresentationCandidates(); return; }
  const plan = activePolish?.plan ?? (refinement ? refinement.plans.get(key) : plans.get(key) ?? presentationQueue.get(key));
  plans.set(key, plan);
  activePolish ??= { key, plan, startedAt: elapsed,
    bestFinish: Math.min(plan.finish, waitTimings.get(key)?.finish ?? Infinity) };
  pendingTiming = key;
  const message = { type: "optimize-waits", id: runId, key, rules: currentEvent().rules,
    state: activeState, moves: plan.moves,
    lockedPrefix: plan.moves.slice(0, Math.max(lockedPrefix.length, plan.treeDepth ?? 0)) };
  try {
    if (waitWorker) {
      waitWorker.postMessage(message);
      return;
    }
    waitWorkerUrl ||= URL.createObjectURL(new Blob([data.worker, "\n", data.waitWorker], { type: "text/javascript" }));
    const instance = new Worker(waitWorkerUrl);
    waitWorker = instance;
    resetPresentationStatisticsSource();
    const fail = () => {
      if (waitWorker !== instance) return;
      instance.terminate();
      waitWorker = undefined;
      receiveWaitTiming({ type: "wait-timing", id: runId, key: pendingTiming, timing: null });
    };
    instance.addEventListener("message", ({ data: reply }) => {
      if (waitWorker !== instance) return;
      if (reply.type === "ready") instance.postMessage(message);
      else if (reply.type === "error") fail();
      else receiveWaitTiming(reply);
    });
    instance.addEventListener("error", fail);
  } catch {
    waitWorker?.terminate();
    waitWorker = undefined;
    receiveWaitTiming({ type: "wait-timing", id: runId, key, timing: null });
  }
}

function receiveWaitTiming({ type, id, key, timing, originalTiming, asapImprovement, polishingComplete = true, presentationStats, timingContenders }) {
  if (type !== "wait-timing" || id !== runId || key !== pendingTiming) return;
  if (asapImprovement) worker?.postMessage({ type: "polish-plan", id: runId, moves: asapImprovement.moves });
  receivePresentationStatistics(presentationStats);
  pendingTiming = null;
  const plan = activePolish?.key === key ? activePolish.plan : plans.get(key);
  if (polishingComplete && plan && timingContenders?.length) {
    timingQueue.push({ id, request: ++timingRequest, key, plan, rules: currentEvent().rules,
      state: activeState, candidates: timingContenders,
      lockedPrefix: plan.moves.slice(0, Math.max(lockedPrefix.length, plan.treeDepth ?? 0)) });
    if (timingQueue.length > 4) timingQueue.shift();
  }
  if (activePolish?.key === key && Number.isFinite(timing?.finish))
    activePolish.bestFinish = Math.min(activePolish.bestFinish ?? plan.finish, timing.finish);
  if (polishingComplete && activePolish?.key === key) activePolish = null;
  const resultKey = timing?.moves ? planKey(timing) : key;
  const resultPlan = plan && resultKey !== key ?
    { ...plan, finish: timing.asapFinish ?? timing.finish, moves: timing.moves } : plan;
  if (resultPlan && resultKey !== key) plans.set(resultKey, resultPlan);
  const improvement = resultPlan && timing?.steps && timing.finish < plan.finish - 1e-4 ? timing : null;
  const verified = plan && Number.isFinite(timing?.finish) ? timing : null;
  // A new polishing job can replay an order whose better timing is already retained.
  const retainTiming = (id, candidate, complete) => {
    const previous = waitTimings.get(id);
    const retained = previous && (!candidate || previous.finish < candidate.finish) ? previous : candidate;
    waitTimings.set(id, retained ? { ...retained, polishingComplete: complete } : null);
  };
  const original = resultKey === key ? verified ?? originalTiming : originalTiming;
  retainTiming(key, original, polishingComplete);
  if (polishingComplete) {
    presentationQueue.delete(key);
    if (!plan?.treeDepth || plan.treeDepth <= lockedPrefix.length) rememberPresentation(key);
  }
  if (verified) {
    if (resultKey !== key) {
      retainTiming(resultKey, verified, true);
      if (!plan?.treeDepth || plan.treeDepth <= lockedPrefix.length) rememberPresentation(resultKey);
    }
    plotOptimizedFinish(verified.finish, resultKey);
  }
  if (improvement) checkLocalRecord(activeState, { ...resultPlan, finish: improvement.finish }, improvement);
  if (refinement) {
    if (polishingComplete && refinement.plans.has(key)) refinement.checked.add(key);
    trimPlans();
    updateRefinementProgress();
  }
  if (!refinement && waitTimings.size > 16) {
    const evicted = [...waitTimings.keys()].find((id) => id !== points.at(-1)?.key && id !== displayedPlan);
    waitTimings.delete(evicted);
  }
  if (!refinement) trimPlans();
  refreshPlanPicker();
  if (improvement && resultKey === selected && resultKey === displayedPlan) showSelectedTimeline();
  optimizeDisplayedPlan();
}

function plotOptimizedFinish(finish, key) {
  if (points.length && finish >= points.at(-1).finish - 1e-5) return;
  points.push({ time: elapsed, finish, key });
  $("chart-empty").hidden = true;
  showOverallFinish();
  drawSoon();
}

function showOverallFinish() {
  const lastImprovement = points.at(-1);
  $("since-improvement").textContent = lastImprovement
    ? searchTime(Math.max(0, elapsed - lastImprovement.time)) : "—";
  const finish = points.at(-1)?.finish ?? best?.finish;
  if (!Number.isFinite(finish)) return;
  animateMetric("finish", finish, (value) => {
    $("finish").textContent = clockTime(value);
    const onTime = value <= deadline;
    $("finish-note").textContent = `${clockTime(Math.abs(deadline - value))} ${onTime ? "before" : "past"} deadline`;
    $("finish-note").dataset.deadline = onTime ? "on" : "late";
  });
}

function showStepTitle(element, step) {
  if (step.kind === "toggle") showToggleTitle(element, step.champion, step.alternate);
  else element.textContent = step.kind === "wait" ? "Wait" : `${step.name} · Lv ${step.level}`;
}

function showPlanFinish(finish) {
  $("plan-finish").textContent = `Finish ${Number.isFinite(finish) ? clockTime(finish) : "—"}`;
}

function renderTimeline(steps, timingKey = null) {
  if (lastTimeline === steps && displayedPlan === selected && shownTiming === timingKey) return;
  const token = lastTimeline?.[stepIndex]?.token;
  const newIndex = steps.findIndex((step) => step.token === token);
  if (newIndex !== -1) stepIndex = newIndex;
  lastTimeline = steps;
  displayedPlan = selected;
  shownTiming = timingKey;
  $("open-follow-plan").hidden = false;
  $("open-follow-plan").disabled = false;
  $("timeline-layout").hidden = false;
  $("timeline-empty").hidden = true;
  stepIndex = Math.max(0, Math.min(stepIndex, steps.length - 1));
  const list = $("timeline"), scroll = list.scrollTop;
  const rows = new Map([...list.children].map((row) => [row.dataset.token, row]));
  let purchases = 0;
  steps.forEach((step, i) => {
    let item = rows.get(step.token);
    if (!item) {
      item = node("li");
      item.dataset.token = step.token;
      const type = step.kind || category(step.token);
      const button = markItem(node("button", undefined, "purchase"), type, Number(step.token[1]));
      button.type = "button";
      const kind = node("span", categoryNames[type], "purchase-kind");
      const title = node("span", undefined, "purchase-title");
      const name = node("span", undefined, "purchase-name");
      showStepTitle(name, step);
      title.append(name, kind);
      if (!step.kind) {
        const cost = node("span", undefined, "purchase-cost");
        showCost(cost, step.cost);
        title.append(cost);
      }
      button.append(node("span", undefined, "seq"), title, node("time"));
      const wait = node("span", "", "purchase-wait");
      wait.id = `purchase-wait-${step.token}`;
      wait.hidden = true;
      item.append(button, wait);
      button.addEventListener("click", () => {
        const position = lastTimeline.findIndex((entry) => entry.token === item.dataset.token);
        if (position !== -1) chooseStep(position);
      });
    }
    rows.delete(step.token);
    const button = item.firstChild;
    if (step.kind) showStepTitle(button.children[1].firstChild, step);
    item.dataset.treePrefix = String(purchases < (plans.get(selected).treeDepth ?? 0));
    if (!step.kind) purchases++;
    const wait = item.lastChild;
    wait.hidden = !(step.extraWait > 1e-4);
    wait.textContent = wait.hidden ? "" : `Deliberate wait · ${waitTime(step.extraWait)}`;
    if (wait.hidden) button.removeAttribute("aria-describedby");
    else button.setAttribute("aria-describedby", wait.id);
    const sequence = String(i + 1).padStart(2, "0"), time = clockTime(step.state.time);
    if (button.firstChild.textContent !== sequence) button.firstChild.textContent = sequence;
    if (button.lastChild.textContent !== time) button.lastChild.textContent = time;
    button.setAttribute("aria-pressed", String(i === stepIndex));
    if (list.children[i] !== item) list.insertBefore(item, list.children[i] || null);
  });
  for (const row of rows.values()) row.remove();
  list.scrollTop = scroll;
  const asapFinish = plans.get(selected).finish;
  const optimizedFinish = timingKey ? waitTimings.get(timingKey).finish : undefined;
  const finish = optimizedFinish ?? asapFinish;
  showPlanFinish(finish);
  $("coast").textContent = steps.at(-1)?.state.time >= finish - 1e-5 ? `Goal at ${clockTime(finish)}`
    : `${steps.length ? "Then wait" : "No purchases needed"} · Goal at ${clockTime(finish)}`;
  renderInspect(steps[stepIndex]);
  if (upgradeOptions.length) showUpgradeOptions();
}

function planSheet(steps, state, finish, retimed, credit) {
  const sheet = node("article", undefined, "plan-sheet");
  const stockQuantity = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 });
  const gems = state.gemLevel ? `+${state.gemLevel}` : "off";
  sheet.append(node("h2", currentEvent().title),
    node("p", `Start at ${clockTime(state.time)} elapsed · Ads ${adVariant(state.adBoost)} · Gems ${gems}`),
    node("p", `Goal at ${clockTime(finish)} elapsed${finish > deadline ? " (past deadline)" : ""}`, "plan-sheet-goal"));
  if (credit) sheet.append(node("p", `Plan by ${credit}`));
  if (steps.length) {
    const instructions = toggleEvent() ? "Use the listed elapsed times for purchases and production switches."
      : retimed ? "Use the listed elapsed times for purchases, including any deliberate waits."
        : "Buy in order as soon as each upgrade is affordable. The times are elapsed event time.";
    sheet.append(node("p", instructions));
    const table = node("table"), head = node("thead"), headings = node("tr"), body = node("tbody");
    for (const label of ["Step", "At", "Action", "Cost", "Inventory after step"]) {
      const heading = node("th", label);
      heading.scope = "col";
      headings.append(heading);
    }
    head.append(headings);
    let sequence = 0;
    const sheetSteps = steps.flatMap(step => step.extraWait > 1e-4 ? [
      { kind: "deliberate-wait", state: { time: step.state.time - step.extraWait },
        duration: step.extraWait, until: step.state.time }, step,
    ] : [step]).sort((a, b) => a.state.time - b.state.time);
    sheetSteps.forEach((step) => {
      if (step.kind === "deliberate-wait") {
        const wait = node("tr", undefined, "sheet-wait"), action = node("td");
        action.append(node("strong", `Deliberate wait · ${waitTime(step.duration)}`));
        wait.append(node("td", ++sequence),
          node("td", clockTime(step.state.time)), action, node("td"), node("td"));
        body.append(wait);
        return;
      }
      const row = node("tr"), action = node("td"), title = node("strong");
      const actionLine = node("div", undefined, "sheet-action");
      action.append(actionLine);
      showStepTitle(title, step);
      actionLine.append(title);
      const costCell = node("td");
      if (!step.kind) {
        const cost = node("div", undefined, "sheet-cost");
        showCost(cost, step.cost, "");
        costCell.append(cost);
      }
      const snapshot = node("td", undefined, "sheet-snapshot");
      const inventory = node("dl", undefined, "sheet-inventory");
      resources().forEach((_, i) => {
        const item = node("div"), label = node("dt"), values = node("dd");
        const symbol = resourceLabel(i);
        symbol.replaceChildren(symbol.firstChild);
        symbol.title = resources()[i];
        symbol.setAttribute("role", "img");
        symbol.setAttribute("aria-label", resources()[i]);
        label.append(symbol);
        const stock = node("span", stockQuantity.format(step.state.stocks[i]));
        stock.title = wholeQuantity.format(step.state.stocks[i]);
        values.append(stock);
        item.append(label, values); inventory.append(item);
      });
      snapshot.append(inventory);
      row.append(node("td", ++sequence), node("td", clockTime(step.state.time)), action, costCell, snapshot);
      body.append(row);
    });
    table.append(head, body);
    sheet.append(table);
  }
  if (!steps.length || steps.at(-1).state.time < finish - 1e-5) {
    sheet.append(node("p", `${steps.length ? "After the last step, wait for the goal" : "No upgrades needed. Wait for the goal"} at ${clockTime(finish)} elapsed.`));
  }
  return sheet;
}

function openFollowPlan() {
  if (!activeState || !lastTimeline) return;
  const plan = plans.get(displayedPlan);
  if (!plan) return;
  const timing = shownTiming === displayedPlan ? waitTimings.get(displayedPlan) : null;
  const credit = savedPlanCredit?.key === planKey(plan) ? savedPlanCredit.name : "";
  const sheet = planSheet(lastTimeline, activeState, timing?.finish ?? plan.finish, Boolean(timing), credit);
  $("copy-plan-status").textContent = "";
  $("copy-plan-text").hidden = true;
  const content = $("follow-plan-content");
  content.replaceChildren(sheet);
  content.scrollTop = 0;
  $("printed-plan").replaceChildren(sheet.cloneNode(true));
  document.body.dataset.printPlan = "";
  $("follow-plan-dialog").showModal();
}

function chooseStep(index) {
  if (index < 0 || index >= lastTimeline.length) return;
  pinTimeline();
  const rows = $("timeline").children;
  rows[stepIndex]?.firstChild.setAttribute("aria-pressed", "false");
  stepIndex = index;
  rows[index]?.firstChild.setAttribute("aria-pressed", "true");
  rows[index]?.scrollIntoView({ block: "nearest" });
  renderInspect(lastTimeline[index]);
}

function pinTimeline() {
  followBest = false;
  if (selected !== displayedPlan) {
    clearTimeout(timelineTimer); timelineTimer = undefined;
    selected = displayedPlan;
    refreshPlanPicker();
    $("open-follow-plan").disabled = false;
  }
  $("follow").hidden = false;
}

function startFromTimeline(afterStep) {
  if (!ready || !activeState || !lastTimeline?.[stepIndex]) return;
  const prefixLength = stepIndex + Number(afterStep);
  const steps = lastTimeline.slice(0, prefixLength);
  const remaining = shownTiming === displayedPlan || toggleEvent() ? null
    : lastTimeline.slice(prefixLength).filter((step) => !step.kind).map(({ token }) => token);
  startAtPrefix(steps, remaining);
}

function startAtPrefix(steps, remaining) {
  if (!ready || !activeState) return;
  const state = steps.at(-1)?.state ?? activeState;
  start(state, true, remaining, () => {
    const history = histories.get(eventId);
    const position = history?.steps.findIndex(({ state }) => sameState(state, activeState)) ?? -1;
    if (steps.length) playSteps(activeState, steps.map(({ state, slot, kind, champion }) => ({
      state, slot: kind ? null : slot, ...(kind === "toggle" ? { champion } : {}),
    })), position);
    else if (position >= 0) restoreStep(position);
    else { showState(state); noteDraft(); }
  });
}

function renderInspect(step) {
  const signature = step ? JSON.stringify([step, stepIndex === 0, stepIndex + 1 >= lastTimeline.length]) : "coast";
  if (signature === inspectSignature) return;
  inspectSignature = signature;
  if (!step) { $("inspect").replaceChildren(node("p", "This plan reaches the goal with the current production rates.")); return; }
  const commands = node("div", undefined, "step-actions");
  const control = (label, action, disabled = false) => {
    const button = node("button", label, "secondary");
    button.type = "button"; button.disabled = disabled; button.addEventListener("click", action);
    return button;
  };
  commands.append(control("Previous", () => chooseStep(stepIndex - 1), stepIndex === 0),
    control("Next", () => chooseStep(stepIndex + 1), stepIndex + 1 >= lastTimeline.length));
  const action = step.kind === "toggle" ? "switch" : step.kind === "wait" ? "wait" : "purchase";
  const searchHere = control(`Search after ${action}`, () => startFromTimeline(true), Boolean(validate(step.state)));
  searchHere.className = "primary search-from-step";
  searchHere.title = `Apply this plan through the selected ${action} and start a new search.`;
  commands.append(searchHere);
  const searchBefore = control(`Search before ${action}`, () => startFromTimeline(false));
  searchBefore.title = `Start from the preceding step and reconsider this ${action}.`;
  commands.append(searchBefore);
  const costLine = node("p", undefined, "purchase-cost");
  if (!step.kind) showCost(costLine, step.cost);
  const type = step.kind || category(step.token);
  const kind = markItem(node("span", categoryNames[type], "purchase-kind"), type, Number(step.token[1]));
  const schedule = step.extraWait > 1e-4 ? ` · ${waitTime(step.extraWait)} after affordable` : "";
  const title = node("h3");
  showStepTitle(title, step);
  $("inspect").replaceChildren(kind, title,
    node("p", `${clockTime(step.state.time)} elapsed · Wait ${clockTime(step.wait)}${schedule}`),
    ...(!step.kind ? [costLine] : []), purchaseInventoryTable(step), commands);
}

function purchaseInventoryTable(step) {
  const table = node("table"), head = node("tr");
  for (const label of [step.kind ? "After this step" : "After purchase", "Stock", "/sec"]) head.append(node("th", label));
  const thead = node("thead"); thead.append(head); table.append(thead);
  const body = node("tbody");
  resources().forEach((_, i) => {
    const row = node("tr");
    const label = node("td"); label.append(resourceLabel(i));
    row.append(label, node("td", wholeQuantity.format(step.state.stocks[i])),
      node("td", wholeQuantity.format(step.rates[i]), step.rates[i] < 0 ? "negative" : ""));
    body.append(row);
  });
  table.append(body);
  return table;
}

function drawSoon() {
  if (chartFrame === undefined) chartFrame = requestAnimationFrame((now) => {
    chartFrame = undefined;
    drawChart(now);
  });
}

let rolloutRecent = [], rolloutPoints = [];
let chartWindowSeconds = 30;
let chartMotion = null;

function smoothChartView(view, now) {
  const fields = ["start", "end", "low", "high"];
  const mode = `${chartWindowSeconds}:${$("chart-simulations").checked}`;
  if (view.low === undefined) { chartMotion = null; return view; }
  if (!chartMotion || chartMotion.mode !== mode ||
      globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
    chartMotion = { mode, from: view, target: view, since: now };
    return view;
  }
  const fraction = Math.min(1, Math.max(0, (now - chartMotion.since) / 200));
  const weight = 1 - (1 - fraction) ** 3;
  const current = Object.fromEntries(fields.map(field => [field,
    chartMotion.from[field] + (chartMotion.target[field] - chartMotion.from[field]) * weight]));
  if (fields.some(field => chartMotion.target[field] !== view[field])) {
    chartMotion = { mode, from: current, target: view, since: now };
    drawSoon();
  } else if (fraction < 1 && fields.some(field => current[field] !== view[field])) drawSoon();
  return { ...view, ...current, ...chartSeries(current.start, current.end, true) };
}

function resetRolloutChart() {
  rolloutRecent = []; rolloutPoints = [];
  chartMotion = null;
}

function recordRollouts(stats, time) {
  if (!stats || !Number.isFinite(time) || !Array.isArray(stats.samples) ||
      !Number.isSafeInteger(stats.attempted) || stats.attempted <= 0) return;
  let count = 0;
  for (const sample of stats.samples) {
    if (!Array.isArray(sample) || sample.length !== 2 || !Number.isFinite(sample[0]) || sample[0] < 0 ||
        !Number.isSafeInteger(sample[1]) || sample[1] <= 0) return;
    count += sample[1];
  }
  if (!Number.isSafeInteger(count) || count > stats.attempted) return;
  rolloutRecent.push({ time, samples: stats.samples });
  while (rolloutRecent.length && rolloutRecent[0].time <= time - 5) rolloutRecent.shift();
  const counts = new Map();
  for (const point of rolloutRecent) {
    for (const [finish, n] of point.samples) counts.set(finish, (counts.get(finish) ?? 0) + n);
  }
  const quantiles = rolloutQuantiles(counts);
  const previous = rolloutPoints.at(-1);
  rolloutPoints.push({ time, ...quantiles,
    gap: !previous || time - previous.time > 5 });
  // Keep the recent ten-minute view detailed; compact only older display samples.
  if (rolloutPoints.length > 12000) {
    const compact = [];
    for (let i = 0; i < 6000; i += 2) {
      const a = rolloutPoints[i], b = rolloutPoints[i + 1];
      // Keep an actual later sample; averaging would move future values backward.
      compact.push({ ...b, gap: a.gap || b.gap || a.finish === null });
    }
    rolloutPoints = compact.concat(rolloutPoints.slice(6000));
  }
  if (quantiles.finish !== null) $("chart-empty").hidden = true;
}

function rolloutQuantiles(counts) {
  const sorted = [...counts].sort((a, b) => a[0] - b[0]);
  const count = sorted.reduce((sum, [, n]) => sum + n, 0);
  if (!count) return { finish: null, lower: null, upper: null };
  const at = (rank) => {
    let offset = 0;
    for (const [value, n] of sorted) {
      offset += n;
      if (rank < offset) return value;
    }
  };
  const percentile = (p) => {
    const rank = p * (count - 1), low = Math.floor(rank), fraction = rank - low;
    const first = at(low);
    return fraction ? first + (at(low + 1) - first) * fraction : first;
  };
  return { finish: percentile(.5), lower: percentile(.1), upper: percentile(.9) };
}

function chartSeries(start, end, includeRightNeighbor = false) {
  // A record before the left edge remains the incumbent at the start of the window.
  let carry = null;
  const bestVisible = [];
  for (const point of points) {
    if (point.time <= start) carry = point;
    else if (point.time <= end) bestVisible.push(point);
  }
  if (carry) bestVisible.unshift({ ...carry, time: start });
  const averageVisible = [];
  if ($("chart-simulations").checked) {
    let prior = null;
    for (const point of rolloutPoints) {
      if (point.time < start) { prior = point; continue; }
      if (point.time > end) {
        // Extend the preceding step to the clipped right edge without using its neighbor early.
        if (includeRightNeighbor) {
          if (!averageVisible.length && prior && prior.finish !== null && point.finish !== null && !point.gap)
            averageVisible.push(prior);
          if (averageVisible.length) averageVisible.push(point);
        }
        break;
      }
      // Retain the actual preceding step so clipping cannot open a left-edge gap.
      if (!averageVisible.length && prior && prior.finish !== null && point.finish !== null && !point.gap)
        averageVisible.push(prior);
      averageVisible.push(point);
      prior = null;
    }
  }
  return { bestVisible, averageVisible };
}

function chartView(windowSeconds) {
  const end = Math.max(1, elapsed, points.at(-1)?.time ?? 0, rolloutPoints.at(-1)?.time ?? 0);
  const start = windowSeconds ? Math.max(0, end - windowSeconds) : 0;
  const { bestVisible, averageVisible } = chartSeries(start, end);
  const values = bestVisible.map((p) => p.finish / 3600);
  for (const point of averageVisible) if (point.finish !== null)
    values.push(point.finish / 3600);
  if (!values.length) return { start, end, bestVisible, averageVisible };
  const record = chartRecordFinish();
  const references = [{ finish: 72 * 3600, label: "72h deadline", color: "--danger", dash: [4, 4] }];
  if (Number.isFinite(record)) references.push({ finish: record, label: `Record ${clockTime(record)}`,
    color: "--good", dash: [7, 4], labelBelow: true });
  if (Number.isFinite(record)) values.push(record / 3600);
  let min = Infinity, max = -Infinity;
  for (const value of values) { min = Math.min(min, value); max = Math.max(max, value); }
  const pad = Math.max(1 / 60, (max - min) * .12);
  return { start, end, bestVisible, averageVisible, references,
    low: Math.max(0, min - pad), high: Math.max(2 / 60, max + pad) };
}

function drawSimulationBand(ctx, point, next, x, y, left, right, color) {
  if (next.gap || !Number.isFinite(next.finish) ||
      ![point.finish, point.lower, point.upper].every(Number.isFinite) || point.upper <= point.lower) return;
  const from = Math.max(left, x(point.time)), to = Math.min(right, x(next.time));
  if (to <= from) return;
  const upper = y(point.upper / 3600), lower = y(point.lower / 3600);
  const gradient = ctx.createLinearGradient(0, upper, 0, lower);
  gradient.addColorStop(0, "transparent");
  gradient.addColorStop(Math.max(0, Math.min(1, (point.upper - point.finish) / (point.upper - point.lower))), color);
  gradient.addColorStop(1, "transparent");
  ctx.fillStyle = gradient;
  ctx.fillRect(from, upper, to - from, lower - upper);
}

function drawChart(now) {
  const canvas = $("chart"), w = canvas.clientWidth, h = canvas.clientHeight;
  if (!w || !h) return;
  const px = Math.min(2, devicePixelRatio || 1);
  if (canvas.width !== Math.round(w * px)) canvas.width = Math.round(w * px);
  if (canvas.height !== Math.round(h * px)) canvas.height = Math.round(h * px);
  const ctx = canvas.getContext("2d"); ctx.setTransform(px, 0, 0, px, 0, 0); ctx.clearRect(0, 0, w, h);
  const target = chartView(chartWindowSeconds);
  const view = Number.isFinite(now) ? smoothChartView(target, now) : target;
  const { start, end, bestVisible, averageVisible, references, low, high } = view;
  if (low === undefined) return;
  const style = getComputedStyle(document.body), color = (name) => style.getPropertyValue(name).trim();
  const left = 66, right = w - 15, top = 13, bottom = h - 26;
  const x = (time) => left + (right - left) * (time - start) / (end - start);
  const y = (hour) => bottom - (bottom - top) * (hour - low) / (high - low);
  ctx.strokeStyle = color("--subtle"); ctx.fillStyle = color("--muted"); ctx.font = "12px system-ui";
  ctx.lineWidth = 1; ctx.setLineDash([]);
  ctx.textAlign = "right"; ctx.textBaseline = "middle";
  for (let i = 0; i <= 2; ++i) {
    const value = low + (high - low) * i / 2, at = y(value);
    ctx.beginPath(); ctx.moveTo(left, at); ctx.lineTo(right, at); ctx.stroke();
    const minutes = Math.round(value * 60);
    ctx.fillText(`${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`, left - 5, at);
  }
  ctx.save(); ctx.beginPath(); ctx.rect(left, top, right - left, bottom - top); ctx.clip();
  // Hold each observed percentile until the next sample arrives.
  const simulationColor = color("--event-color");
  ctx.globalAlpha = .24;
  for (let i = 1; i < averageVisible.length; ++i) {
    drawSimulationBand(ctx, averageVisible[i - 1], averageVisible[i], x, y, left, right, simulationColor);
  }
  ctx.globalAlpha = 1;
  ctx.strokeStyle = simulationColor; ctx.lineWidth = 1.25; ctx.setLineDash([]);
  ctx.beginPath();
  let previous = null;
  for (const point of averageVisible) {
    if (point.finish === null) { previous = null; continue; }
    if (previous && !point.gap) {
      ctx.lineTo(x(point.time), y(previous.finish / 3600));
      ctx.lineTo(x(point.time), y(point.finish / 3600));
    }
    else ctx.moveTo(x(point.time), y(point.finish / 3600));
    previous = point;
  }
  ctx.stroke();
  if (bestVisible.length) {
    ctx.strokeStyle = color("--accent"); ctx.lineWidth = 2;
    ctx.beginPath(); const first = bestVisible[0]; ctx.moveTo(x(first.time), y(first.finish / 3600));
    for (let i = 1; i < bestVisible.length; ++i) {
      ctx.lineTo(x(bestVisible[i].time), y(bestVisible[i - 1].finish / 3600));
      ctx.lineTo(x(bestVisible[i].time), y(bestVisible[i].finish / 3600));
    }
    ctx.lineTo(right, y(bestVisible.at(-1).finish / 3600)); ctx.stroke();
  }
  ctx.restore();
  const labels = references.filter((reference) => reference.finish / 3600 >= low && reference.finish / 3600 <= high).map((reference) => ({ ...reference, at: y(reference.finish / 3600) }))
    .sort((a, b) => a.at - b.at);
  let previousLabel = top - 5;
  for (const reference of labels) {
    reference.labelAt = Math.max(top + 11, reference.at + (reference.labelBelow ? 14 : -5), previousLabel + 15);
    previousLabel = reference.labelAt;
  }
  for (let i = labels.length - 1; i >= 0; --i)
    labels[i].labelAt = Math.min(labels[i].labelAt, i + 1 < labels.length ? labels[i + 1].labelAt - 15 : bottom - 3);
  ctx.textAlign = "right"; ctx.textBaseline = "alphabetic";
  for (const reference of labels) {
    ctx.strokeStyle = color(reference.color); ctx.lineWidth = 1; ctx.setLineDash(reference.dash);
    ctx.beginPath(); ctx.moveTo(left, reference.at); ctx.lineTo(right, reference.at); ctx.stroke();
    ctx.setLineDash([]);
    ctx.strokeStyle = color("--surface-dark"); ctx.lineWidth = 4;
    ctx.strokeText(reference.label, right - 4, reference.labelAt);
    ctx.fillStyle = color(reference.color); ctx.fillText(reference.label, right - 4, reference.labelAt);
  }
  ctx.lineWidth = 1;
  $("chart-hint").textContent = "Earlier finish is better";
  ctx.fillStyle = color("--muted"); ctx.textAlign = "left"; ctx.fillText(searchTime(start), left, h - 12);
  ctx.textAlign = "right"; ctx.fillText(searchTime(end), right, h - 12);
  const rollout = averageVisible.findLast(point => point.time <= end);
  canvas.setAttribute("aria-label", `Finish versus search time, ${searchTime(start)} to ${searchTime(end)}.` +
    (bestVisible.length ? ` Best plan ${clockTime(bestVisible.at(-1).finish)}.` : "") +
    ($("chart-simulations").checked ? (rollout?.finish != null ? ` Simulations: median ${clockTime(rollout.finish)}, 10th–90th percentile ${clockTime(rollout.lower)} to ${clockTime(rollout.upper)}.` : " No completed simulations in this window.") : "") +
    references.map((reference) => ` ${reference.label}.`).join(""));
}

function chartRecordFinish() {
  if (!activeState || lockedPrefix.length) return null;
  const { adBoost, gemLevel } = activeState;
  if (!sameState(activeState, { ...freshState(), adBoost, gemLevel })) return null;
  return startupRecordFinish(eventId, gemLevel, adBoost);
}

function planCopyText(sheet) {
  const lines = [];
  for (const child of sheet.children) {
    if (child.tagName !== "TABLE") {
      lines.push(child.textContent.trim());
      continue;
    }
    const rows = [...child.rows].map(row => [...row.cells].map(cell =>
      [...cell.querySelectorAll(".sheet-inventory > div")].length
        ? [...cell.querySelectorAll(".sheet-inventory > div")].map(item =>
          `${item.querySelector("[aria-label]").getAttribute("aria-label")}: ${item.querySelector("dd").textContent}`).join(" | ")
        : cell.querySelector(".sheet-cost")
          ? [...cell.querySelectorAll(".sheet-cost .resource-label")].map(label => label.textContent).join(" | ") || "Free"
          : cell.textContent.replace(/\s+/g, " ").trim()));
    const widths = rows[0].map((_, i) => Math.max(...rows.map(row => row[i].length)));
    lines.push("", ...rows.map(row => row.map((cell, i) => cell.padEnd(widths[i])).join("  ").trimEnd()), "");
  }
  return lines.join("\n");
}

async function copyFollowPlan() {
  const sheet = $("follow-plan-content").firstChild;
  if (!sheet) return;
  const plain = planCopyText(sheet);
  try {
    if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
      const copy = sheet.cloneNode(true);
      copy.style.cssText = "color:#222;background:white;font:14px Arial,sans-serif;line-height:1.5";
      copy.querySelectorAll("table").forEach(table => {
        table.style.cssText = "border-collapse:collapse;text-align:left;width:100%";
      });
      copy.querySelectorAll("th,td").forEach(cell => {
        cell.style.cssText = "padding:6px 10px;border-bottom:1px solid #ddd;vertical-align:top";
      });
      copy.querySelectorAll(".sheet-cost").forEach(cost => {
        cost.textContent = [...cost.querySelectorAll(".resource-label")].map(label => label.textContent).join(" | ") || "Free";
      });
      copy.querySelectorAll(".sheet-inventory > div").forEach(item => {
        item.textContent = `${item.querySelector("[aria-label]").getAttribute("aria-label")}: ${item.querySelector("dd").textContent}`;
      });
      await navigator.clipboard.write([new ClipboardItem({
        "text/plain": new Blob([plain], { type: "text/plain" }),
        "text/html": new Blob([copy.outerHTML], { type: "text/html" }),
      })]);
    } else {
      await navigator.clipboard.writeText(plain);
    }
    $("copy-plan-status").textContent = "Plan copied.";
    $("copy-plan-text").hidden = true;
  } catch {
    const field = $("copy-plan-text");
    field.value = plain;
    field.hidden = false;
    field.focus();
    field.select();
    $("copy-plan-status").textContent = "Press Ctrl+C (or Command+C) to copy the selected plan.";
  }
}
