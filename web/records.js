"use strict";

const recordKind = "idle-events-record";
const recordStorage = `${recordKind}s-v1`;
const localRecords = new Map(), recordRequests = new Map(), recordMessages = new Map();
const serverRecords = new Map();
const startupRecordFinishes = new Map();
let recordRequestId = 0, viewedRecord = 0;
let celebrationTimer;

function celebrateRecord(finish) {
  const display = $("record-celebration");
  if (celebrationTimer !== undefined) {
    display.lastChild.children[1].textContent = clockTime(finish);
    return;
  }
  const banner = node("div", undefined, "record-triumph");
  const time = node("span", clockTime(finish));
  const dismiss = node("button", "Dismiss", "quiet");
  dismiss.type = "button";
  dismiss.addEventListener("click", () => {
    clearTimeout(celebrationTimer);
    celebrationTimer = undefined;
    display.replaceChildren();
  });
  banner.append(node("strong", "New record"), time, dismiss);
  const bursts = node("div", undefined, "record-bursts");
  bursts.setAttribute("aria-hidden", "true");
  const sparks = Array.from({ length: 144 }, (_, i) => {
    const spark = node("i", undefined, "record-spark");
    const burst = Math.floor(i / 16), ray = i % 16;
    const angle = ray * Math.PI / 8 + burst * .19;
    const distance = 65 + (ray * 29 % 115);
    spark.style.setProperty("--spark-x", `${Math.cos(angle) * distance}px`);
    spark.style.setProperty("--spark-y", `${Math.sin(angle) * distance}px`);
    spark.style.setProperty("--spark-origin", `${20 + (burst * 23 % 61)}%`);
    spark.style.setProperty("--spark-delay", `${burst * 1.25 + (ray % 3) * .035}s`);
    return spark;
  });
  bursts.append(...sparks);
  display.replaceChildren(bursts, banner);
  celebrationTimer = setTimeout(() => {
    bursts.replaceChildren();
    celebrationTimer = undefined;
  }, 12000);
}

function adVariant(adBoost) { return adBoost ? "on" : "off"; }
function recordKey(event, gemLevel, adBoost) { return `${event}:${gemLevel}:${adVariant(adBoost)}`; }
function selectedGemLevel() { return Number(form.elements.gemLevel.value); }
function selectedAdBoost() { return form.elements.adBoost.checked; }
function bundledRecord(event, gemLevel, adBoost) { return data.records[event]?.[gemLevel]?.[adVariant(adBoost)]; }

function startupRecordFinish(id, gemLevel, adBoost) {
  return startupRecordFinishes.get(recordKey(id, gemLevel, adBoost)) ?? bundledRecord(id, gemLevel, adBoost)?.finish;
}

function bestRecord(id = eventId, gemLevel = selectedGemLevel(), adBoost = selectedAdBoost()) {
  const key = recordKey(id, gemLevel, adBoost);
  const saved = localRecords.get(key) || bundledRecord(id, gemLevel, adBoost);
  const server = serverRecords.get(key);
  return server && server.finish < (saved?.finish ?? Infinity) - 1e-4 ? server : saved;
}

function showRecordCard() {
  const gemLevel = selectedGemLevel(), adBoost = selectedAdBoost();
  const key = recordKey(eventId, gemLevel, adBoost);
  const record = bestRecord(eventId, gemLevel, adBoost);
  $("record-boost").textContent = `· Gems ${gemLevel ? "+" + gemLevel : "off"} · Ads ${adVariant(adBoost)}`;
  $("record-time").textContent = record
    ? `${clockTime(record.finish)}${record.finish > deadline ? " (past deadline)" : ""}` : "—";
  const credit = cleanPlayerName(record?.playerName);
  $("record-credit").hidden = !credit;
  $("record-credit").textContent = credit ? `Discovered by ${credit}` : "";
  $("record-view").disabled = !ready || !record;
  $("record-download").hidden = !record;
  $("record-notice").textContent = recordMessages.get(key) || "";
}

function noteRecord(id, gemLevel, adBoost, message) {
  recordMessages.set(recordKey(id, gemLevel, adBoost), message);
  if (id === eventId && gemLevel === selectedGemLevel() && adBoost === selectedAdBoost()) showRecordCard();
}

function validateRecord(record) {
  const event = events.get(record?.event);
  if (!event || record.rulesHash !== event.rulesHash || (!Number.isInteger(record.gemLevel) || record.gemLevel < 0 || record.gemLevel > 5) || typeof record.adBoost !== "boolean" ||
      !Array.isArray(record.moves) || record.moves.length > 104 || !record.moves.every((token) => typeof token === "string") ||
      (record.notBefore !== undefined && (!Array.isArray(record.notBefore) || record.notBefore.length !== record.moves.length))) {
    throw new Error("The record needs a complete purchase order, a valid gem level, and matching event rules.");
  }
}

