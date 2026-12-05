// pcomp studio: a local editor for modular, cache-friendly prompts.
// Plain JS, no build step. All state lives in `state`; render() redraws.

const TIER_LABELS = {
  static: ["Static", "cached; identical for every request"],
  session: ["Session", "cached; changes occasionally"],
  request: ["Request", "sent fresh on every request"],
};
const KIND_HINTS = {
  role: "No role block. A role block sets who Claude is, once, at the front of the cached prefix.",
  policy: "No policy block. Rules that hold for every request belong here, cached.",
  format: "No format contract. Pin the output shape here instead of in the task.",
  facts: "No facts block. Optional: reference material that changes now and then gets its own breakpoint.",
  task: "No task block. Every prompt needs exactly one, at the end.",
};

const state = {
  project: null,
  prompt: localStorage.getItem("pb.prompt"),
  block: null,
  tab: "block",
  drafts: {}, // blockId -> { body, vars }
  vars: JSON.parse(localStorage.getItem("pb.vars") || "{}"), // prompt -> { name: value }
  filter: "",
  preview: {},
};

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body ? { "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove("show"), 2200);
}

// ---------- data helpers ----------

const blockById = (id) => state.project.blocks.find((b) => b.id === id);
const promptByName = (n) => state.project.prompts.find((p) => p.name === n);
const currentPrompt = () => promptByName(state.prompt);
const bodyOf = (b) => state.drafts[b.id]?.body ?? b.body;
const varsOf = (b) => state.drafts[b.id]?.vars ?? b.vars;
const isDirty = (id) => id in state.drafts;
const estTokens = (text) => Math.ceil(text.length / 4);

function findingsFor(promptName) {
  const live = state.preview.findings;
  if (live && state.preview.forPrompt === promptName) return live;
  return state.project.findings.filter((f) => f.prompt === promptName || !f.prompt);
}

function promptVars(p) {
  const names = new Set();
  for (const id of p.blocks) {
    const b = blockById(id);
    if (b && b.tier !== "static") varsOf(b).forEach((v) => names.add(v));
  }
  return [...names];
}

// ---------- loading and live preview ----------

async function load() {
  state.project = await api("GET", "/api/project");
  if (!currentPrompt()) state.prompt = state.project.prompts[0]?.name ?? null;
  render();
  refreshPreview();
}

let previewTimer;
function schedulePreview() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(refreshPreview, 220);
}

async function refreshPreview() {
  if (!state.project) return;
  const overrides = {};
  for (const [id, d] of Object.entries(state.drafts)) overrides[id] = d;
  const res = await api("POST", "/api/preview", {
    prompt: state.prompt,
    block: state.block,
    vars: state.vars[state.prompt] || {},
    overrides,
  });
  state.preview = { ...res, forPrompt: state.prompt };
  renderComposer();
  renderInspector();
  renderTopbar();
}

// ---------- rendering ----------

function render() {
  renderTopbar();
  renderLibrary();
  renderComposer();
  renderInspector();
}

function renderTopbar() {
  const p = state.project;
  $("#prompt-tabs").innerHTML = p.prompts
    .map((pr) => {
      const errs = p.findings.filter((f) => f.prompt === pr.name && f.severity === "error").length;
      const dot = errs ? `<span class="dot" style="background:var(--err)" title="${errs} error(s)"></span>` : "";
      return `<button class="prompt-tab ${pr.name === state.prompt ? "active" : ""}" data-prompt="${esc(pr.name)}">${esc(pr.name)}${dot}</button>`;
    })
    .join("") + `<button class="prompt-tab" data-action="new-prompt" title="Create a prompt">+ New prompt</button>`;

  const all = p.findings;
  const errs = all.filter((f) => f.severity === "error").length;
  $("#lint-summary").innerHTML = errs
    ? `<span style="color:var(--err)">${errs} error(s)</span>, ${all.length - errs} warning(s)`
    : `<span style="color:var(--ok)">0 errors</span>, ${all.length} warning(s)`;

  const drifted = p.prompts.filter((pr) => pr.fingerprint !== pr.locked);
  const neverLocked = p.prompts.every((pr) => pr.locked == null);
  const btn = $("#lock-btn");
  btn.className = "btn" + (drifted.length ? " warn" : "");
  btn.textContent = neverLocked
    ? "Lock prefixes"
    : drifted.length
      ? `Lock ${drifted.length} changed prefix${drifted.length > 1 ? "es" : ""}`
      : "Prefixes locked ✓";
  btn.title = drifted.length
    ? `Cached prefix changed since the last lock: ${drifted.map((d) => d.name).join(", ")}. Locking records the change so pcomp check passes in CI.`
    : "Every prompt's cached prefix matches the lockfile.";
}

