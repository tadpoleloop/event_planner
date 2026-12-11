const displayedStocks = new WeakMap();
const drafts = new Map();
const histories = new Map();
let displayedTime = null;
let upgradeRows = [], modeInputs = [], upgradeOptions = [], quoteState, quoteTimer, quoteRevision = 0;
let pendingWait = null, waitRequest = 0;

function showState(state) {
  const seconds = Math.floor(state.time);
  displayedTime = { seconds, exact: state.time };
  form.elements.hours.value = Math.floor(seconds / 3600);
  form.elements.minutes.value = Math.floor(seconds / 60) % 60;
  form.elements.seconds.value = seconds % 60;
  form.elements.adBoost.checked = state.adBoost;
  form.elements.gemLevel.value = state.gemLevel;
  showRecordCard();
  state.levels.forEach((level, i) => {
    form.elements[`level-${i}`].value = level;
    if (upgradeRows[i]?.slider) upgradeRows[i].slider.value = level;
  });
  modeInputs.forEach(({ champion, input }) => { input.value = state.modes?.[champion] ? "1" : "0"; });
  syncModeControls();
  state.stocks.forEach((stock, i) => {
    const input = form.elements[`stock-${i}`];
    const display = String(Math.round(stock));
    input.value = display;
    displayedStocks.set(input, { display, stock });
  });
}

function readState() {
  const seconds = Number(form.elements.hours.value) * 3600 + Number(form.elements.minutes.value) * 60 + Number(form.elements.seconds.value);
  const time = displayedTime?.seconds === seconds ? displayedTime.exact : seconds;
  const levels = families().map((_, i) => Number(form.elements[`level-${i}`].value));
  const state = { time, levels,
    stocks: resources().map((_, i) => {
      const input = form.elements[`stock-${i}`];
      const stored = displayedStocks.get(input);
      return stored?.display === input.value ? stored.stock : Number(input.value);
    }),
    adBoost: form.elements.adBoost.checked, gemLevel: Number(form.elements.gemLevel.value) };
  if (modeInputs.length) {
    state.modes = Array(currentEvent().rules.n_champions).fill(false);
    for (const { champion, input } of modeInputs) {
      state.modes[champion] = levels[champion] > 0 && input.value === "1";
    }
  }
  return state;
}

function validate(state) {
  const entries = families(), champs = currentEvent().rules.n_champions;
  if (!state || !Number.isFinite(state.time) || state.time < 0 || state.time >= deadline) return "Enter an elapsed time under 72 hours.";
  if (typeof state.adBoost !== "boolean" || !Number.isInteger(state.gemLevel) || state.gemLevel < 0 || state.gemLevel > 5) return "Choose a valid ad and gem boost setting.";
  if (!Array.isArray(state.stocks) || state.stocks.length !== resources().length ||
      state.stocks.some((x) => !Number.isFinite(x) || x < 0)) return "Each inventory amount must be zero or greater.";
  if (!Array.isArray(state.levels) || state.levels.length !== entries.length) return "The owned levels do not match this event.";
  let earlierLocked = false;
  for (let i = 0; i < entries.length; ++i) {
    const level = state.levels[i];
    if (!Number.isInteger(level) || level < 0 || level > entries[i].max_level) return `Invalid level for ${entries[i].name}.`;
    if (i < champs && earlierLocked && level > 0) return `Unlock the earlier champions before ${entries[i].name}.`;
    earlierLocked ||= i < champs && level === 0;
  }
  if (toggleEvent() && (!Array.isArray(state.modes) || state.modes.length !== champs ||
      state.modes.some((mode, i) => typeof mode !== "boolean" || (mode && (!state.levels[i] || !entries[i].has_swap))))) {
    return "Invalid champion production modes.";
  }
  return "";
}

function syncModeControls() {
  for (const { champion, input } of modeInputs) {
    input.disabled = Number(form.elements[`level-${champion}`].value) === 0;
    if (input.disabled) input.value = "0";
  }
}

function changeProductionMode(champion) {
  const state = readState(), before = { ...state, modes: [...state.modes] };
  before.modes[champion] = !state.modes[champion];
  if (form.checkValidity() && !validate(state)) playSteps(before, [{ state, slot: null, champion }]);
  else noteDraft();
}

function noteDraft() {
  showRecordCard();
  syncModeControls();
  pendingWait = null;
  waitNotice();
  const state = readState();
  dirty = !form.checkValidity() || !sameState(state, activeState);
  drafts.set(eventId, state);
  updateHistorySelection(state);
  notice(dirty && activeState ? "Edits are a draft. Replan to apply them." : "");
  updateControls();
  requestUpgradeOptions(state);
}

function updateHistorySelection(state) {
  const history = histories.get(eventId);
  if (!history) return;
  const attached = form.checkValidity() && sameState(state, history.steps[history.position].state);
  $("search-played-step").disabled = !ready || !attached || Boolean(validate(state));
  $("history-status").textContent = !attached ? "Draft edited. Select a step to restore it."
    : history.position < history.steps.length - 1 ? "New actions from here replace the later steps."
    : "Select a step to restore its player state.";
  [...$("played-steps").children].forEach((row, i) => {
    const button = row.firstChild;
    button.setAttribute("aria-current", attached && i === history.position ? "step" : "false");
    button.toggleAttribute("data-later", attached && i > history.position);
  });
}

