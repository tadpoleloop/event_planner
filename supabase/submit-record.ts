import { ready, replayRecord } from "./replay.js";
import events from "./events.json" with { type: "json" };

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const response = (status: number, body: object) => Response.json(body, { status, headers: cors });
const limit = 48 * 1024;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const count = (value: unknown) => Number.isInteger(value) && Number(value) >= 0 && Number(value) <= 2147483647;
const features = new Set(["inspect_plan", "open_tree", "replay_record", "finish_check", "print_plan", "export_plan"]);
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const validName = (value: unknown) => value == null || (typeof value === "string" && value.length <= 80);

function validEventUsage(entry: unknown) {
  if (!object(entry) || !count(entry.runs) || !count(entry.planner_seconds)) return false;
  if (Object.keys(entry).length === 2) return true;
  return Object.keys(entry).length === 4 && count(entry.omitted) &&
    Array.isArray(entry.searches) && entry.searches.length <= 128 &&
    entry.searches.length + Number(entry.omitted) === entry.runs &&
    entry.searches.every((search: unknown) => object(search) && Object.keys(search).length === 2 &&
      count(search.seconds) && ["searching", "paused", "complete", "error", "replaced"].includes(String(search.state)));
}

function normalizeUsage(value: unknown) {
  if (!object(value)) return value;
  const normalized = { ...value, planner_seconds: value.planner_seconds ?? value.solver_seconds };
  delete normalized.solver_seconds;
  if (object(value.event_usage)) normalized.event_usage = Object.fromEntries(
    Object.entries(value.event_usage).map(([id, entry]) => {
      if (!object(entry)) return [id, entry];
      const next = { ...entry, planner_seconds: entry.planner_seconds ?? entry.solver_seconds };
      delete next.solver_seconds;
      return [id, next];
    }));
  return normalized;
}

function validUsage(value: unknown) {
  if (!object(value)) return false;
  const { session_id, visitor_id, player_name, app_version, revision, active_seconds,
    planner_seconds, runs_started, event_usage, feature_counts } = value;
  return typeof session_id === "string" && uuid.test(session_id) &&
    typeof visitor_id === "string" && uuid.test(visitor_id) && validName(player_name) &&
    typeof app_version === "string" && app_version.length > 0 && app_version.length <= 80 &&
    count(revision) && revision !== 0 && [active_seconds, planner_seconds, runs_started].every(count) &&
    object(event_usage) && Object.entries(event_usage).every(([event, entry]) =>
      Object.hasOwn(events, event) && validEventUsage(entry)) &&
    object(feature_counts) && Object.entries(feature_counts).every(([feature, total]) =>
      features.has(feature) && count(total));
}