function renderLibrary() {
  const p = state.project;
  const inPrompt = new Set(currentPrompt()?.blocks ?? []);
  const f = state.filter.toLowerCase();
  $("#library-list").innerHTML = p.kinds
    .map((kind) => {
      const items = p.blocks.filter((b) => b.kind === kind && (!f || b.id.toLowerCase().includes(f) || bodyOf(b).toLowerCase().includes(f)));
      const rows = items
        .map((b) => {
          const n = b.usedBy.length;
          return `<div class="lib-item ${b.id === state.block ? "selected" : ""} ${inPrompt.has(b.id) ? "in-prompt" : ""}" data-block="${esc(b.id)}" title="${esc(b.id)}">
            <span class="bar" style="background:var(--${kind})"></span>
            <span class="name">${esc(b.id.split("/").slice(1).join("/"))}${isDirty(b.id) ? " *" : ""}</span>
            ${b.hasTests ? `<span class="tag" title="Has block tests">tests</span>` : ""}
            <span class="meta" title="Used by ${n} prompt(s)">${n || "unused"}</span>
            ${state.prompt && !inPrompt.has(b.id) ? `<button class="btn small add" data-add="${esc(b.id)}" title="Add to ${esc(state.prompt)}">+</button>` : ""}
          </div>`;
        })
        .join("");
      return `<div class="kind-group">
        <div class="kind-head"><span class="kind-label" style="color:var(--${kind})">${kind}</span>
          <button class="btn ghost small" data-new-block="${kind}" title="New ${kind} block">+ new</button></div>
        ${rows || `<div class="muted" style="padding:2px 8px;font-size:12px">none</div>`}
      </div>`;
    })
    .join("");
}