function restoreStep(position) {
  const history = histories.get(eventId);
  history.position = position;
  showState(history.steps[position].state);
  noteDraft();
}

function searchFromPlayedStep() {
  const history = histories.get(eventId);
  const state = history?.steps[history.position].state;
  if (state && sameState(readState(), state)) start(state);
}

function renderHistory() {
  const history = histories.get(eventId);
  $("history").hidden = !history;
  const entries = families();
  const rows = history?.steps.map(({ state, slot, champion }, i) => {
    const purchase = slot !== null;
    const toggle = champion !== undefined;
    const type = purchase ? familyCategory(slot) : toggle ? "toggle" : "wait";
    const title = i === 0 ? "Starting state" : purchase ? `${entries[slot].name} · Lv ${state.levels[slot]}`
      : "Wait";
    const caption = purchase || toggle ? categoryNames[type]
      : i === 0 ? "" : `${quantity.format(state.time - history.steps[i - 1].state.time)}s elapsed`;
    const button = node("button", undefined, "purchase history-step");
    if (i > 0) markItem(button, type, slot - currentEvent().rules.n_champions);
    button.type = "button";
    const copy = node("span", undefined, "purchase-title");
    const name = node("span", undefined, "purchase-name");
    if (toggle) showToggleTitle(name, champion, state.modes[champion]);
    else name.textContent = title;
    copy.append(name);
    if (caption) copy.append(node("span", caption, "purchase-kind"));
    if (purchase) {
      const cost = node("span", undefined, "purchase-cost");
      showCost(cost, entries[slot].upgrade_costs[state.levels[slot] - 1]);
      copy.append(cost);
    }
    button.append(node("span", i, "seq"), copy, node("time", clockTime(state.time)));
    button.addEventListener("click", () => restoreStep(i));
    const row = node("li");
    row.append(button);
    return row;
  }) || [];
  $("played-steps").replaceChildren(...rows);
}

function playSteps(before, steps, position = histories.get(eventId)?.position) {
  let history = histories.get(eventId);
  if (!sameState(before, history?.steps[position]?.state)) {
    history = { steps: [{ state: before, slot: null }], position: 0 };
    histories.set(eventId, history);
    position = 0;
  }
  history.steps.length = position + 1;
  history.steps.push(...steps);
  history.position = history.steps.length - 1;
  showState(steps.at(-1).state);
  renderHistory();
  noteDraft();
  const list = $("played-steps");
  list.scrollTop = list.scrollHeight;
  checkLocalRecord(steps.at(-1).state);
}

function waitDraft() {
  if (!ready || pendingWait || !form.reportValidity()) return;
  const state = readState();
  const duration = Number($("wait-duration").value.trim()) * Number($("wait-unit").value);
  const problem = validate(state);
  if (problem) { waitNotice(problem); return; }
  if (!Number.isFinite(duration) || duration <= 0) { waitNotice("Enter a positive wait duration."); return; }
  pendingWait = { request: ++waitRequest, state };
  waitNotice(); updateControls();
  worker.postMessage({ type: "wait-draft", request: waitRequest, rules: currentEvent().rules, state, duration });
}

function recommendedUpgrade() {
  if (!lastTimeline || !quoteState) return null;
  if (sameState(quoteState, activeState)) return lastTimeline[0];
  const bought = lastTimeline.findIndex((step) => sameState(quoteState, step.state));
  return bought < 0 ? null : lastTimeline[bought + 1];
}

function purchaseQuote(quote, recommended) {
  if (!quote?.state || quote.token !== recommended?.token || !(recommended.extraWait > 1e-4)) return quote;
  if (recommended.state.time >= deadline) return { reason: "Too late" };
  return { ...quote, state: recommended.state, wait: recommended.wait };
}

function showUpgradeOptions(placeholder = "Checking…") {
  const recommended = recommendedUpgrade();
  upgradeRows.forEach(({ row, button, action, eta, recommendation, family }, slot) => {
    const quote = purchaseQuote(upgradeOptions[slot], recommended);
    const wait = quote?.wait > 1e-8;
    action.textContent = quote?.state ? (wait ? "Wait & buy" : "Buy") : (quote?.reason || placeholder);
    eta.textContent = wait ? waitTime(quote.wait) : quote?.state ? "Now" : "";
    button.disabled = !quote?.state;
    const waitLabel = wait ? ` after ${eta.textContent}` : "";
    const title = quote?.state ? `${action.textContent} ${family.name} level ${quote.state.levels[slot]}${waitLabel}`
      : `${family.name}: ${action.textContent}${waitLabel}`;
    button.title = title;
    button.setAttribute("aria-label", title);
    const isRecommended = Boolean(recommended && quote?.token === recommended.token && quote.state);
    row.toggleAttribute("data-recommended", isRecommended);
    recommendation.hidden = !isRecommended;
  });
}

