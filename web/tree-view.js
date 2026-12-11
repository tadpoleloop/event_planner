const data = JSON.parse(document.getElementById("embedded-data").textContent);
let treeRequest = 0, treeNode = 0, treePending = false, treePreview = null, treeNavigating = false;
let treePrefix = null, pendingTreeStart = null;
let treeSettingsRequest = 0;

const treeScoreFormat = new Intl.NumberFormat("en-US", { minimumFractionDigits: 6, maximumFractionDigits: 6, useGrouping: false });

const treePreferenceKey = "idle-events-tree-options-v1";
const treeDefaults = {
  ...data.settings.tree, dominancePruning: true, showBuyTimes: false, showWaits: false, showScores: false, showVisits: false, showGrafts: false, showPolishUpdates: false,
};
const treeNumberFields = {
  expansionBatches: "tree-batches", visitBonus: "tree-bonus", nodeLimit: "tree-node-limit",
};
const treeDisplayFields = { showBuyTimes: "buy-time", showWaits: "wait", showScores: "scores", showVisits: "visits", showGrafts: "grafts", showPolishUpdates: "polish-updates" };
let treePreferences = { ...treeDefaults };

function validTreeNumber(name, value) {
  if (name === "visitBonus") return Number.isFinite(value) && value >= 0;
  return Number.isInteger(value) && value >= (name === "expansionBatches" ? 2 : 1) && value <= 0x7fffffff;
}

function loadTreePreferences() {
  let saved;
  try { saved = JSON.parse(localStorage.getItem(treePreferenceKey)); }
  catch { /* The planner can run with storage disabled. */ }
  treePreferences = { ...treeDefaults };
  for (const name of Object.keys(treeNumberFields)) {
    if (validTreeNumber(name, saved?.[name])) treePreferences[name] = saved[name];
  }
  for (const name of Object.keys(treeDisplayFields)) {
    if (typeof saved?.[name] === "boolean") treePreferences[name] = saved[name];
  }
  showTreePreferences();
}

function saveTreePreferences(changes) {
  Object.assign(treePreferences, changes);
  try { localStorage.setItem(treePreferenceKey, JSON.stringify(treePreferences)); }
  catch { /* Settings still apply for this session. */ }
}

function showTreePreferences() {
  for (const [name, id] of Object.entries(treeNumberFields)) $(id).value = String(treePreferences[name]);
  for (const [name, option] of Object.entries(treeDisplayFields)) {
    $(`tree-show-${option}`).checked = treePreferences[name];
    $("tree-panel").toggleAttribute(`data-hide-${option}`, !treePreferences[name]);
  }
}

function readTreeSettings() {
  const settings = { dominancePruning: true };
  for (const [name, id] of Object.entries(treeNumberFields)) {
    const text = $(id).value;
    const value = Number(text);
    if (!text || !validTreeNumber(name, value)) {
      $("search-options").open = true;
      throw new Error("Enter at least 2 batches, a positive whole number of nodes, and a nonnegative exploration coefficient.");
    }
    settings[name] = value;
  }
  return settings;
}

function applyTreeSettings() {
  try {
    const settings = readTreeSettings();
    saveTreePreferences(settings);
    $("tree-settings-status").textContent = "";
    if (activeState) {
      worker.postMessage({ type: "tree-settings", id: runId, request: ++treeSettingsRequest, settings });
    }
  } catch (cause) {
    $("tree-settings-status").textContent = cause.message;
  }
}

function setupTreePreferences() {
  loadTreePreferences();
  for (const id of Object.values(treeNumberFields)) $(id).addEventListener("change", applyTreeSettings);
  for (const [name, option] of Object.entries(treeDisplayFields)) {
    const checkbox = $(`tree-show-${option}`);
    checkbox.addEventListener("change", () => {
      saveTreePreferences({ [name]: checkbox.checked });
      $("tree-panel").toggleAttribute(`data-hide-${option}`, !checkbox.checked);
    });
  }
  $("restore-search-defaults").addEventListener("click", () => {
    treePreferences = { ...treeDefaults };
    showTreePreferences();
    applyTreeSettings();
  });
}

function resetTree() {
  clearTreeMetricMotion();
  treeRequest++;
  treeNode = 0;
  treePending = false;
  treeNavigating = false;
  treePreview = null;
  treePrefix = null;
  pendingTreeStart = null;
  $("tree-open").hidden = true;
  $("tree-open").textContent = "Explore search tree";
  $("tree-open").setAttribute("aria-expanded", "false");
  $("tree-panel").hidden = true;
  $("tree-path").replaceChildren();
  $("tree-children").replaceChildren();
  $("tree-start").hidden = true;
  $("tree-start").disabled = false;
  $("tree-summary").textContent = "";
  $("tree-settings-status").textContent = "";
}