function renderComposer() {
  const el = $("#composer");
  const pr = currentPrompt();
  if (!pr) {
    el.innerHTML = `<div class="empty-hint">No prompts yet. Create one with “+ New prompt”.</div>`;
    return;
  }
  const findings = findingsFor(pr.name);
  const p = state.project;
  const blocks = pr.blocks.map((id) => blockById(id) || { id, kind: "missing", tier: "static", body: "", vars: [], usedBy: [] });

  const locked =
    pr.locked == null
      ? `<span class="chip warn">not locked</span>`
      : pr.locked === pr.fingerprint
        ? `<span class="chip ok" title="Cached prefix matches the lockfile">prefix <code>${esc(pr.fingerprint.slice(0, 8))}</code> locked</span>`
        : `<span class="chip warn" title="The cached prefix changed since the last lock">prefix changed since lock</span>`;
  const shares = pr.sharesWith.length
    ? `<span class="chip ok" title="Byte-identical cached prefix on the same model: one request warms the cache for all of them">shares cache with ${pr.sharesWith.map(esc).join(", ")}</span>`
    : "";
  const impact = (state.preview.impact || []).includes(pr.name)
    ? `<span class="chip warn">unsaved edits change this prefix</span>`
    : "";

  let html = `<div class="prompt-head"><h1>${esc(pr.name)}</h1><span class="model">${esc(pr.model)}</span></div>
    <div class="prompt-sub">${locked}${shares}${impact}
      <button class="btn small" data-action="retarget" title="Create a new prompt with the same stable blocks and a new task">New task, same prefix</button></div>`;

  let cumulative = 0;
  let bp = 0;
  let fresh = 0;
  const tierTokens = { static: 0, session: 0, request: 0 };
  for (const tier of ["static", "session", "request"]) {
    const inTier = blocks.filter((b) => b.tier === tier);
    const [label, note] = TIER_LABELS[tier];
    html += `<div class="zone"><div class="zone-head"><strong>${label}</strong><span>${note}</span></div>`;
    const kinds = p.kinds.filter((k) => p.tiers[k] === tier);
    for (const kind of kinds) {
      const ofKind = inTier.filter((b) => b.kind === kind);
      if (!ofKind.length && kind !== "facts") html += `<div class="empty-hint">${KIND_HINTS[kind]}</div>`;
      for (const b of ofKind) html += card(b, pr, findings);
    }
    for (const b of inTier.filter((b) => b.kind === "missing")) html += card(b, pr, findings);
    const tok = inTier.reduce((n, b) => n + estTokens(bodyOf(b)), 0);
    tierTokens[tier] = tok;
    if (tier !== "request" && inTier.length) {
      cumulative += tok;
      bp++;
      let minNote = "";
      if (tier === "static" && pr.minTokens) {
        minNote =
          cumulative >= pr.minTokens
            ? ` · <span class="min-ok">above the ${pr.minTokens}-token minimum</span>`
            : ` · <span class="min-bad">below the ${pr.minTokens}-token minimum: will not cache</span>`;
      }
      html += `<div class="breakpoint">breakpoint ${bp} (${esc(pr.ttl)}) · ~${cumulative} tokens cached${minNote}</div>`;
    }
    if (tier === "request") {
      const vals = state.vars[pr.name] || {};
      fresh = tok + Object.values(vals).reduce((n, v) => n + estTokens(v), 0);
    }
    html += `</div>`;
  }

  const options = p.blocks
    .filter((b) => !pr.blocks.includes(b.id))
    .map((b) => `<option value="${esc(b.id)}">${esc(b.id)}</option>`)
    .join("");
  html += `<div class="add-row"><select id="add-select"><option value="">Add a block… (it goes where its kind belongs)</option>${options}</select></div>`;

  const total = cumulative + fresh;
  if (total) {
    const pct = Math.round((cumulative / total) * 100);
    const w = (n) => `${(n / total) * 100}%`;
    html += `<div class="meter">
      <div><span class="big">${pct}%</span> <span class="muted">of each request's input is read from cache once warm</span></div>
      <div class="bar-track">
        <div class="seg" style="width:${w(tierTokens.static)};background:var(--accent)" title="Static tier"></div>
        <div class="seg" style="width:${w(tierTokens.session)};background:#4a63c9" title="Session tier"></div>
        <div class="seg" style="width:${w(fresh)};background:var(--task)" title="Fresh per request"></div>
      </div>
      <div class="legend">~${tierTokens.static} static + ~${tierTokens.session} session cached · ~${fresh} fresh per request${Object.keys(state.vars[pr.name] || {}).length ? "" : " (fill in vars under Preview for a better estimate)"}</div>
    </div>`;
  }
  el.innerHTML = html;
}

