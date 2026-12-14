"use strict";

const onlinePlanner = ["https:", "file:"].includes(globalThis.location?.protocol) ? connectPlanner() : null;

function connectPlanner() {
  const endpoint = "https://pjuaypfbsksygpkqmtde.supabase.co/functions/v1/submit-record";
  const key = "sb_publishable_q3k5S85TIUKQns5c5F_Q6A_VboWiNIa";
  const prefix = "idle-events-outbox-v1:";
  const headers = { apikey: key, "Content-Type": "application/json" };
  let timer, sending = false, retryDelay = 5000, retryAt = 0;
  const memoryQueue = new Map();
  let visitorId;
  try {
    visitorId = localStorage.getItem("idle-events-visitor-v1") || crypto.randomUUID();
    localStorage.setItem("idle-events-visitor-v1", visitorId);
  } catch { visitorId = crypto.randomUUID(); }
  let ownerToken;
  try {
    ownerToken = localStorage.getItem("idle-events-owner-v1") || crypto.randomUUID() + crypto.randomUUID();
    localStorage.setItem("idle-events-owner-v1", ownerToken);
  } catch { ownerToken = crypto.randomUUID() + crypto.randomUUID(); }
  const sessionId = crypto.randomUUID();
  const eventsUsed = {}, featureCounts = {};
  let revision = 0, trackedRun, trackedEvent, trackedDuration, trackedElapsed = 0, plannerSeconds = 0;
  let activeSeconds = 0, visibleSince = performance.now(), usageDirty = false, usageSending = false;
  let lastUsage = 0, usageRevision = 0;
  const features = {
    "open-follow-plan": "inspect_plan", "tree-open": "open_tree", "record-view": "replay_record",
    "check-proof": "finish_check", "print-follow-plan": "print_plan", export: "export_plan",
    "record-download": "export_plan",
  };

  async function loadRecords() {
    try {
      const reply = await fetch(endpoint + "?records=best", {
        headers: { apikey: key }, signal: AbortSignal.timeout(5000),
      });
      if (!reply.ok) return;
      const { records } = await reply.json();
      if (!Array.isArray(records) || records.length > 72) return;
      for (const record of records) {
        const saved = bestRecord(record.event, record.gemLevel, record.adBoost);
        if (saved && Math.abs(saved.finish - record.finish) < 1e-4 &&
            ["moves", "notBefore", "switchTiming"].every(field =>
              JSON.stringify(saved[field]) === JSON.stringify(record[field]))) {
          saved.playerName = record.playerName;
          if (localRecords.get(recordKey(record.event, record.gemLevel, record.adBoost)) === saved) persistRecord(saved);
          showRecordCard();
        }
        if (!Number.isFinite(record?.finish) ||
            record.finish >= (bestRecord(record.event, record.gemLevel, record.adBoost)?.finish ?? Infinity) - 1e-4) continue;
        try { replayRecord(record, "server"); } catch { /* Keep the saved plan for this category. */ }
      }
    } catch { /* Startup works with bundled and local plans when the server is unavailable. */ }
  }

  function pending() {
    const items = new Map(memoryQueue);
    try {
      for (const id of Object.keys(localStorage).filter((id) => id.startsWith(prefix))) {
        const raw = localStorage.getItem(id);
        try {
          const saved = JSON.parse(raw);
          if (saved?.record && (!items.has(id) || saved.record.finish <= items.get(id).record.finish)) {
            items.set(id, { id, raw, ...saved });
          }
        } catch { /* Ignore a malformed queue item. */ }
      }
    } catch { /* Uploads can still be attempted during this visit. */ }
    return [...items.values()];
  }

  function schedule(delay) {
    clearTimeout(timer);
    timer = setTimeout(() => flushRecords(), Math.max(0, delay));
  }

  function queueRecord(record) {
    let first = Date.now();
    const superseded = [];
    // Retain the best pending discovery per category before uploading.
    for (const item of pending()) {
      const previous = item.record;
      if (previous.event !== record.event || previous.gemLevel !== record.gemLevel ||
          previous.adBoost !== record.adBoost || previous.rulesHash !== record.rulesHash) continue;
      if (previous.finish <= record.finish) return;
      first = Math.min(first, item.first);
      superseded.push(item.id);
    }
    const submissionId = record.submissionId || crypto.randomUUID();
    const id = prefix + submissionId;
    const now = Date.now();
    const existing = pending().find((item) => item.id === id);
    if (existing) return;
    const entry = { record: { ...record, submissionId, visitorId: record.visitorId || visitorId,
      discoveredAt: record.discoveredAt || new Date(now).toISOString() }, first, latest: now };
    const raw = JSON.stringify(entry);
    let durable = false;
    try {
      localStorage.setItem(id, raw);
      durable = true;
      memoryQueue.delete(id);
    } catch { memoryQueue.set(id, { id, raw, ...entry }); }
    for (const oldId of superseded) {
      memoryQueue.delete(oldId);
      try { if (durable) localStorage.removeItem(oldId); } catch { /* Server also coalesces bursts. */ }
    }
    scheduleNext();
  }

  function scheduleNext() {
    const times = pending().map(({ first, latest }) => Math.min(first + 60000, latest + 15000));
    if (times.length) schedule(Math.max(retryAt, Math.min(...times)) - Date.now());
  }

  async function flushRecords(force = false) {
    if (sending || !navigator.onLine) return;
    const now = Date.now();
    if (now < retryAt) { schedule(retryAt - now); return; }
    const batch = [];
    for (const item of pending()) {
      if (!force && now < Math.min(item.first + 60000, item.latest + 15000)) continue;
      const test = JSON.stringify({ ownerToken, playerName: playerName(), records: [...batch.map(({ record }) => record), item.record] });
      if (new TextEncoder().encode(test).length <= 48 * 1024) batch.push(item);
      if (batch.length === 6) break;
    }
    if (!batch.length) return;
    sending = true;
    try {
      const reply = await fetch(endpoint, { method: "POST", headers, keepalive: true,
        body: JSON.stringify({ ownerToken, playerName: playerName(), records: batch.map(({ record }) => record) }) });
      if (!reply.ok) throw new Error("Record upload failed");
      const { results } = await reply.json();
      if (!Array.isArray(results) || results.length !== batch.length) throw new Error("Missing upload receipt");
      batch.forEach(({ id, raw }, index) => {
        if (results[index]?.status === "invalid") {
          // Preserve rejected payloads for recovery without continuously resending them.
          try { localStorage.setItem("idle-events-rejected-v1:" + id, raw); }
          catch { return; }
        } else if (!["accepted", "already_beaten"].includes(results[index]?.status)) return;
        if (memoryQueue.get(id)?.raw === raw) memoryQueue.delete(id);
        try {
          if (localStorage.getItem(id) === raw) localStorage.removeItem(id);
        } catch { /* The server safely handles a later retry. */ }
      });
      retryDelay = 5000;
      retryAt = 0;
      scheduleNext();
    } catch {
      retryAt = Date.now() + retryDelay;
      schedule(retryDelay);
      retryDelay = Math.min(120000, retryDelay * 2);
    } finally {
      sending = false;
    }
  }

  function changed() {
    usageDirty = true;
    usageRevision++;
    if (!lastUsage) void flushUsage();
  }

  function recordWork(run, event, elapsed, state = "searching") {
    if (!(elapsed > 0)) return;
    const totals = eventsUsed[event] ||= { runs: 0, seconds: 0, searches: [], omitted: 0 };
    if (trackedRun !== run) {
      if (trackedDuration && ["searching", "paused"].includes(trackedDuration.state))
        trackedDuration.state = "replaced";
      trackedRun = run;
      trackedEvent = event;
      trackedElapsed = 0;
      totals.runs++;
      trackedDuration = { seconds: 0, state: "searching" };
      totals.searches.push(trackedDuration);
      if (totals.searches.length > 128) { totals.searches.shift(); totals.omitted++; }
    }
    const nextState = ["searching", "paused", "complete", "error"].includes(state) ? state : "searching";
    if (elapsed < trackedElapsed || trackedEvent !== event) return;
    const statusChanged = trackedDuration.state !== nextState;
    trackedDuration.state = nextState;
    trackedDuration.seconds = Math.floor(elapsed);
    if (elapsed === trackedElapsed && !statusChanged) return;
    totals.seconds += elapsed - trackedElapsed;
    plannerSeconds += elapsed - trackedElapsed;
    trackedElapsed = elapsed;
    changed();
    if (statusChanged && nextState !== "searching") void flushUsage(true);
  }

  async function flushUsage(force = false) {
    if (!usageDirty || usageSending || !navigator.onLine || (!force && Date.now() - lastUsage < 60000)) return;
    const sentRevision = usageRevision;
    const visible = activeSeconds + (visibleSince === null ? 0 : (performance.now() - visibleSince) / 1000);
    const usage = {
      session_id: sessionId, visitor_id: visitorId, player_name: playerName() || null, app_version: "online-3",
      revision: ++revision, active_seconds: Math.floor(visible), planner_seconds: Math.floor(plannerSeconds),
      runs_started: Object.values(eventsUsed).reduce((total, event) => total + event.runs, 0),
      event_usage: Object.fromEntries(Object.entries(eventsUsed).map(([id, event]) =>
        [id, { runs: event.runs, planner_seconds: Math.floor(event.seconds),
          searches: event.searches.map((search) => ({ ...search })), omitted: event.omitted }])),
      feature_counts: featureCounts,
    };
    lastUsage = Date.now();
    usageSending = true;
    try {
      const reply = await fetch(endpoint, { method: "POST", headers, keepalive: true, body: JSON.stringify({ usage, ownerToken, playerName: playerName() }) });
      if (reply.ok && sentRevision === usageRevision) usageDirty = false;
    } catch { /* A later snapshot includes the same cumulative counts. */ }
    finally { usageSending = false; }
  }

  document.addEventListener("change", (event) => {
    if (event.target?.id === "player-name") { changed(); void flushUsage(true); }
  });

  document.addEventListener("click", (event) => {
    const feature = features[event.target.closest?.("button")?.id];
    if (!feature) return;
    featureCounts[feature] = (featureCounts[feature] || 0) + 1;
    changed();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      if (visibleSince !== null) activeSeconds += (performance.now() - visibleSince) / 1000;
      visibleSince = null;
      if (usageRevision) usageDirty = true;
      void flushRecords(true);
      void flushUsage(true);
    } else visibleSince = performance.now();
  });
  window.addEventListener("online", () => { void flushRecords(true); void flushUsage(true); });
  window.addEventListener("pagehide", () => { void flushRecords(true); void flushUsage(true); });
  setTimeout(() => changed(), 0);
  setInterval(() => { usageDirty = true; void flushUsage(); }, 60000);
  setTimeout(() => void flushRecords(true), 0);
  return { loadRecords, queueRecord, recordWork, flushRecords: () => void flushRecords(true) };
}