function clearTreeMetricMotion(keep = new Set()) {
  for (const key of metricMotion.keys()) {
    if (key.startsWith("tree:") && !keep.has(key)) metricMotion.delete(key);
  }
}

function askTree(id = treeNode, navigate = false, refresh = false) {
  if ($("tree-panel").hidden || (!navigate && !refresh && treePending)) return;
  treeNode = id;
  treeNavigating = navigate || (treePending && treeNavigating);
  treePending = true;
  if (navigate) {
    pendingTreeStart = null;
    $("tree-start").disabled = false;
    treePreview = null;
    treePrefix = null;
    $("tree-start").hidden = true;
  }
  worker.postMessage({ type: "inspect-tree", id: runId, node: id, request: ++treeRequest });
}

function showTree({ request, selected: branch, children, path, error: problem }) {
  if (request !== treeRequest) return;
  treePending = false;
  if ($("tree-panel").hidden) return;
  if (!branch) {
    clearTreeMetricMotion();
    if (problem) $("tree-summary").textContent = problem;
    return;
  }
  if (treeNavigating) clearTreeMetricMotion();
  const visibleMetrics = new Set();
  const animateTree = (entry, name, value, render) => {
    const key = `tree:${branch.id}:${entry.id}:${name}`;
    visibleMetrics.add(key);
    animateMetric(key, value, render);
  };
  const metric = (entry, name, value, format, className) => {
    const element = node("span", undefined, className);
    animateTree(entry, name, value, (current) => { element.textContent = format(current); });
    return element;
  };
  const finishMetric = (entry) => Number.isFinite(entry.finish)
    ? metric(entry, "finish", entry.finish, clockTime, "tree-finish")
    : node("span", finish(entry), "tree-finish");
  const upgrade = (token) => {
    const [kind, slot, level] = token;
    const rules = currentEvent().rules;
    const family = { c: rules.champions[slot], r: rules.resources[slot], s: rules.speed, z: rules.speed2, d: rules.damage }[kind];
    return { label: `${family.name} · Lv ${Number(level) + 1}`, cost: family.upgrade_costs[Number(level)] };
  };
  const labels = branch.prefix.slice(lockedPrefix.length).map((token) => upgrade(token).label);
  const button = (title, id) => {
    const element = node("button", title, "quiet");
    element.type = "button";
    element.addEventListener("click", () => askTree(id, true));
    return element;
  };
  const followsBest = (entry) => best && entry.prefix.every((token, i) => best.moves[i] === token);
  const matchesBest = (entry) => followsBest(entry) && entry.finish !== null &&
    Math.abs(best.finish - entry.finish) <= 1e-7;
  const finish = (entry) => entry.finish === null ?
    (entry.expansion === 2 ? "Goal unreachable" : "No finish yet") : clockTime(entry.finish);
  const breadcrumbs = $("tree-path");
  if (treeNavigating || !breadcrumbs.children.length) {
    breadcrumbs.replaceChildren(...path.map((id, index) => button(labels[index - 1] || "Search start", id)));
    breadcrumbs.lastChild.setAttribute("aria-current", "location");
    if (treeNavigating) breadcrumbs.lastChild.focus?.();
  }
  const expansion = branch.suppressed ? "Dominated ancestor · no further visits" :
    ["Waiting to expand", "Expanded", "Solved · no further visits", "Waiting for room to expand",
      "Dominated · no further visits", "Search closed · includes dominated branches"][branch.expansion];
  $("tree-summary").replaceChildren(finishMetric(branch),
    metric(branch, "visits", branch.visits, (value) => `${integer.format(value)} ${Math.round(value) === 1 ? "visit" : "visits"}`, "tree-visits"),
    metric(branch, "grafts", branch.graftsReceived ?? 0, (value) => `${integer.format(value)} suffix ${Math.round(value) === 1 ? "donor" : "donors"} received`, "tree-grafts"),
    metric(branch, "polish-updates", branch.polishUpdates ?? 0, (value) => `${integer.format(value)} polish ${Math.round(value) === 1 ? "update" : "updates"}`, "tree-polish-updates"),
    metric(branch, "batches", branch.batches, (value) => `${integer.format(value)} direct ${Math.round(value) === 1 ? "batch" : "batches"}${branch.expansion === 2 ? "" : ` · ${expansion}`}`, "tree-status"));
  const branchPlan = matchesBest(branch) ? best : branch.plan;
  treePreview = branchPlan ? { ...branchPlan, treeDepth: branch.prefix.length } : null;
  treePrefix = branch.prefix;
  $("tree-start").hidden = false;
  const pastDeadline = branch.time >= deadline;
  $("tree-start").disabled = Boolean(pendingTreeStart) || pastDeadline;
  $("tree-start").title = pastDeadline ? "This node is past the event deadline." : "";
  const list = $("tree-children");
  if (treeNavigating || list.children.length !== children.length) {
    list.replaceChildren(...children.map((child) => {
      const row = node("li");
      const bar = node("progress");
      bar.setAttribute("aria-label", "Share of parent visits");
      const purchase = upgrade(child.prefix.at(-1));
      const next = button(purchase.label, child.id);
      const price = node("span", undefined, "tree-cost");
      showCost(price, purchase.cost);
      const wait = Math.max(0, child.time - branch.time);
      const timing = node("span", undefined, "tree-timing");
      timing.append(node("span", `Buy at ${clockTime(child.time)}`, "tree-buy-time"),
        node("span", `Wait ${waitTime(wait)}`, "tree-wait"));
      next.append(price, timing);
      row.append(next, node("span"), bar);
      return row;
    }));
  }
  const fastest = Math.min(...children.map((child) => child.finish ?? Infinity));
  const leadingScore = Math.max(...children.filter((child) => ![2,4,5].includes(child.expansion) && Number.isFinite(child.score)).map((child) => child.score));
  children.forEach((child, i) => {
    const row = list.children[i];
    animateTree(child, "buy-time", child.time, (value) => { row.children[0].lastChild.children[0].textContent = `Buy at ${clockTime(value)}`; });
    animateTree(child, "wait", Math.max(0, child.time - branch.time), (value) => { row.children[0].lastChild.children[1].textContent = `Wait ${waitTime(value)}`; });
    const principal = followsBest(child);
    const bestHere = child.finish !== null && Math.abs(child.finish - fastest) <= 1e-7;
    row.toggleAttribute("data-tree-best", bestHere && !principal);
    row.toggleAttribute("data-tree-principal", Boolean(principal));
    const gap = leadingScore - child.score;
    let selection = !Number.isFinite(child.score) ? "Score unavailable" :
      gap === 0 ? `Score ${treeScoreFormat.format(0)}` : `Score -${treeScoreFormat.format(gap)}`;
    const solved = branch.expansion === 2 || child.expansion === 2;
    const dominated = branch.suppressed || branch.expansion === 4 || child.expansion === 4;
    const closed = branch.expansion === 5 || child.expansion === 5;
    const next = !solved && !dominated && !closed && child.id === branch.preferred;
    if (dominated) selection = "Dominated";
    else if (closed) selection = "Search closed";
    else if (solved) selection = "Solved";
    else if (next) selection = "This node is next";
    else if (!child.visits) selection = `Awaiting first visit · ${selection}`;
    const score = node("small", selection, next ? "tree-status tree-selection" : "tree-score tree-selection");
    if (!dominated && !closed && !solved && !next && Number.isFinite(child.score) && Number.isFinite(gap)) {
      animateTree(child, "score", gap === 0 ? 0 : -gap, (value) => {
        score.textContent = `${!child.visits ? "Awaiting first visit · " : ""}Score ${treeScoreFormat.format(value)}`;
      });
    }
    score.title = dominated ? "Another branch with the same upgrades dominates this state. It receives no further search visits." :
      closed ? "All child branches are solved or excluded by the dominance experiment." :
      solved ? "This branch is solved and receives no further visits." : "Score is relative to the highest sibling score; closer to zero is better. Unvisited siblings receive priority. Next applies when search descends through this parent, using the current snapshot.";
    row.children[1].replaceChildren(finishMetric(child),
      metric(child, "visits", child.visits, (value) => `${integer.format(value)} ${Math.round(value) === 1 ? "visit" : "visits"}`, "tree-visits"),
      metric(child, "grafts", child.graftsReceived ?? 0, (value) => `${integer.format(value)} suffix ${Math.round(value) === 1 ? "donor" : "donors"} received`, "tree-grafts"),
      metric(child, "polish-updates", child.polishUpdates ?? 0, (value) => `${integer.format(value)} polish ${Math.round(value) === 1 ? "update" : "updates"}`, "tree-polish-updates"), score);
    const bar = row.lastChild;
    bar.max = Math.max(1, branch.visits);
    animateTree(child, "share", child.visits / bar.max, (value) => { bar.value = value * bar.max; });
  });
  clearTreeMetricMotion(visibleMetrics);
  treeNavigating = false;
}