function card(b, pr, findings) {
  if (b.kind === "missing") {
    return `<div class="card" style="border-color:var(--err)"><span class="bar" style="background:var(--err)"></span>
      <div><div class="title"><span class="kind" style="color:var(--err)">missing</span><span class="id">${esc(b.id)}</span></div>
      <div class="snippet">This block does not exist.</div></div>
      <div class="side"><button class="btn ghost small" data-remove="${esc(b.id)}" title="Remove from prompt">✕</button></div></div>`;
  }
  const mine = findings.filter((f) => f.block === b.id);
  const errs = mine.filter((f) => f.severity === "error").length;
  const warns = mine.length - errs;
  const body = bodyOf(b);
  const sameKind = pr.blocks.filter((id) => blockById(id)?.kind === b.kind);
  const i = sameKind.indexOf(b.id);
  return `<div class="card ${b.id === state.block ? "selected" : ""}" data-block="${esc(b.id)}">
    <span class="bar" style="background:var(--${b.kind})"></span>
    <div>
      <div class="title"><span class="kind" style="color:var(--${b.kind})">${b.kind}</span><span class="id">${esc(b.id)}</span>
        ${isDirty(b.id) ? `<span class="dirty">unsaved</span>` : ""}</div>
      <div class="snippet">${esc(body.split("\n").find((l) => l.trim()) || "(empty)")}</div>
    </div>
    <div class="side">
      ${errs ? `<span class="issues err">${errs}</span>` : ""}${warns ? `<span class="issues warn">${warns}</span>` : ""}
      <span class="tokens">~${estTokens(body)} tok</span>
      ${sameKind.length > 1 ? `<button class="btn ghost small" data-move="${esc(b.id)}" data-dir="-1" ${i === 0 ? "disabled" : ""} title="Move up">↑</button>
      <button class="btn ghost small" data-move="${esc(b.id)}" data-dir="1" ${i === sameKind.length - 1 ? "disabled" : ""} title="Move down">↓</button>` : ""}
      <button class="btn ghost small" data-remove="${esc(b.id)}" title="Remove from prompt">✕</button>
    </div>
  </div>`;
}

function renderInspector() {
  document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === state.tab));
  const pr = currentPrompt();
  const count = pr ? findingsFor(pr.name).length : 0;
  $("#problem-count").textContent = count || "";
  const el = $("#inspector-body");
  // Do not redraw the editor while the person is typing in it.
  if (state.tab === "block" && document.activeElement?.id === "editor" && el.dataset.block === state.block) {
    renderBlockSidebar();
    return;
  }
  el.dataset.block = state.block || "";
  if (state.tab === "block") el.innerHTML = blockPanel();
  else if (state.tab === "preview") el.innerHTML = previewPanel();
  else el.innerHTML = problemsPanel();
  if (state.tab === "block") renderBlockSidebar();
}

function blockPanel() {
  const b = state.block && blockById(state.block);
  if (!b) {
    return `<div class="banner info">Select a block to edit it. Blocks are shared: a fix made here reaches every prompt that uses the block.</div>`;
  }
  const showVars = b.tier !== "static";
  return `<div class="editor-head"><h3>${esc(b.id)}</h3>
      <span class="chip" style="color:var(--${b.kind});border-color:var(--${b.kind})">${b.kind}</span>
      <span class="chip">${TIER_LABELS[b.tier][0].toLowerCase()} tier</span></div>
    <div class="used-by">${b.usedBy.length ? `Used by ${b.usedBy.map((n) => `<a href="#" data-prompt="${esc(n)}">${esc(n)}</a>`).join(", ")}` : "Not used by any prompt yet."}</div>
    <div id="impact"></div>
    <textarea id="editor" class="editor" spellcheck="false">${esc(bodyOf(b))}</textarea>
    ${showVars ? `<div class="field"><label for="vars-input">Variables (comma-separated; use them as {{name}})</label>
      <input id="vars-input" type="text" value="${esc(varsOf(b).join(", "))}"></div>` : `<div class="muted" style="font-size:12px;margin-top:6px">Static blocks take no per-request variables. Build-time constants from the prompt manifest are allowed.</div>`}
    <div class="editor-actions">
      <button id="save-btn" class="btn primary" ${isDirty(b.id) ? "" : "disabled"}>Save</button>
      <button id="revert-btn" class="btn ghost" ${isDirty(b.id) ? "" : "disabled"}>Revert</button>
      <span class="hint">⌘S / Ctrl+S to save · <span id="tok-count"></span></span>
    </div>
    <div id="block-findings"></div>`;
}