function requestUpgradeOptions(state = readState()) {
  clearTimeout(quoteTimer);
  const revision = ++quoteRevision;
  quoteState = state;
  upgradeOptions = [];
  upgradeRows.forEach(({ family, button, costLine }, slot) => {
    const level = state.levels[slot];
    if (costLine.dataset.level === String(level)) return;
    costLine.dataset.level = String(level);
    const cost = family.upgrade_costs[level];
    costLine.hidden = !cost;
    if (cost) {
      button.setAttribute("aria-describedby", costLine.id);
      showCost(costLine, cost, `Lv ${level + 1} cost`);
    } else {
      button.removeAttribute("aria-describedby");
    }
  });
  const valid = form.checkValidity() && !validate(state);
  showUpgradeOptions(valid ? "Checking…" : "—");
  if (!ready || !valid) return;
  quoteTimer = setTimeout(() => {
    worker.postMessage({ type: "quote-upgrades", revision, rules: currentEvent().rules, state });
  }, 65);
}

function buyUpgrade(slot) {
  const quote = purchaseQuote(upgradeOptions[slot], recommendedUpgrade());
  const before = readState();
  if (!quote?.state || !form.checkValidity() || !sameState(before, quoteState)) return;
  playSteps(before, [{ state: quote.state, slot }]);
  notice(`${upgradeRows[slot].family.name} · Level ${quote.state.levels[slot]} at ${clockTime(quote.state.time)}.${activeState ? " Replan to use this draft." : ""}`);
}

function renderInputs() {
  const event = currentEvent();
  document.body.dataset.event = eventId;
  $("event-title").textContent = event.title;
  $("hero-goal").textContent = `${integer.format(event.rules.goal)} damage goal`;
  $("ad-help").textContent = event.rules.speed2 ? "25% shorter Netherite production cycles" : "25% shorter production cycles";
  const inventory = resources().map((_, i) => {
    const label = node("label"), title = resourceLabel(i);
    const input = document.createElement("input");
    input.type = "number"; input.name = `stock-${i}`; input.min = "0"; input.step = "any"; input.required = true;
    label.append(title, input);
    return label;
  });
  $("inventory").replaceChildren(...inventory);
  const { n_champions: nc, n_resources: nr } = event.rules;
  upgradeRows = families().map((family, i) => {
    const type = familyCategory(i);
    const row = markItem(node("div", undefined, "upgrade-row"), type, i - nc);
    const label = node("label");
    const title = node("span", undefined, "level-name"), mark = node("i", undefined, "item-mark");
    mark.setAttribute("aria-hidden", "true");
    title.append(mark, family.name);
    const select = document.createElement("select");
    select.name = `level-${i}`;
    for (let level = 0; level <= family.max_level; ++level) select.add(new Option(String(level), String(level)));
    const copy = node("span", undefined, "upgrade-name");
    const recommendation = node("small", "Plan pick", "upgrade-recommendation");
    recommendation.hidden = true;
    copy.append(title, recommendation);
    label.append(copy, select);
    const button = node("button", undefined, "quiet upgrade-buy");
    button.type = "button";
    button.disabled = true;
    const costLine = node("span", undefined, "purchase-cost upgrade-cost");
    costLine.id = `upgrade-cost-${i}`;
    costLine.hidden = true;
    const action = node("span", "Checking…"), eta = node("small");
    button.append(action, eta);
    button.addEventListener("click", () => buyUpgrade(i));
    row.append(label, button, costLine);
    const slider = node("input", undefined, "level-slider");
    slider.type = "range";
    slider.min = "0"; slider.max = String(family.max_level); slider.step = "1";
    slider.setAttribute("aria-label", `${family.name} owned level`);
    slider.addEventListener("input", () => { select.value = slider.value; });
    select.addEventListener("change", () => { slider.value = select.value; });
    row.append(slider);
    return { row, button, action, eta, recommendation, family, costLine, slider };
  });
  const rows = upgradeRows.map(({ row }) => row);
  const groups = [["Champions", rows.slice(0, nc)], ["Resource boosts", rows.slice(nc, nc + nr)],
    ["Speed and damage", rows.slice(nc + nr)]];
  $("levels").replaceChildren(...groups.map(([title, row]) => {
    const group = node("section", undefined, "level-group");
    const list = node("div", undefined, "level-list");
    list.append(...row); group.append(node("h3", title), list);
    return group;
  }));
  modeInputs = event.rules.champions.flatMap((entry, champion) => {
    if (!entry.has_swap) return [];
    const label = node("label", entry.name), input = node("select");
    input.name = `mode-${champion}`;
    input.add(new Option(modeName(champion, false), "0"));
    input.add(new Option(modeName(champion, true), "1"));
    label.append(input);
    return [{ champion, input, label }];
  });
  $("mode-options").replaceChildren(...modeInputs.map(({ label }) => label));
  $("production-modes").hidden = !modeInputs.length;
  showState(drafts.get(eventId) || freshState());
}