function replayRecord(record, purpose) {
  validateRecord(record);
  const { event, rulesHash, adBoost, gemLevel, moves, notBefore, switchTiming, submissionId, discoveredAt, visitorId } = record;
  const credit = cleanPlayerName(purpose === "local" ? playerName() : record.playerName);
  const earnedHere = purpose === "local" || (purpose === "restore" && record.earnedHere === true);
  const request = ++recordRequestId;
  recordRequests.set(request, { record: { event, rulesHash, adBoost, gemLevel, moves, notBefore, switchTiming,
    submissionId, discoveredAt, visitorId,
    ...(credit ? { playerName: credit } : {}), ...(earnedHere ? { earnedHere } : {}) }, purpose });
  worker.postMessage({ type: "replay-record", request, rules: events.get(event).rules, adBoost, gemLevel, moves, notBefore, switchTiming });
  return request;
}

function playedRecord(state, moves = []) {
  if (!state) return null;
  const start = { ...freshState(), adBoost: state.adBoost, gemLevel: state.gemLevel };
  const prefix = [], notBefore = [];
  if (!sameState(state, start)) {
    const steps = histories.get(eventId)?.steps;
    if (!steps || !sameState(start, steps[0].state)) return null;
    const position = steps.findIndex((step) => sameState(state, step.state));
    if (position < 0) return null;
    const { n_champions: nc, n_resources: nr } = currentEvent().rules;
    for (const { state: before, slot } of steps.slice(1, position + 1)) {
      if (slot === null) continue;
      const family = slot < nc ? `c${slot}` : slot < nc + nr ? `r${slot - nc}` : slot === nc + nr ? "s0" : "d0";
      prefix.push(`${family}${before.levels[slot] - 1}`);
      notBefore.push(before.time);
    }
  }
  if (moves.length) notBefore.push(state.time, ...Array(moves.length - 1).fill(0));
  return { event: eventId, rulesHash: currentEvent().rulesHash, gemLevel: state.gemLevel, adBoost: state.adBoost,
    moves: [...prefix, ...moves], notBefore };
}

function checkLocalRecord(state, plan, timing) {
  if (!ready || !state ||
      (plan && plan.finish >= (bestRecord(eventId, state.gemLevel, state.adBoost)?.finish ?? Infinity) - 1e-4)) return;
  if (toggleEvent()) {
    if (!plan?.moves.length || !sameState(state, { ...freshState(), adBoost: state.adBoost, gemLevel: state.gemLevel })) return;
    replayRecord({ event: eventId, rulesHash: currentEvent().rulesHash, gemLevel: state.gemLevel,
      adBoost: state.adBoost, moves: plan.moves, switchTiming: timing?.switchTiming }, "local");
    return;
  }
  const record = playedRecord(state, plan?.moves);
  if (record && timing && timing.steps.length === plan.moves.length) {
    record.notBefore.splice(record.moves.length - plan.moves.length, plan.moves.length,
      ...timing.steps.map((step) => step.state.time));
  }
  if (record?.moves.length) replayRecord(record, "local");
}

function storedRecords() {
  const records = JSON.parse(localStorage.getItem(recordStorage) || "[]");
  return Array.isArray(records) ? records : [];
}

function restoreRecords() {
  let records;
  try {
    records = storedRecords();
  } catch { return; }
  for (const record of records) {
    try {
      if (events.get(record?.event)?.rulesHash === record?.rulesHash) replayRecord(record, "restore");
    } catch { /* An outdated record should not interrupt the rest of the restore. */ }
  }
}

function persistRecord(record) {
  const key = recordKey(record.event, record.gemLevel, record.adBoost);
  try {
    const saved = storedRecords().filter((item) => !item || recordKey(item.event, item.gemLevel, item.adBoost) !== key);
    localStorage.setItem(recordStorage, JSON.stringify([...saved, record]));
    return true;
  } catch { return false; }
}