/** The parts of the block panel that change while typing. */
function renderBlockSidebar() {
  const b = state.block && blockById(state.block);
  if (!b || !$("#impact")) return;
  const impact = state.preview.impact || [];
  let banner = "";
  if (b.tier === "request") {
    banner = `<div class="banner info">Task blocks are never cached, so editing this one invalidates nothing.</div>`;
  } else if (isDirty(b.id) && impact.length) {
    banner = `<div class="banner impact">Saving changes the cached prefix of <strong>${impact.map(esc).join(", ")}</strong>. Each one writes a fresh cache entry on its next request, and pcomp check will ask for a re-lock.</div>`;
  } else if (b.usedBy.length) {
    banner = `<div class="banner info">Shared by ${b.usedBy.length} prompt${b.usedBy.length > 1 ? "s" : ""}. Fix it once here and every one of them inherits the fix.</div>`;
  }
  $("#impact").innerHTML = banner;
  const fs = state.preview.blockFindings || [];
  $("#block-findings").innerHTML = fs.length
    ? fs.map(findingHTML).join("")
    : `<div class="all-clear">✓ No problems in this block.</div>`;
  const tok = $("#tok-count");
  if (tok) tok.textContent = `~${estTokens(bodyOf(b))} tokens`;
  const save = $("#save-btn");
  if (save) {
    save.disabled = !isDirty(b.id);
    $("#revert-btn").disabled = !isDirty(b.id);
  }
}

function previewPanel() {
  const pr = currentPrompt();
  if (!pr) return "";
  const names = promptVars(pr);
  const vals = state.vars[pr.name] || {};
  let html = names.length
    ? `<div class="var-grid">${names
        .map((n) => `<div class="field" style="margin:0"><label>{{${esc(n)}}}</label><textarea data-var="${esc(n)}" placeholder="Sample value">${esc(vals[n] || "")}</textarea></div>`)
        .join("")}</div>`
    : "";
  if (state.preview.composeError) {
    return html + `<div class="banner err">${esc(state.preview.composeError)}</div>`;
  }
  const req = state.preview.request;
  if (!req) return html + `<div class="muted">Rendering…</div>`;
  if (state.preview.missing?.length) {
    html += `<div class="banner info">Fill in ${state.preview.missing.map((v) => `{{${esc(v)}}}`).join(", ")} to see the request exactly as sent.</div>`;
  }
  html += `<div class="editor-actions" style="margin-top:0"><button class="btn small" data-action="copy-json">Copy request JSON</button>
    <span class="hint">This is exactly what goes to client.messages.create()</span></div>`;
  req.system.forEach((s, i) => {
    const tier = (state.preview.systemTiers || [])[i] || "cached";
    html += `<div class="req-block"><div class="req-head"><span>system[${i}] · ${tier}</span>
      <span class="cache">cache_control: ${esc(JSON.stringify(s.cache_control))} ◆</span></div><pre>${esc(s.text)}</pre></div>`;
  });
  req.messages.forEach((m, i) => {
    const text = m.content.map((c) => c.text).join("");
    html += `<div class="req-block"><div class="req-head"><span>messages[${i}] · ${m.role} · per request</span><span>not cached</span></div><pre>${esc(text)}</pre></div>`;
  });
  const { system, messages, ...rest } = req;
  html += `<div class="req-block"><div class="req-head"><span>request settings</span></div><pre>${esc(JSON.stringify(rest, null, 2))}</pre></div>`;
  return html;
}

function problemsPanel() {
  const pr = currentPrompt();
  if (!pr) return "";
  const fs = [...findingsFor(pr.name)].sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "error" ? -1 : 1));
  return fs.length ? fs.map(findingHTML).join("") : `<div class="all-clear">✓ ${esc(pr.name)} has no problems.</div>`;
}