function callRpc(name: string, body: object) {
  const access = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  return fetch(Deno.env.get("SUPABASE_URL") + "/rest/v1/rpc/" + name, {
    method: "POST",
    headers: { apikey: access, Authorization: "Bearer " + access, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function readBody(request: Request) {
  const reader = request.body?.getReader();
  if (!reader) throw new Error("Missing body");
  const bytes = new Uint8Array(limit);
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.length > limit) {
        await reader.cancel();
        throw new Error("Request is too large");
      }
      bytes.set(value, size);
      size += value.length;
    }
    return JSON.parse(new TextDecoder().decode(bytes.subarray(0, size)));
  } finally {
    reader.releaseLock();
  }
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  const reading = request.method === "GET" && new URL(request.url).searchParams.get("records") === "best";
  if (request.method === "GET" && !reading) return response(200, { status: "ok" });
  if (request.method !== "POST" && !reading) return response(405, { error: "Use GET or POST" });
  const publishable = Object.values(JSON.parse(Deno.env.get("SUPABASE_PUBLISHABLE_KEYS") || "{}"));
  const key = request.headers.get("apikey");
  if (!key || (!publishable.includes(key) && key !== Deno.env.get("SUPABASE_ANON_KEY"))) {
    return response(401, { error: "Invalid API key" });
  }
  if (reading) {
    const rules_by_event = Object.fromEntries(Object.entries(events).map(([event, info]) => [event, info.rulesHash]));
    const reply = await callRpc("best_planner_records", { rules_by_event });
    if (!reply.ok) return response(503, { error: "Records are temporarily unavailable" });
    return response(200, { records: await reply.json() });
  }
  let records, usage, ownerToken, playerName;
  try {
    ({ records = [], usage, ownerToken, playerName } = await readBody(request));
    if (ownerToken !== undefined && (typeof ownerToken !== "string" || !/^[0-9a-f-]{72}$/i.test(ownerToken))) throw new Error();
    if (!validName(playerName)) throw new Error();
    if (usage !== undefined) usage = normalizeUsage(usage);
    if (!Array.isArray(records) || records.length > 6 || (!records.length && usage === undefined) ||
        (usage !== undefined && !validUsage(usage))) throw new Error();
  } catch {
    return response(400, { error: "Expected records or a usage snapshot in a small JSON batch" });
  }
  const slot = await callRpc("take_planner_ingest_slot", {});
  if (!slot.ok) return response(503, { error: "Please retry the batch" });
  if (!(await slot.json())) {
    return Response.json({ error: "Server is busy" }, { status: 429, headers: { ...cors, "Retry-After": "60" } });
  }
  let ownerHash = null;
  if (ownerToken) {
    ownerHash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ownerToken))))
      .map(byte => byte.toString(16).padStart(2, "0")).join("");
    const saved = await callRpc("rename_planner_player", { owner_hash: ownerHash, new_name: playerName?.trim() || null });
    if (!saved.ok) return response(503, { error: "Please retry saving your name" });
  }
  if (usage !== undefined) {
    const reply = await callRpc("save_planner_usage", { snapshot: usage });
    if (!reply.ok) return response(503, { error: "Please retry the usage snapshot" });
  }
  if (records.length) await ready;
  const results = [];
  for (const record of records) {
    let candidate;
    try {
      const { event, gemLevel, adBoost, rulesHash, moves, notBefore, switchTiming, playerName, submissionId, visitorId, discoveredAt } = record;
      if (!Object.hasOwn(events, event)) throw new Error();
      const { rules, rulesHash: expected } = events[event as keyof typeof events];
      if (rulesHash !== expected || !moves?.length || !validName(playerName)) throw new Error();
      if ((submissionId !== undefined && (typeof submissionId !== "string" || !uuid.test(submissionId))) ||
          (visitorId !== undefined && (typeof visitorId !== "string" || !uuid.test(visitorId))) ||
          (discoveredAt !== undefined && (typeof discoveredAt !== "string" || !Number.isFinite(Date.parse(discoveredAt))))) throw new Error();
      const { finish } = replayRecord({ rules, gemLevel, adBoost, moves, notBefore, switchTiming });
      if (!Number.isFinite(finish) || finish < 0 ||
          (adBoost && !rules.champions.some((champion) => "has_swap" in champion && champion.has_swap) &&
            finish > 72 * 3600)) throw new Error();
      candidate = { event_name: event, gems: gemLevel, ad_boost: adBoost, rules_hash: rulesHash,
        owner_hash: ownerHash, submission_id: submissionId, visitor_id: visitorId, discovered_at: discoveredAt,
        finish_seconds: finish, player_name: playerName?.trim() || null, schedule: { moves, notBefore, switchTiming } };
    } catch {
      results.push({ status: "invalid" });
      continue;
    }
    const reply = await callRpc("accept_planner_record", { candidate });
    if (!reply.ok) {
      console.error("accept_planner_record returned", reply.status);
      return response(503, { error: "Please retry the batch" });
    }
    results.push({ status: (await reply.json()) ? "accepted" : "already_beaten" });
  }
  return response(200, { results });
});