function receiveRecord({ request, finish, steps, error: issue }) {
  const pending = recordRequests.get(request);
  if (!pending) return;
  recordRequests.delete(request);
  const { record, purpose } = pending;
  const { event: id, gemLevel, adBoost } = record;
  if (purpose === "view") {
    if (request !== viewedRecord || id !== eventId || !$("record-dialog").open) return;
    if (issue) { $("record-overview").textContent = issue; return; }
    renderRecordSteps(record, finish, steps);
    return;
  }
  const toggles = events.get(id).rules.champions.some((champion) => champion.has_swap);
  if (issue || !Number.isFinite(finish) || (adBoost && !toggles && finish > deadline)) {
    if (purpose === "import") noteRecord(id, gemLevel, adBoost, issue || "The record does not finish within the event.");
    return;
  }
  const key = recordKey(id, gemLevel, adBoost);
  if (purpose === "server") {
    serverRecords.set(key, { ...record, finish });
    startupRecordFinishes.set(key, Math.min(finish, startupRecordFinish(id, gemLevel, adBoost) ?? Infinity));
    if (id === eventId && gemLevel === selectedGemLevel() && adBoost === selectedAdBoost()) showRecordCard();
    return;
  }
  if (purpose === "restore") {
    if (record.earnedHere) {
      if (!record.submissionId) {
        record.submissionId = crypto.randomUUID();
        persistRecord({ ...record, finish });
      }
      onlinePlanner?.queueRecord({ ...record, finish });
    }
    startupRecordFinishes.set(key, Math.min(finish, startupRecordFinish(id, gemLevel, adBoost) ?? Infinity));
  }
  const previous = (purpose === "restore" ? (localRecords.get(key) || bundledRecord(id, gemLevel, adBoost))
    : bestRecord(id, gemLevel, adBoost))?.finish ?? Infinity;
  if (finish >= previous - 1e-4) {
    if (purpose === "import") noteRecord(id, gemLevel, adBoost, "The shared plan replayed successfully. The current record is as fast or faster.");
    return;
  }
  const verified = { ...record, finish };
  if (purpose === "local") {
    verified.submissionId = crypto.randomUUID();
    verified.discoveredAt = new Date().toISOString();
  }
  localRecords.set(key, verified);
  const persisted = purpose === "restore" || persistRecord(verified);
  if (purpose === "local") onlinePlanner?.queueRecord(verified);
  const startupFinish = startupRecordFinish(id, gemLevel, adBoost);
  if (purpose === "local") noteRecord(id, gemLevel, adBoost, `New record! Verified from the start${Number.isFinite(startupFinish) ? `, ${quantity.format(startupFinish - finish)}s faster than the previous best known finish` : ""}.${persisted ? "" : " Download it to keep a copy."}`);
  else if (purpose === "import") noteRecord(id, gemLevel, adBoost, `${events.get(id).title} record verified.${persisted ? " Saved on this device." : " Download it from that event to keep a copy."}`);
  if (id === eventId) {
    if (purpose === "local" && gemLevel === selectedGemLevel() && adBoost === selectedAdBoost()) celebrateRecord(finish);
    showRecordCard();
    if (activeState?.gemLevel === gemLevel && activeState.adBoost === adBoost) drawSoon();
  }
}

function openRecordView() {
  $("record-title").textContent = "Best known plan";
  $("record-overview").textContent = "Replaying from the start…";
  $("record-steps").replaceChildren();
  $("record-detail").replaceChildren();
  $("record-dialog").showModal();
  viewedRecord = replayRecord(bestRecord(), "view");
}

function renderRecordSteps(record, finish, steps, initial = 0) {
  const credit = record.playerName ? ` · Discovered by ${record.playerName}` : "";
  $("record-overview").textContent = `${clockTime(finish)} finish · Ads ${record.adBoost ? "on" : "off"} · ${record.gemLevel} gem boosts${credit}`;
  const buttons = steps.map((step, i) => {
    const row = node("button", undefined, "purchase");
    const type = step.kind || category(step.token);
    markItem(row, type, Number(step.token[1]));
    row.type = "button";
    const title = node("span", undefined, "purchase-title"), cost = node("span", undefined, "purchase-cost");
    const name = node("span", undefined, "purchase-name");
    showStepTitle(name, step);
    title.append(name);
    if (!step.kind) { showCost(cost, step.cost); title.append(cost); }
    else title.append(node("span", categoryNames[type], "purchase-kind"));
    row.append(node("span", i + 1, "seq"), title, node("time", clockTime(step.state.time)));
    row.addEventListener("click", () => choose(i));
    return row;
  });
  function choose(i) {
    buttons.forEach((row, index) => row.setAttribute("aria-pressed", String(index === i)));
    const step = steps[i];
    const wait = step.extraWait > 1e-4 ? `Wait ${quantity.format(step.extraWait)}s after you can afford it.`
      : `Wait ${clockTime(step.wait)} after the previous purchase.`;
    const title = node("h3");
    showStepTitle(title, step);
    $("record-detail").replaceChildren(title,
      node("p", `${step.kind === "toggle" ? "Switch" : "Buy"} at ${clockTime(step.state.time)}. ${wait}`), purchaseInventoryTable(step));
    const controls = node("div", undefined, "step-actions");
    for (const [label, next] of [["Previous", i - 1], ["Next", i + 1]]) {
      const button = node("button", label, "secondary");
      button.type = "button"; button.disabled = !steps[next];
      button.addEventListener("click", () => { choose(next); buttons[next].scrollIntoView({ block: "nearest" }); });
      controls.append(button);
    }
    $("record-detail").append(controls);
  }
  $("record-steps").replaceChildren(...buttons.map((button) => {
    const row = node("li"); row.append(button); return row;
  }));
  if (steps.length) choose(initial);
}

function downloadRecord() {
  const current = bestRecord();
  if (!current) return;
  const { earnedHere, ...record } = current;
  const credit = earnedHere && !record.playerName ? playerName() : "";
  if (credit) {
    current.playerName = record.playerName = credit;
    persistRecord(current);
    showRecordCard();
  }
  downloadJson({ kind: recordKind, version: 1, ...record }, `${eventId}-gems-${record.gemLevel}-ads-${adVariant(record.adBoost)}-record.json`);
}