function findingHTML(f) {
  const where = f.block ? `${f.block}${f.line ? `:${f.line}` : ""}` : f.prompt || "";
  return `<div class="finding ${f.severity}" ${f.block ? `data-goto="${esc(f.block)}" data-line="${f.line || ""}"` : ""}>
    <div class="where">${esc(where)} · ${esc(f.rule)}</div>
    <div class="msg">${esc(f.message)}</div>
    <div class="fix">↳ ${esc(f.fix)}</div></div>`;
}

// ---------- actions ----------

function selectBlock(id, line) {
  state.block = id;
  state.tab = "block";
  renderLibrary();
  renderComposer();
  renderInspector();
  refreshPreview();
  if (line) {
    const ed = $("#editor");
    const lines = ed.value.split("\n");
    const start = lines.slice(0, line - 1).join("\n").length + (line > 1 ? 1 : 0);
    ed.focus();
    ed.setSelectionRange(start, start + (lines[line - 1] || "").length);
  }
}

async function savePrompt(patch) {
  state.project = await api("PUT", `/api/prompts/${encodeURIComponent(state.prompt)}`, patch);
  render();
  refreshPreview();
}

function insertByKind(blocks, id) {
  const kinds = state.project.kinds;
  const k = kinds.indexOf(blockById(id).kind);
  let at = blocks.length;
  for (let i = 0; i < blocks.length; i++) {
    const other = blockById(blocks[i]);
    if (other && kinds.indexOf(other.kind) > k) {
      at = i;
      break;
    }
  }
  const next = [...blocks];
  next.splice(at, 0, id);
  return next;
}

async function addBlock(id) {
  const pr = currentPrompt();
  if (!pr || pr.blocks.includes(id)) return;
  if (blockById(id).kind === "task" && pr.blocks.some((b) => blockById(b)?.kind === "task")) {
    // Swapping the task retargets the prompt without touching its cached prefix.
    await savePrompt({ blocks: [...pr.blocks.filter((b) => blockById(b)?.kind !== "task"), id] });
    toast("Swapped the task block. The cached prefix is unchanged.");
    return;
  }
  await savePrompt({ blocks: insertByKind(pr.blocks, id) });
  toast(`Added ${id} in the ${blockById(id).tier} tier`);
}

async function saveBlock() {
  const id = state.block;
  const d = state.drafts[id];
  if (!d) return;
  state.project = await api("PUT", `/api/blocks/${encodeURIComponent(id)}`, d);
  delete state.drafts[id];
  const used = blockById(id).usedBy;
  toast(used.length ? `Saved. ${used.length} prompt(s) inherit the change.` : "Saved.");
  render();
  refreshPreview();
}

// ---------- events ----------

document.addEventListener("click", async (e) => {
  const t = e.target.closest("[data-prompt],[data-block],[data-add],[data-remove],[data-move],[data-new-block],[data-action],[data-goto],.tab,#save-btn,#revert-btn,#lock-btn");
  if (!t) return;
  try {
    if (t.matches(".tab")) {
      state.tab = t.dataset.tab;
      renderInspector();
    } else if (t.dataset.add) {
      e.stopPropagation();
      await addBlock(t.dataset.add);
    } else if (t.dataset.remove) {
      e.stopPropagation();
      await savePrompt({ blocks: currentPrompt().blocks.filter((b) => b !== t.dataset.remove) });
    } else if (t.dataset.move) {
      e.stopPropagation();
      const blocks = [...currentPrompt().blocks];
      const kind = blockById(t.dataset.move).kind;
      const same = blocks.map((id, i) => [id, i]).filter(([id]) => blockById(id)?.kind === kind);
      const pos = same.findIndex(([id]) => id === t.dataset.move);
      const other = same[pos + Number(t.dataset.dir)];
      if (other) {
        const [a, b] = [same[pos][1], other[1]];
        [blocks[a], blocks[b]] = [blocks[b], blocks[a]];
        await savePrompt({ blocks });
      }
    } else if (t.dataset.newBlock) {
      const name = prompt(`Name for the new ${t.dataset.newBlock} block (it becomes ${t.dataset.newBlock}/<name>):`);
      if (!name) return;
      const id = `${t.dataset.newBlock}/${name.trim()}`;
      state.project = await api("POST", "/api/blocks", { id });
      if (state.prompt) await addBlock(id);
      selectBlock(id);
    } else if (t.dataset.goto) {
      selectBlock(t.dataset.goto, Number(t.dataset.line) || undefined);
    } else if (t.dataset.prompt) {
      e.preventDefault();
      state.prompt = t.dataset.prompt;
      localStorage.setItem("pb.prompt", state.prompt);
      render();
      refreshPreview();
    } else if (t.dataset.block) {
      selectBlock(t.dataset.block);
    } else if (t.id === "save-btn") {
      await saveBlock();
    } else if (t.id === "revert-btn") {
      delete state.drafts[state.block];
      renderInspector();
      renderLibrary();
      refreshPreview();
    } else if (t.id === "lock-btn") {
      state.project = await api("POST", "/api/lock");
      toast("Locked. Commit prompt-composer.lock.json with your change.");
      render();
    } else if (t.dataset.action === "new-prompt" || t.dataset.action === "retarget") {
      const from = t.dataset.action === "retarget" ? state.prompt : undefined;
      const name = prompt(from ? `Name for a new prompt that reuses ${from}'s stable blocks with a new task:` : "Name for the new prompt:");
      if (!name) return;
      state.project = await api("POST", "/api/prompts", { name: name.trim(), from });
      state.prompt = name.trim();
      localStorage.setItem("pb.prompt", state.prompt);
      selectBlock(`task/${state.prompt}`);
      render();
      toast(from ? `Created ${state.prompt}. It shares ${from}'s cached prefix.` : `Created ${state.prompt}`);
    } else if (t.dataset.action === "copy-json") {
      await navigator.clipboard.writeText(JSON.stringify(state.preview.request, null, 2));
      toast("Copied");
    }
  } catch (err) {
    toast(err.message);
  }
});

document.addEventListener("input", (e) => {
  const t = e.target;
  if (t.id === "search") {
    state.filter = t.value;
    renderLibrary();
  } else if (t.id === "editor" || t.id === "vars-input") {
    const b = blockById(state.block);
    const body = $("#editor").value;
    const varsField = $("#vars-input");
    const vars = varsField ? varsField.value.split(",").map((s) => s.trim()).filter(Boolean) : b.vars;
    if (body === b.body && vars.join() === b.vars.join()) delete state.drafts[b.id];
    else state.drafts[b.id] = { body, vars };
    renderBlockSidebar();
    renderComposer();
    schedulePreview();
  } else if (t.dataset.var) {
    const pr = state.prompt;
    state.vars[pr] = { ...(state.vars[pr] || {}), [t.dataset.var]: t.value };
    localStorage.setItem("pb.vars", JSON.stringify(state.vars));
    clearTimeout(previewTimer);
    previewTimer = setTimeout(async () => {
      const focused = document.activeElement?.dataset?.var;
      await refreshPreview();
      if (focused) {
        const el = document.querySelector(`[data-var="${focused}"]`);
        el?.focus();
        el?.setSelectionRange(el.value.length, el.value.length);
      }
    }, 300);
  }
});

document.addEventListener("change", (e) => {
  if (e.target.id === "add-select" && e.target.value) addBlock(e.target.value).catch((err) => toast(err.message));
});

document.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === "s") {
    e.preventDefault();
    saveBlock().catch((err) => toast(err.message));
  }
});

// Pick up edits made outside the studio (an editor, git checkout) when the tab regains focus.
window.addEventListener("focus", () => {
  if (!Object.keys(state.drafts).length) load().catch(() => {});
});

load().catch((err) => {
  document.body.innerHTML = `<div class="banner err" style="margin:20px">${esc(err.message)}</div>`;
});
