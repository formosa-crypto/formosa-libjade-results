// formosa-libjade results dashboard: timeline, commit and compare views over
// index.json (built by tools/build_index.py) and the per-commit result files.
//
// Routes (all in the URL fragment, so every view is a shareable link):
//   #/  or  #/results/<sha>  one commit's results (latest by default; ?zoom=dir/sub)
//   #/trends                 timelines             (?scheme=ML-KEM-768)
//   #/compare/<a>..<b>       b against a           (?zoom=dir/sub)
//   #/compare/<b>            b against the commit recorded just before it
//                            (for a PR run, against its merge base on main)
//   #/checks  or  #/checks/<sha>  one commit's checks and proofs (latest by default), and the
//                                 history of the checks
//   #/prs                    pull requests with recorded results
//   #/pr/<number>            a PR run (checks; bench, proofs against its merge base) (?run=<sha>)
// (#/commit/<sha> is kept as an alias of #/results/<sha>.)
// Commit ids may be abbreviated. In compare links, a PR run is written
// pr<number>:<sha>, or pr<number> for the PR's latest run.

import { el, short, day, dur, minutes, bytes, kb, kbTick, cycles, kcycles, kround, delta, deltaEl } from "./util.js";
import { lineChart, legend, barsH } from "./chart.js";
import { sunburst } from "./sunburst.js";

const REPO = "https://github.com/formosa-crypto/formosa-libjade";
const view = document.getElementById("view");

// Noise thresholds. Proof times come from a single run each, so a change
// must be both large and relative; bench changes must clear the measured
// spread (quartiles of the passes must not overlap) and a floor.
const NOISE = {
  proofsTotal: 0.03,                  // total time: >= 3%
  proofsDir: { pct: 0.05, abs: 10 },  // per directory: >= 5% and >= 10 s
  proofsFile: { pct: 0.10, abs: 2 },  // per file: >= 10% and >= 2 s
  memory: { pct: 0.10, abs: 100e6 },  // peak memory (run, file): >= 10% and >= 100 MB
  bench: 0.005,                       // bench: quartiles apart and >= 0.5%
};

// Fixed categorical slot per entity (never by rank).
const BACKEND_SLOT = { "jasmin": 1, "mlkem-native": 2, "mldsa-native": 2,
                       "pqcrystals": 3, "pqcrystals-ref": 4 };
const backendColor = b => `var(--s${BACKEND_SLOT[b] || 5})`;
const BACKEND_ORDER = ["jasmin", "mlkem-native", "mldsa-native", "pqcrystals", "pqcrystals-ref"];
const byBackend = (a, b) => (BACKEND_ORDER.indexOf(a) + 1 || 99) - (BACKEND_ORDER.indexOf(b) + 1 || 99) || a.localeCompare(b);
const OPS = { KEM: ["keypair", "encaps", "decaps"], SIG: ["keygen", "sign", "verify"] };
// Schemes grouped by family (ML-KEM, then ML-DSA), then by parameter set.
const FAMILY = ["ML-KEM", "ML-DSA"];
function bySchemeOrder(a, b) {
  const fam = s => { const i = FAMILY.findIndex(f => s.startsWith(f + "-")); return i < 0 ? FAMILY.length : i; };
  const num = s => parseInt(s.replace(/^.*-/, ""), 10) || 0;
  return fam(a) - fam(b) || num(a) - num(b) || a.localeCompare(b);
}

let INDEX = null, COMMITS = [], POS = new Map();
let RUNS = [], ENTRIES = [];     // PR runs (each with its `pr`); main commits and PR runs, oldest first
const cache = new Map();
const benchHidden = new Map();   // runner -> Set of hidden backends
// Generated manifests (index.json, series/, pr/) change on every deploy and
// Pages lets browsers cache everything for 10 minutes: revalidate them
// (a conditional request, cheap when unchanged). Result files under data/
// never change once written, so the normal cache is right for them.
const fetchJSON = url => {
  if (!cache.has(url)) {
    const fresh = !url.startsWith("data/");
    cache.set(url, fetch(url, fresh ? { cache: "no-cache" } : {})
      .then(r => r.ok ? r.json() : Promise.reject(new Error(`${url}: ${r.status}`))));
  }
  return cache.get(url);
};
const proofsFile = sha => fetchJSON(`data/proofs/${sha}.json`);
const benchFile = (runner, sha) => fetchJSON(`data/bench/${runner}/${sha}.json`);
const prBenchFile = (n, runner, sha) => fetchJSON(`data/pr/${n}/bench/${runner}/${sha}.json`);
const prProofsFile = (n, sha) => fetchJSON(`data/pr/${n}/proofs/${sha}.json`);
// a main commit or a PR run: its result files and its id in compare links
const isRun = c => c.pr != null;
const benchOf = (c, runner) => isRun(c) ? prBenchFile(c.pr, runner, c.commit) : benchFile(runner, c.commit);
const proofsOf = c => isRun(c) ? prProofsFile(c.pr, c.commit) : proofsFile(c.commit);
const ref = c => isRun(c) ? `pr${c.pr}:${c.commit}` : c.commit;
// GitHub deletes a run's logs after LOG_DAYS (the repo's retention): link a
// run only while it has them. The records keep what the pages show.
const LOG_DAYS = 90;
const runAlive = date => !!date && Date.now() - Date.parse(date) < LOG_DAYS * 864e5;
const checksFile = sha => fetchJSON(`data/checks/${sha}.json`);
const prChecksFile = (n, sha) => fetchJSON(`data/pr/${n}/checks/${sha}.json`);
const proofsSeries = () => fetchJSON("series/proofs.json");
const checksSeries = () => fetchJSON("series/checks.json");
const benchSeries = runner => fetchJSON(`series/bench-${runner}.json`);
// a bench result file -> { "scheme|backend|operation": [median, p25, p75,
// stack bytes, heap allocations] }; the last two are null before the bench
// measured them (the stack is exact: the same inputs give the same frames)
const toM = d => Object.fromEntries((d.results || []).map(r =>
  [`${r.scheme}|${r.backend}|${r.operation}`,
   [r.median, r.p25 ?? r.median, r.p75 ?? r.median, r.stack_bytes ?? null, r.heap_allocs ?? null]]));
const hasStack = m => Object.values(m).some(v => v[3] != null);
const STACK_WORDS = ["less stack", "more stack"];

function resolve(id) {
  if (!id) return null;
  const hits = COMMITS.filter(c => c.commit.startsWith(id.toLowerCase()));
  return hits.length === 1 ? hits[0] : null;
}
// a main commit or a PR run from its id in a compare link (see ref); a bare
// hash that is not on main may name a single PR run
function resolveRef(id) {
  const m = /^pr(\d+)(?::([0-9a-f]+))?$/i.exec(id || "");
  if (!m) {
    if (!id || resolve(id) || COMMITS.some(c => c.commit.startsWith(id.toLowerCase()))) return resolve(id);
    const runs = RUNS.filter(r => r.commit.startsWith(id.toLowerCase()));
    return runs.length === 1 ? runs[0] : null;
  }
  const runs = RUNS.filter(r => r.pr === +m[1] && (!m[2] || r.commit.startsWith(m[2].toLowerCase())));
  return m[2] ? (runs.length === 1 ? runs[0] : null) : runs[runs.length - 1] || null;
}
// the previous and next entries of the same series: main, or the same PR's runs
function stepsOf(c) {
  if (!isRun(c)) return { prev: prevOf(c), next: nextOf(c) };
  const runs = RUNS.filter(r => r.pr === c.pr), i = runs.indexOf(c);
  return { prev: runs[i - 1] || null, next: runs[i + 1] || null };
}
// A for a PR run, for one kind of result: the merge base's main record, else
// the merge base's PR run (a stacked PR's base PR), else the closest earlier
// main commit that has one (approx)
function baseOf(run, has) {
  const exact = COMMITS.find(c => c.commit === run.merge_base && has(c))
             || RUNS.find(r => r.commit === run.merge_base && has(r));
  if (exact || !run.merge_base_date) return { base: exact, approx: false };
  const t = Date.parse(run.merge_base_date);   // dates come with different offsets
  const earlier = COMMITS.filter(c => has(c) && Date.parse(c.commit_date || "") <= t);
  return { base: earlier[earlier.length - 1], approx: earlier.length > 0 };
}
const prevOf = (c, has) => { for (let i = POS.get(c.commit) - 1; i >= 0; i--) if (!has || has(COMMITS[i])) return COMMITS[i]; return null; };
const nextOf = (c, has) => { for (let i = POS.get(c.commit) + 1; i < COMMITS.length; i++) if (!has || has(COMMITS[i])) return COMMITS[i]; return null; };
const when = c => isRun(c) ? c.date : c.commit_date;
const tag = c => isRun(c) ? `#${c.pr} ${short(c.commit)}` : short(c.commit);
const label = c => `${tag(c)} · ${day(when(c))} · ${c.subject || ""}`;
// the kinds of results an entry has, for the pickers
const kinds = c => [Object.keys(c.bench || {}).length ? "bench" : null, c.proofs ? "proofs" : null,
                    c.checks ? "checks" : null]
  .filter(Boolean).join(" + ");
// a main record copied from the run of the merged PR (same tree)
const fromPr = r => r?.from_pr ? ` (PR #${r.from_pr.number} run, ${short(r.from_pr.commit)})` : "";
const xTitle = x => COMMITS[x] ? label(COMMITS[x]) : "";

// environment fingerprints: a change draws a marker and a compare notice
const proofsEnv = c => c.proofs && {
  arch: c.proofs.machine?.arch, cpus: c.proofs.machine?.cpus, jobs: c.proofs.machine?.jobs,
  easycrypt: c.proofs.tools?.easycrypt, z3: c.proofs.tools?.z3, cvc5: c.proofs.tools?.cvc5 };
const benchEnv = (c, r) => c.bench?.[r] && { ...c.bench[r].env, reps: c.bench[r].reps, iters: c.bench[r].iters };
function envDiff(a, b) {
  if (!a || !b) return [];
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()
    .filter(k => String(a[k] ?? "") !== String(b[k] ?? ""))
    .map(k => ({ key: k, a: a[k] ?? "—", b: b[k] ?? "—" }));
}
function envMarks(has, env) {
  const marks = [];
  let prev = null;
  COMMITS.forEach((c, i) => {
    if (!has(c)) return;
    const e = env(c);
    if (prev && envDiff(prev, e).length) marks.push({ x: i });
    prev = e;
  });
  return marks;
}

function parseHash() {
  const h = decodeURIComponent(location.hash.replace(/^#\/?/, ""));
  const [path, q] = h.split("?");
  const params = new URLSearchParams(q || "");
  return { parts: path.split("/").filter(Boolean), params };
}
function setParam(k, v) {
  const { parts, params } = parseHash();
  if (v) params.set(k, v); else params.delete(k);
  const qs = params.toString();
  history.replaceState(null, "", `#/${parts.join("/")}${qs ? "?" + qs : ""}`);
}
const go = hash => { location.hash = hash; };

function nav(active) {
  for (const a of document.querySelectorAll("header nav a"))
    a.classList.toggle("on", a.dataset.v === active);
}

// Commit picker: shows the current commit; opens a search over `items`
// (hash prefix, subject words, date, #PR; all terms must match), newest
// first, a bounded list so the history can grow without limit.
function commitPicker(cur, onPick, aria, items = COMMITS) {
  const box = el("div", { class: "cpick" });
  const btn = el("button", { class: "cur", "aria-haspopup": "listbox", "aria-label": aria,
                             "aria-expanded": "false", text: label(cur) });
  const panel = el("div", { class: "panel", hidden: "" });
  const q = el("input", { type: "search", placeholder: items === COMMITS ? "Search hash, subject or date (e.g. ntt 2026-10)"
                                                     : "Search hash, subject, date or #PR (e.g. #51, ntt 2026-10)",
                          "aria-label": `${aria}: search`, autocomplete: "off", spellcheck: "false" });
  const list = el("div", { class: "list", role: "listbox" });
  const more = el("div", { class: "more" });
  panel.append(q, list, more);
  box.append(btn, panel);
  const SHOW = 30, RECENT = 20;
  let hits = [], active = 0;
  const hay = c => `${c.commit} ${day(when(c))} ${c.subject || ""}${isRun(c) ? ` #${c.pr} ${c.title || ""}` : ""}`.toLowerCase();
  const refresh = () => {
    const terms = q.value.toLowerCase().split(/\s+/).filter(Boolean);
    const all = items.slice().reverse().filter(c => terms.every(t => hay(c).includes(t)));
    hits = all.slice(0, terms.length ? SHOW : RECENT);
    active = Math.max(0, hits.indexOf(cur));
    list.replaceChildren(...hits.map((c, i) => {
      const it = el("div", { class: "it" + (i === active ? " on" : "") + (c === cur ? " sel" : ""),
                             role: "option", "aria-selected": String(c === cur) },
        el("span", { class: "mono", text: tag(c) }), el("span", { class: "muted", text: day(when(c)) }),
        el("span", { class: "subj", text: c.subject || "" }), el("span", { class: "muted", text: kinds(c) }));
      it.addEventListener("pointerdown", ev => { ev.preventDefault(); pick(c); });
      return it;
    }));
    const rest = all.length - hits.length;
    more.textContent = !all.length ? "No match." : rest > 0
      ? `${rest} more ${terms.length ? "matches: refine the search" : "older commits: search to find them"}` : "";
  };
  const mark = () => [...list.children].forEach((e, i) => {
    e.classList.toggle("on", i === active);
    if (i === active) e.scrollIntoView({ block: "nearest" });
  });
  const open = () => {
    panel.hidden = false; btn.setAttribute("aria-expanded", "true");
    q.value = ""; refresh(); q.focus();
    setTimeout(() => document.addEventListener("pointerdown", outside), 0);
  };
  const close = () => {
    panel.hidden = true; btn.setAttribute("aria-expanded", "false");
    document.removeEventListener("pointerdown", outside);
  };
  const outside = ev => { if (!box.contains(ev.target)) close(); };
  const pick = c => { close(); if (c && c !== cur) onPick(c); };
  btn.addEventListener("click", () => panel.hidden ? open() : close());
  q.addEventListener("input", refresh);
  q.addEventListener("keydown", ev => {
    if (ev.key === "ArrowDown") active = Math.min(hits.length - 1, active + 1);
    else if (ev.key === "ArrowUp") active = Math.max(0, active - 1);
    else if (ev.key === "Enter") return pick(hits[active]);
    else if (ev.key === "Escape") { close(); return btn.focus(); }
    else return;
    ev.preventDefault(); mark();
  });
  return box;
}

// ---------------------------------------------------------------- timeline
// Trends window: the last N recorded commits (?range=30|100|300|all).
const RANGES = [30, 100, 300];
const DEFAULT_RANGE = 100;
function rangeStart(params) {
  const r = params.get("range");
  if (r === "all") return 0;
  const n = RANGES.includes(+r) ? +r : DEFAULT_RANGE;
  return Math.max(0, COMMITS.length - n);
}

function rangeBar(params) {
  const cur = params.get("range") === "all" ? "all"
            : RANGES.includes(+params.get("range")) ? params.get("range") : String(DEFAULT_RANGE);
  const opts = RANGES.filter(n => n < COMMITS.length).map(String).concat("all");
  const bar = el("div", { class: "row card", style: "padding:10px 14px" },
                 el("span", { class: "muted", text: "Commits shown:" }));
  for (const o of opts) {
    const on = o === cur || (o === "all" && +cur >= COMMITS.length);
    const b = el("button", { class: on ? "on" : "", "aria-pressed": String(on),
                             text: o === "all" ? `all ${COMMITS.length}` : `last ${o}` });
    b.addEventListener("click", () => {
      setParam("range", o);
      const y = scrollY;               // keep the reader's place
      timeline(parseHash().params).then(() => scrollTo(0, y));
    });
    bar.append(b);
  }
  return bar;
}

async function timeline(params) {
  nav("trends");
  if (!COMMITS.length) return emptyView("trends");
  // the trends' values live in the series files, loaded with this tab only
  let ps = null, bs = {};
  try {
    const hasProofs = COMMITS.some(c => c.proofs);
    [ps, ...bs] = await Promise.all([hasProofs ? proofsSeries() : null,
                                     ...INDEX.bench_runners.map(r => benchSeries(r))]);
    bs = Object.fromEntries(INDEX.bench_runners.map((r, i) => [r, bs[i]]));
  } catch (e) { view.replaceChildren(el("div", { class: "card empty", text: `Cannot load the trends: ${e}` })); return; }
  view.replaceChildren();
  if (COMMITS.length > RANGES[0]) view.append(rangeBar(params));
  const start = rangeStart(params);

  for (const runner of INDEX.bench_runners) view.append(benchCard(runner, params, start, bs[runner]));

  // proofs
  const pc = COMMITS.map((c, i) => [c, i]).filter(([c, i]) => c.proofs && i >= start);
  const card = el("div", { class: "card" });
  view.append(card);
  card.append(el("h2", { text: "Proof checking" }),
              el("p", { class: "sub", text: "Cumulative EasyCrypt checking time per commit (sum over files, minutes). " +
                "Dashed lines mark a change of machine or tool versions. Click a commit to compare it with the previous one." }));
  if (!pc.length) card.append(el("div", { class: "empty", text: "No proof timings yet." }));
  else {
    const marks = envMarks(c => c.proofs, proofsEnv);
    const pick = x => go(`#/compare/${COMMITS[x].commit}`);
    const common = { xLabel: x => short(COMMITS[x].commit), xTitle, envMarks: marks, onPick: pick };
    const pair = el("div", { class: "grid2" });
    const left = el("div"), right = el("div");
    pair.append(left, right);
    card.append(pair);
    left.append(el("h3", { text: "Total", style: "margin-top:4px" }));
    lineChart(left, [{ key: "total", label: "total", color: "var(--s1)",
      points: pc.map(([c, i]) => ({ x: i, y: c.proofs.total_seconds / 60 })) }],
      { ...common, yFormat: v => `${+v.toFixed(1)} min`, height: 170, aria: "total proof-checking time per commit" });
    const at = new Map(ps.commits.map((sha, k) => [sha, k]));
    const group = (c, d) => ps.groups[d]?.[at.get(c.commit)] ?? null;
    const dirs = Object.keys(ps.groups).filter(d => pc.some(([c]) => group(c, d) != null)).sort();
    const series = dirs.map((d, k) => ({ key: d, label: d, color: `var(--s${k % 8 + 1})`,
      points: pc.filter(([c]) => group(c, d) != null).map(([c, i]) => ({ x: i, y: group(c, d) / 60 })) }));
    right.append(el("h3", { text: "By top-level directory", style: "margin-top:4px" }));
    const host = el("div");
    let chart;
    legend(right, series, () => chart.redraw());
    right.append(host);
    chart = lineChart(host, series, { ...common, yFormat: v => `${+v.toFixed(1)} min`, endLabels: true,
                                      height: 170, aria: "proof-checking time per directory per commit" });
    const pm = pc.filter(([c]) => c.proofs.memory?.peak_total);
    if (pm.length) {
      card.append(el("h3", { text: "Peak memory of the run" }),
        el("p", { class: "sub", text: "All the processes of the proof-checking job (EasyCrypt and its provers, " +
          "every parallel job), sampled every second." }));
      lineChart(card, [{ key: "peak", label: "peak", color: "var(--s7)",
        points: pm.map(([c, i]) => ({ x: i, y: c.proofs.memory.peak_total })) }],
        { ...common, yFormat: bytes, height: 150, aria: "peak memory of the proof-checking run per commit" });
    }
    const tb = el("tbody");
    for (const [c] of pc.slice().reverse()) {
      tb.append(el("tr", {}, el("td", {}, el("a", { href: `#/results/${c.commit}`, class: "mono", text: short(c.commit) })),
        el("td", { text: day(c.commit_date) }), el("td", { class: "num", text: minutes(c.proofs.total_seconds) }),
        ...dirs.map(d => el("td", { class: "num", text: group(c, d) != null ? minutes(group(c, d)) : "" }))));
    }
    card.append(el("details", {}, el("summary", { text: "Table view (minutes)" }),
      el("div", { class: "tw" }, el("table", {}, el("thead", {}, el("tr", {},
        el("th", { text: "commit" }), el("th", { text: "date" }), el("th", { class: "num", text: "total" }),
        ...dirs.map(d => el("th", { class: "num", text: d })))), tb))));
  }
}

function benchCard(runner, params, start, series) {
  const at = new Map(series.commits.map((sha, k) => [sha, k]));
  const val = (c, key) => series.m[key]?.[at.get(c.commit)] ?? null;
  const bc = COMMITS.map((c, i) => [c, i]).filter(([c, i]) => c.bench?.[runner] && at.has(c.commit) && i >= start);
  const card = el("div", { class: "card" });
  card.append(el("h2", { text: `Benchmarks · ${runner}` }),
              el("p", { class: "sub", text: "Median cycles per operation (median over the passes); the band spans the " +
                "passes' quartiles. Then the stack of each operation, where the bench measured it. " +
                "Click a legend entry to hide a backend; click a commit to compare it with the previous one." }));
  if (!bc.length) { card.append(el("div", { class: "empty", text: "No benchmarks yet." })); return card; }
  const keys = new Set(Object.keys(series.m).filter(k => bc.some(([c]) => val(c, k))));
  const schemes = [...new Set([...keys].map(k => k.split("|")[0]))].sort(bySchemeOrder);
  const withJasmin = schemes.filter(s => keys.has(`${s}|jasmin|keypair`) || keys.has(`${s}|jasmin|keygen`));
  const scheme = schemes.includes(params.get("scheme")) ? params.get("scheme") : (withJasmin[0] || schemes[0]);
  const bar = el("div", { class: "row", style: "margin-bottom:6px" });
  for (const s of schemes) {
    const b = el("button", { class: s === scheme ? "on" : "", text: s, "aria-pressed": String(s === scheme) });
    // rebuild this card only: re-rendering the page would scroll to the top
    b.addEventListener("click", () => { setParam("scheme", s); card.replaceWith(benchCard(runner, parseHash().params, start, series)); });
    bar.append(b);
  }
  card.append(bar);
  const backends = [...new Set([...keys].filter(k => k.startsWith(scheme + "|")).map(k => k.split("|")[1]))].sort(byBackend);
  const ops = [...new Set([...keys].filter(k => k.startsWith(scheme + "|")).map(k => k.split("|")[2]))];
  const opOrder = (ops.includes("keypair") ? OPS.KEM : OPS.SIG).filter(o => ops.includes(o));
  // hidden backends persist across scheme switches (pqcrystals-ref off by default)
  if (!benchHidden.has(runner)) benchHidden.set(runner, new Set(["pqcrystals-ref"]));
  const hid = benchHidden.get(runner);
  const shared = backends.map(b => {
    const ser = { key: b, label: b, color: backendColor(b) };
    Object.defineProperty(ser, "hidden", { get: () => hid.has(b),
      set: v => { if (v) hid.add(b); else hid.delete(b); } });
    return ser;
  });
  const marks = envMarks(c => c.bench?.[runner], c => benchEnv(c, runner));
  const charts = [];
  legend(card, shared, () => charts.forEach(ch => ch.redraw()));
  const grid = el("div", { class: "grid3" });
  card.append(grid);
  for (const op of opOrder) {
    const cell = el("div");
    grid.append(cell);
    cell.append(el("h3", { text: op, style: "margin-top:4px" }));
    const series = shared.map(s => {
      const key = `${scheme}|${s.key}|${op}`;
      const ser = { key: s.key, label: s.label, color: s.color, points: bc.filter(([c]) => val(c, key))
        .map(([c, i]) => { const [m, lo, hi] = val(c, key); return { x: i, y: m, lo, hi }; }) };
      Object.defineProperty(ser, "hidden", { get: () => s.hidden });
      return ser;
    });
    charts.push(lineChart(cell, series, { xLabel: x => short(COMMITS[x].commit), xTitle, envMarks: marks,
      yFormat: kcycles, height: 190, onPick: x => go(`#/compare/${COMMITS[x].commit}`),
      aria: `${scheme} ${op} cycles per commit` }));
  }
  // the stack, once some commit of the window has it
  const stackOf = (c, key) => val(c, key)?.[3] ?? null;
  const withStack = opOrder.some(op => backends.some(b => bc.some(([c]) => stackOf(c, `${scheme}|${b}|${op}`) != null)));
  if (withStack) {
    card.append(el("h3", { text: "Stack", style: "margin-top:10px" }));
    const sgrid = el("div", { class: "grid3" });
    card.append(sgrid);
    for (const op of opOrder) {
      const cell = el("div");
      sgrid.append(cell);
      cell.append(el("h3", { text: op, style: "margin-top:4px" }));
      const series = shared.map(s => {
        const key = `${scheme}|${s.key}|${op}`;
        const ser = { key: s.key, label: s.label, color: s.color, points: bc.filter(([c]) => stackOf(c, key) != null)
          .map(([c, i]) => ({ x: i, y: stackOf(c, key) })) };
        Object.defineProperty(ser, "hidden", { get: () => s.hidden });
        return ser;
      });
      charts.push(lineChart(cell, series, { xLabel: x => short(COMMITS[x].commit), xTitle, envMarks: marks,
        yFormat: kb, height: 150, onPick: x => go(`#/compare/${COMMITS[x].commit}`),
        aria: `${scheme} ${op} stack per commit` }));
    }
  }
  const last = bc[bc.length - 1][0];
  const lastStack = withStack && opOrder.some(op => backends.some(b => stackOf(last, `${scheme}|${b}|${op}`) != null));
  const tb = el("tbody");
  for (const b of backends) tb.append(el("tr", {}, el("td", { text: b }),
    ...opOrder.map(op => { const v = val(last, `${scheme}|${b}|${op}`); return el("td", { class: "num", text: v ? cycles(v[0]) : "" }); }),
    ...(lastStack ? opOrder.map(op => { const s = stackOf(last, `${scheme}|${b}|${op}`); return el("td", { class: "num", text: s != null ? cycles(s) : "" }); }) : [])));
  card.append(el("details", {}, el("summary", { text: `Table view: ${scheme} at the latest commit (${short(last.commit)})` }),
    el("div", { class: "tw" }, el("table", {}, el("thead", {}, el("tr", {}, el("th", { text: "backend" }),
      ...opOrder.map(o => el("th", { class: "num", text: `${o} cycles` })),
      ...(lastStack ? opOrder.map(o => el("th", { class: "num", text: `${o} stack` })) : []))), tb))));
  return card;
}

// ---------------------------------------------------------------- commit
async function commitView(c, params) {
  nav("results");
  view.replaceChildren();
  const head = el("div", { class: "card" });
  view.append(head);
  head.append(el("h2", { text: c.subject || short(c.commit) }),
    el("p", { class: "sub" }, el("span", { class: "mono", text: c.commit }), ` · ${day(c.commit_date)} · `,
       el("a", { href: `${REPO}/commit/${c.commit}`, text: "commit" }),
       c.proofs?.run_id && runAlive(c.proofs.date) ? " · " : null,
       c.proofs?.run_id && runAlive(c.proofs.date) ? el("a", { href: `${REPO}/actions/runs/${c.proofs.run_id}`, text: "proofs run" + fromPr(c.proofs) }) : null));
  const bar = el("div", { class: "row" });
  const cp = commitPicker(c, x => go(`#/results/${x.commit}`), "commit");
  cp.style.flex = "1 1 320px";
  bar.append(cp);
  const p = prevOf(c), n = nextOf(c);
  const bp = el("button", { text: "◀ older" }); bp.disabled = !p; bp.addEventListener("click", () => go(`#/results/${p.commit}`));
  const bn = el("button", { text: "newer ▶" }); bn.disabled = !n; bn.addEventListener("click", () => go(`#/results/${n.commit}`));
  const bc = el("button", { text: "compare with previous" }); bc.disabled = !p; bc.addEventListener("click", () => go(`#/compare/${c.commit}`));
  bar.append(bp, bn, bc);
  head.append(bar);

  const missing = (title, what) => view.append(el("div", { class: "card" }, el("h2", { text: title }),
    el("div", { class: "empty", text: `No ${what} recorded for this commit: its CI run may still be in ` +
      "progress, may have failed, or did not run for this commit." })));
  if (!c.checks) missing("Checks", "checks");
  else view.append(el("div", { class: "card" }, el("h2", { text: "Checks" }),
    el("p", { class: "sub", style: "margin:0" }, checksLine(c.checks), " · ", el("a", { href: `#/checks/${c.commit}`, text: "details" }))));
  for (const runner of INDEX.bench_runners) {
    const b = c.bench?.[runner];
    if (!b) { missing(`Benchmarks · ${runner}`, "benchmarks"); continue; }
    const card = el("div", { class: "card" });
    view.append(card);
    card.append(el("h2", { text: `Benchmarks · ${runner}` }),
      el("p", { class: "sub", text: `Median cycles, ${b.reps || 1} passes × ${b.iters || "?"} iterations${fromPr(b)}; ± half the passes' interquartile range. ` +
        "Stack: the bytes below the stack pointer that the operation writes, measured on a painted stack. " +
        Object.entries(b.env || {}).map(([k, v]) => `${k}: ${v}`).join(" · ") }));
    const host = el("div");
    card.append(host);
    try { host.append(benchBars(runner, toM(await benchFile(runner, c.commit)))); }
    catch (e) { host.append(el("div", { class: "empty", text: String(e) })); }
  }
  if (!c.proofs) missing("Proof checking", "proof timings");
  else {
    const card = el("div", { class: "card" });
    view.append(card);
    const m = c.proofs.machine || {}, t = c.proofs.tools || {}, mem = c.proofs.memory;
    card.append(el("h2", { text: "Proof checking" }),
      el("p", { class: "sub", text: `${c.proofs.files} files · ${dur(c.proofs.total_seconds)} cumulative · ` +
        (mem ? `peak memory ${bytes(mem.peak_total)}, largest file ${bytes(c.proofs.max_file_maxrss || 0)} · ` : "") +
        `${m.arch || "?"}, ${m.cpus || "?"} CPUs, ${m.jobs || "?"} jobs · EasyCrypt ${short(t.easycrypt || "?")} · ${t.z3 || ""} · ${t.cvc5 || ""}` }));
    const host = el("div");
    card.append(host);
    try {
      const d = await proofsFile(c.commit);
      // time or peak memory (?sb=memory), when the run has the memory of its files
      const draw = () => {
        host.replaceChildren();
        sunburst(host, d.files, { zoom: parseHash().params.get("zoom"), onZoom: z => setParam("zoom", z),
                                  memory: parseHash().params.get("sb") === "memory" });
      };
      if (d.files.some(f => f.maxrss != null)) {
        const bar = el("div", { class: "row", style: "margin:4px 0 2px" }, el("span", { class: "muted", text: "Arc size:" }));
        const btns = [["time", "time"], ["memory", "peak memory"]].map(([k, t]) => {
          const b = el("button", { text: t });
          b.addEventListener("click", () => { setParam("sb", k === "memory" ? "memory" : ""); mark(); draw(); });
          return [k, b];
        });
        const mark = () => btns.forEach(([k, b]) => {
          const on = (parseHash().params.get("sb") === "memory") === (k === "memory");
          b.classList.toggle("on", on); b.setAttribute("aria-pressed", String(on));
        });
        bar.append(...btns.map(([, b]) => b), el("span", { class: "muted", style: "font-size:12px",
          text: "Peaks do not add up: a directory shows its largest file." }));
        host.before(bar);
        mark();
      }
      draw();
      const rss = f => f.maxrss != null ? bytes(f.maxrss) : "—";
      const rows = d.files.slice().sort((a, b) => b.seconds - a.seconds);
      card.append(fileTable(rows.map(f => [f.path, dur(f.seconds), `${(100 * f.seconds / c.proofs.total_seconds).toFixed(2)}%`, rss(f)]),
                            ["file", "time", "share", "peak memory"], "All files as a table"));
      if (d.files.some(f => f.maxrss != null)) {
        const byMem = d.files.filter(f => f.maxrss != null).sort((a, b) => b.maxrss - a.maxrss);
        card.append(fileTable(byMem.map(f => [f.path, rss(f), dur(f.seconds)]), ["file", "peak memory", "time"],
                              "Files by peak memory (the largest process: EasyCrypt or one of its provers)"));
      }
      if (d.meta?.memory?.series?.length) card.append(runMemory(d.meta.memory, d.meta.machine?.jobs));
    } catch (e) { host.append(el("div", { class: "empty", text: String(e) })); }
  }
}

// a run's memory over time: all processes, EasyCrypt, the provers
function runMemory(mem, jobs) {
  const wrap = el("div");
  wrap.append(el("h3", { text: "Memory during the run" }),
    el("p", { class: "sub", text: `Resident memory of the proof-checking job, sampled every ${mem.interval || 1} s ` +
      `(each point the maximum of its span): peak ${bytes(mem.peak_total)}, ` +
      `of which EasyCrypt ${bytes(mem.peak_easycrypt)} and the provers ${bytes(mem.peak_provers)} at their own peaks` +
      (jobs ? `, with ${jobs} files checked in parallel.` : ".") }));
  const at = i => mem.series.map(p => ({ x: p[0], y: p[i] }));
  const series = [{ key: "total", label: "all processes", color: "var(--s7)", points: at(1) },
                  { key: "easycrypt", label: "EasyCrypt", color: "var(--s1)", points: at(2) },
                  { key: "provers", label: "provers", color: "var(--s2)", points: at(3) }];
  const host = el("div");
  let chart;
  legend(wrap, series, () => chart.redraw());
  wrap.append(host);
  chart = lineChart(host, series, { xLabel: x => `${Math.round(x / 60)} min`, xTitle: x => `${dur(x)} into the run`,
                                    yFormat: bytes, height: 170, aria: "memory of the proof-checking run over time" });
  return wrap;
}

function fileTable(rows, head, summary, limit) {
  const tb = el("tbody");
  const shown = limit ? rows.slice(0, limit) : rows;
  // a row's node cells may also appear in another table: insert copies
  for (const r of shown) tb.append(el("tr", {}, ...r.map((v, i) => v instanceof Node ? el("td", { class: "num" }, v.cloneNode(true))
    : el("td", { class: i ? "num" : "mono", text: v }))));
  const tbl = el("div", { class: "tw" }, el("table", {}, el("thead", {}, el("tr", {},
    ...head.map((h, i) => el("th", { class: i ? "num" : "", text: h })))), tb));
  if (!summary) return tbl;
  return el("details", {}, el("summary", { text: summary }), tbl);
}

// bench tables per scheme; with `base`, a comparison (base -> m)
// The tables of a scheme: the cycles, then the stack when B has it. A stack
// change is exact (no noise): any difference gets a verdict; a backend that
// allocates on the heap says how many times.
function benchTables(m, base, { schemes: only = null, heading = true } = {}) {
  const wrap = el("div");
  const schemes = only || [...new Set(Object.keys(m).map(k => k.split("|")[0]))].sort(bySchemeOrder);
  const table = (ops, rows, what) => el("div", { class: "tw" }, el("table", {}, el("thead", {}, el("tr", {},
    el("th", { text: what }), ...ops.map(o => el("th", { class: "num", text: o })))), el("tbody", {}, ...rows)));
  for (const s of schemes) {
    const ks = Object.keys(m).filter(k => k.startsWith(s + "|"));
    const backends = [...new Set(ks.map(k => k.split("|")[1]))].sort(byBackend);
    const ops0 = [...new Set(ks.map(k => k.split("|")[2]))];
    const ops = (ops0.includes("keypair") ? OPS.KEM : OPS.SIG).filter(o => ops0.includes(o));
    const rows = [], srows = [];
    for (const b of backends) {
      const cells = [], scells = [];
      for (const op of ops) {
        const v = m[`${s}|${b}|${op}`];
        if (!v) { cells.push(el("td")); scells.push(el("td")); continue; }
        const heap = v[4] > 0 ? ` (${v[4]} mallocs)` : "";
        const a = base?.[`${s}|${b}|${op}`];
        if (!base) {
          const half = v[0] ? (v[2] - v[1]) / 2 / v[0] : 0;
          cells.push(el("td", { class: "num", text: `${cycles(v[0])} ±${(100 * half).toFixed(1)}%` }));
          scells.push(el("td", { class: "num", text: v[3] != null ? cycles(v[3]) + heap : "" }));
        } else if (!a) {
          cells.push(el("td", { class: "num", text: `${cycles(v[0])} (new)` }));
          scells.push(el("td", { class: "num", text: v[3] != null ? `${cycles(v[3])}${heap} (new)` : "" }));
        } else {
          const sig = (v[1] > a[2] || v[2] < a[1]) && Math.abs(v[0] - a[0]) / a[0] >= NOISE.bench;
          cells.push(el("td", { class: "num" }, el("div", { text: `${cycles(a[0])} → ${cycles(v[0])}` }),
                                 deltaEl(delta(a[0], v[0], sig))));
          if (v[3] == null) scells.push(el("td"));
          else if (a[3] == null) scells.push(el("td", { class: "num", text: `${cycles(v[3])}${heap} (new)` }));
          else scells.push(el("td", { class: "num" }, el("div", { text: `${cycles(a[3])} → ${cycles(v[3])}${heap}` }),
                                     deltaEl(delta(a[3], v[3], a[3] !== v[3]), null, STACK_WORDS)));
        }
      }
      rows.push(el("tr", {}, el("td", { text: b }), ...cells));
      srows.push(el("tr", {}, el("td", { text: b }), ...scells));
    }
    if (heading) wrap.append(el("h3", { text: s }));
    wrap.append(table(ops, rows, "cycles"));
    if (ks.some(k => m[k][3] != null)) wrap.append(table(ops, srows, "stack (bytes)"));
  }
  return wrap;
}

// One commit's benchmarks: per scheme, one bar chart per operation (a bar
// per backend, zero baseline, whisker = the passes' quartiles, label =
// cycles and ratio to jasmin), and the scheme's table folded underneath.
function benchBars(runner, m) {
  const wrap = el("div");
  const schemes = [...new Set(Object.keys(m).map(k => k.split("|")[0]))].sort(bySchemeOrder);
  const backends = [...new Set(Object.keys(m).map(k => k.split("|")[1]))].sort(byBackend);
  if (!benchHidden.has(runner)) benchHidden.set(runner, new Set(["pqcrystals-ref"]));
  const hid = benchHidden.get(runner);
  const shared = backends.map(b => {
    const ser = { key: b, label: b, color: backendColor(b) };
    Object.defineProperty(ser, "hidden", { get: () => hid.has(b), set: v => { if (v) hid.add(b); else hid.delete(b); } });
    return ser;
  });
  const charts = [];
  legend(wrap, shared, () => charts.forEach(c => c.redraw()));
  wrap.append(el("p", { class: "sub", style: "margin:2px 0 0",
    text: "Bars: median cycles (lower is better); ×n: relative to jasmin. Hover a bar for the passes' quartiles. " +
      (hasStack(m) ? "Second row: the stack of the operation." : "") }));
  for (const s of schemes) {
    const ks = Object.keys(m).filter(k => k.startsWith(s + "|"));
    const ops0 = [...new Set(ks.map(k => k.split("|")[2]))];
    const ops = (ops0.includes("keypair") ? OPS.KEM : OPS.SIG).filter(o => ops0.includes(o));
    wrap.append(el("h3", { text: s }));
    const grid = el("div", { class: "grid3 ops" });
    wrap.append(grid);
    for (const [oi, op] of ops.entries()) {
      const cell = el("div", { class: "op" });
      grid.append(cell);
      cell.append(el("div", { class: "opname", text: op }));
      const jas = m[`${s}|jasmin|${op}`];
      const rows = shared.filter(b => m[`${s}|${b.key}|${op}`]).map(b => {
        const [v, lo, hi] = m[`${s}|${b.key}|${op}`];
        const r = { key: b.key, label: b.label, color: b.color, value: v, lo, hi,
                    note: jas && b.key !== "jasmin" ? `×${(v / jas[0]).toFixed(2)}` : null };
        Object.defineProperty(r, "hidden", { get: () => b.hidden });
        return r;
      });
      charts.push(barsH(cell, rows, { format: kcycles, tickFormat: kround, title: `${s} ${op} · median cycles`,
                                      labels: oi === 0,
                                      aria: `${s} ${op}: median cycles per backend` }));
    }
    if (ks.some(k => m[k][3] != null)) {
      const sgrid = el("div", { class: "grid3 ops" });
      wrap.append(sgrid);
      for (const [oi, op] of ops.entries()) {
        const cell = el("div", { class: "op" });
        sgrid.append(cell);
        cell.append(el("div", { class: "opname", text: `${op} · stack` }));
        const jas = m[`${s}|jasmin|${op}`];
        const rows = shared.filter(b => m[`${s}|${b.key}|${op}`]?.[3] != null).map(b => {
          const v = m[`${s}|${b.key}|${op}`][3];
          const r = { key: b.key, label: b.label, color: b.color, value: v,
                      note: jas?.[3] != null && b.key !== "jasmin" ? `×${(v / jas[3]).toFixed(2)}` : null };
          Object.defineProperty(r, "hidden", { get: () => b.hidden });
          return r;
        });
        charts.push(barsH(cell, rows, { format: kb, tickFormat: kbTick, title: `${s} ${op} · stack`,
                                        labels: oi === 0, aria: `${s} ${op}: stack per backend` }));
      }
    }
    wrap.append(el("details", {}, el("summary", { text: `Table view: ${s}` }),
                   benchTables(m, null, { schemes: [s], heading: false })));
  }
  return wrap;
}

function envNotice(diffs, what) {
  if (!diffs.length) return null;
  return el("div", { class: "notice" }, el("strong", { text: `${what}: the environment differs between A and B` }),
    " — changes may come from it rather than from the code.",
    el("ul", {}, ...diffs.map(d => el("li", {}, el("span", { text: `${d.key}: ` }), el("span", { class: "mono", text: `${d.a} → ${d.b}` })))));
}

// Bench comparison A -> B: verdict counts and per-scheme tables. A change
// counts only if the passes' quartiles separate and it exceeds the floor.
function benchCompare(ma, mb) {
  const wrap = el("div");
  let better = 0, worse = 0, less = 0, more = 0, stacks = 0;
  for (const k of Object.keys(mb)) {
    const x = ma[k], y = mb[k];
    if (!x) continue;
    const sig = (y[1] > x[2] || y[2] < x[1]) && Math.abs(y[0] - x[0]) / x[0] >= NOISE.bench;
    if (sig) y[0] < x[0] ? better++ : worse++;
    if (x[3] != null && y[3] != null) { stacks++; if (y[3] < x[3]) less++; else if (y[3] > x[3]) more++; }
  }
  const n = Object.keys(mb).length;
  wrap.append(el("p", { class: "sub", text: `${better} faster, ${worse} slower, ${n - better - worse} unchanged ` +
    `(of ${n} measurements). Cells: A → B median cycles` +
    (stacks ? `; stack: ${less} smaller, ${more} larger, ${stacks - less - more} equal (of ${stacks} measured in both).` : ".") }),
    benchTables(mb, ma));
  return wrap;
}

// Proofs comparison A -> B (result files' file lists): totals, per
// directory and per file, split into files in both runs (the speed change,
// which gets the verdict), new and removed files; sunburst of B colored by
// change against A. Appended to `card`.
function proofsCompare(card, fa, fb, params) {
  const am = new Map(fa.files.map(f => [f.path, f.seconds]));
  const bm = new Map(fb.files.map(f => [f.path, f.seconds]));
  // A change splits into: files in both runs (the speed change, which
  // gets the verdict), files new in B, and files removed since A.
  const split = (keep = () => true) => {
    const r = { ta: 0, tb: 0, ca: 0, cb: 0, added: 0, nAdded: 0, removed: 0, nRemoved: 0 };
    for (const [p, x] of am) if (keep(p)) {
      r.ta += x;
      if (bm.has(p)) { r.ca += x; r.cb += bm.get(p); } else { r.removed += x; r.nRemoved++; }
    }
    for (const [p, y] of bm) if (keep(p)) { r.tb += y; if (!am.has(p)) { r.added += y; r.nAdded++; } }
    return r;
  };
  const signed = v => `${v >= 0 ? "+" : "−"}${dur(Math.abs(v))}`;
  const files = n => `${n} file${n > 1 ? "s" : ""}`;
  const churn = r => [r.nAdded ? `+${dur(r.added)} new (${files(r.nAdded)})` : null,
                      r.nRemoved ? `−${dur(r.removed)} removed (${files(r.nRemoved)})` : null].filter(Boolean).join(" · ");
  const T = split();
  const dt = delta(T.ca, T.cb, T.ca > 0 && Math.abs(T.cb - T.ca) / T.ca >= NOISE.proofsTotal);
  card.append(el("div", { class: "tiles", style: "margin-top:10px" },
    el("div", { class: "tile" }, el("div", { class: "k", text: "A total" }), el("div", { class: "v", text: dur(T.ta) }),
       el("div", { class: "s muted", text: files(am.size) })),
    el("div", { class: "tile" }, el("div", { class: "k", text: "B total" }), el("div", { class: "v", text: dur(T.tb) }),
       el("div", { class: "s muted", text: `${files(bm.size)} · ${signed(T.tb - T.ta)}` })),
    el("div", { class: "tile" }, el("div", { class: "k", text: "change on files in both" }), el("div", { class: "v" }, deltaEl(dt)),
       el("div", { class: "s muted", text: [signed(T.cb - T.ca), churn(T)].filter(Boolean).join(" · ") }))));
  const ma = fa.meta?.memory, mb = fb.meta?.memory;
  if (ma && mb) {
    const sig = Math.abs(mb.peak_total - ma.peak_total) >= NOISE.memory.abs &&
                Math.abs(mb.peak_total - ma.peak_total) / ma.peak_total >= NOISE.memory.pct;
    card.lastChild.append(el("div", { class: "tile" }, el("div", { class: "k", text: "peak memory of the run" }),
      el("div", { class: "v" }, deltaEl(delta(ma.peak_total, mb.peak_total, sig), null, ["less", "more"])),
      el("div", { class: "s muted", text: `${bytes(ma.peak_total)} → ${bytes(mb.peak_total)}` })));
  }
  const dirs = [...new Set([...am.keys(), ...bm.keys()].map(p => p.split("/")[0]))].sort();
  const drows = dirs.map(d => {
    const r = split(p => p.split("/")[0] === d);
    const verdict = r.ca > 0
      ? deltaEl(delta(r.ca, r.cb, Math.abs(r.cb - r.ca) >= NOISE.proofsDir.abs && Math.abs(r.cb - r.ca) / r.ca >= NOISE.proofsDir.pct))
      : el("span", { class: "muted", text: r.nAdded ? "new" : "removed" });
    return [d, r.ta ? dur(r.ta) : "—", r.tb ? dur(r.tb) : "—", verdict, churn(r) || "—"];
  });
  card.append(el("h3", { text: "By top-level directory" }),
              fileTable(drows, ["directory", "A", "B", "change on files in both", "new / removed"]));
  const host = el("div");
  card.append(el("h3", { text: "B by file, colored by change against A" }), host);
  sunburst(host, fb.files, { base: fa.files, zoom: params.get("zoom"), onZoom: z => setParam("zoom", z) });
  const paths = [...new Set([...am.keys(), ...bm.keys()])];
  const rows = paths.map(p => {
    const x = am.get(p), y = bm.get(p);
    const d = (y ?? 0) - (x ?? 0);
    let cell;
    if (x == null) cell = el("span", { class: "muted", text: "new" });
    else if (y == null) cell = el("span", { class: "muted", text: "removed" });
    else cell = deltaEl(delta(x, y, Math.abs(d) >= NOISE.proofsFile.abs && Math.abs(d) / x >= NOISE.proofsFile.pct));
    return { d, row: [p, x == null ? "—" : dur(x), y == null ? "—" : dur(y), cell] };
  }).sort((u, v) => Math.abs(v.d) - Math.abs(u.d));
  const changed = rows.filter(r => r.row[3].classList?.contains("better") || r.row[3].classList?.contains("worse") || r.row[3].classList?.contains("muted"));
  card.append(el("h3", { text: `Files with a change beyond noise (${changed.length} of ${rows.length})` }),
    changed.length ? fileTable(changed.map(r => r.row), ["file", "A", "B", "change"]) : el("div", { class: "muted", text: "None." }),
    fileTable(rows.map(r => r.row), ["file", "A", "B", "change"], "All files, largest absolute change first"));
  // peak memory per file, when both runs have it
  const ra = new Map(fa.files.filter(f => f.maxrss != null).map(f => [f.path, f.maxrss]));
  const rb = new Map(fb.files.filter(f => f.maxrss != null).map(f => [f.path, f.maxrss]));
  if (ra.size && rb.size) {
    const mrows = [...rb].filter(([p]) => ra.has(p)).map(([p, y]) => {
      const x = ra.get(p), d = y - x;
      const sig = Math.abs(d) >= NOISE.memory.abs && Math.abs(d) / x >= NOISE.memory.pct;
      return { d, sig, row: [p, bytes(x), bytes(y), deltaEl(delta(x, y, sig), null, ["less", "more"])] };
    }).filter(r => r.sig).sort((u, v) => Math.abs(v.d) - Math.abs(u.d));
    card.append(el("h3", { text: `Files whose peak memory changed beyond noise (${mrows.length})` }),
      mrows.length ? fileTable(mrows.map(r => r.row), ["file", "A", "B", "change"])
                   : el("div", { class: "muted", text: `None (±${NOISE.memory.pct * 100}% and ${bytes(NOISE.memory.abs)}).` }));
  }
}

// ---------------------------------------------------------------- compare
async function compareView(a, b, params) {
  nav("compare");
  view.replaceChildren();
  const head = el("div", { class: "card" });
  view.append(head);
  head.append(el("h2", { text: "Compare" }),
    el("p", { class: "sub", text: "B against A. Lower is better: ▼ faster, ▲ slower, ≈ within noise " +
      `(proofs: total ±${NOISE.proofsTotal * 100}%, files ±${NOISE.proofsFile.pct * 100}% and ${NOISE.proofsFile.abs} s; ` +
      `bench: quartiles overlap or under ${NOISE.bench * 100}%).` }));
  const picker = (lab, cur, other, setTo) => {
    const row = el("div", { class: "pick" });
    const sel = commitPicker(cur, setTo, `commit ${lab}`, ENTRIES);
    const { prev: p, next: n } = stepsOf(cur);
    const bp = el("button", { text: "◀", title: "older", "aria-label": `${lab}: older commit` }); bp.disabled = !p;
    bp.addEventListener("click", () => setTo(p));
    const bn = el("button", { text: "▶", title: "newer", "aria-label": `${lab}: newer commit` }); bn.disabled = !n;
    bn.addEventListener("click", () => setTo(n));
    row.append(el("span", { class: "lab", text: lab }), sel, bp, bn);
    return row;
  };
  const route = (x, y) => go(`#/compare/${ref(x)}..${ref(y)}`);
  head.append(picker("A", a, b, c => route(c, b)), el("div", { style: "height:6px" }), picker("B", b, a, c => route(a, c)));
  const steps = el("div", { class: "row", style: "margin-top:8px" });
  const { prev: pa, next: na } = stepsOf(a), { prev: pb, next: nb } = stepsOf(b);
  const s1 = el("button", { text: "◀ step both older" }); s1.disabled = !(pa && pb);
  s1.addEventListener("click", () => route(pa, pb));
  const s2 = el("button", { text: "step both newer ▶" }); s2.disabled = !(na && nb);
  s2.addEventListener("click", () => route(na, nb));
  const sw = el("button", { text: "swap A ↔ B" }); sw.addEventListener("click", () => route(b, a));
  steps.append(s1, s2, sw, el("a", { href: `${REPO}/compare/${a.commit}...${b.commit}`, class: "muted", style: "margin-left:auto", text: "code diff on GitHub" }));
  head.append(steps);
  if (a === b) head.append(el("div", { class: "notice", text: "A and B are the same commit." }));


  // bench
  for (const runner of INDEX.bench_runners) {
    const card = el("div", { class: "card" });
    view.append(card);
    card.append(el("h2", { text: `Benchmarks · ${runner}` }));
    const ba = a.bench?.[runner], bb = b.bench?.[runner];
    if (!ba || !bb) { card.append(el("div", { class: "empty", text: `No benchmark for ${!ba ? "A" : "B"} on this machine.` })); continue; }
    const n = envNotice(envDiff(benchEnv(a, runner), benchEnv(b, runner)), "Bench");
    if (n) card.append(n);
    try {
      const [ma, mb] = await Promise.all([benchOf(a, runner), benchOf(b, runner)]).then(ds => ds.map(toM));
      card.append(benchCompare(ma, mb));
    } catch (e) { card.append(el("div", { class: "empty", text: String(e) })); }
  }

  // proofs
  const card = el("div", { class: "card" });
  view.append(card);
  card.append(el("h2", { text: "Proof checking" }));
  if (!a.proofs || !b.proofs) card.append(el("div", { class: "empty", text: `No proof timings for ${!a.proofs ? "A" : "B"}.` }));
  else {
    const n = envNotice(envDiff(proofsEnv(a), proofsEnv(b)), "Proofs");
    if (n) card.append(n);
    let fa = null, fb = null;
    try { [fa, fb] = await Promise.all([proofsOf(a), proofsOf(b)]); }
    catch (e) { card.append(el("div", { class: "empty", text: String(e) })); }
    if (fa && fb) {
      proofsCompare(card, fa, fb, params);
    }
  }
}

// ---------------------------------------------------------------- checks
// The checks records (KAT, memcheck, CT, SCT, extraction of the models and
// of the assembly): one per main
// commit (data/checks) and per PR run (data/pr/<n>/checks). The matrix
// crosses the implementations (a parameter set, or FIPS 202) with their
// checks; every other check (extraction, build) is listed under it.
const CHECK_COLS = [["kat", "KAT"], ["memcheck", "Memcheck"], ["ct", "CT"], ["sct", "SCT"]];
const CHECK_ORDER = ["kat", "memcheck", "ct", "sct", "extraction", "claims", "build"];
const CHECK_TITLE = { ...Object.fromEntries(CHECK_COLS), extraction: "Extraction", claims: "Claims",
                      build: "Build" };
// the checks each job of the checks workflow records
const JOB_CHECKS = { "ct": ["ct", "sct"], "extraction": ["extraction", "claims"],
                     "kat-memcheck": ["build", "kat", "memcheck"] };
// the targets of a check in the order of the workflow (the models, then the
// assembly); the others after them, by name
const TARGET_ORDER = { extraction: ["correctness", "safety", "unchanged", "assembly", "assembly-unchanged"] };
const byTarget = c => (a, b) => { const o = TARGET_ORDER[c] || [];
  return ((o.indexOf(a) + 1) || 99) - ((o.indexOf(b) + 1) || 99) || a.localeCompare(b); };
const HISTORY = 30;
// a target's implementation: its parameter set ("mldsa65-acvp" -> "mldsa65"),
// or fips202, one implementation of every FIPS 202 function
// ("fips202-shake128" -> "fips202"); its name ("mlkem512" -> "ML-KEM-512",
// "fips202" -> "FIPS 202")
const setName = t => t === "fips202" ? "FIPS 202"
  : t.replace(/^ml(kem|dsa)(\d+)$/, (_, f, n) => `ML-${f.toUpperCase()}-${n}`);
const setOf = t => (/^(ml(?:kem|dsa)\d+|fips202)(?:-.*)?$/.exec(t) || [])[1];
const bySet = (a, b) => bySchemeOrder(setName(a), setName(b));
const byCheck = (a, b) => ((CHECK_ORDER.indexOf(a) + 1) || 99) - ((CHECK_ORDER.indexOf(b) + 1) || 99) || a.localeCompare(b);
const passedN = r => +((/(\d+) passed/.exec(r.summary || "") || [])[1] || 0);
const okMark = ok => el("span", { class: `d ${ok ? "better" : "worse"}`, text: ok ? "✓ passed" : "✗ failed" });
// an entry's summary (from index.json): "✓ 31 of 31 checks passed"
const checksLine = s => el("span", {}, okMark(s.ok), ` · ${s.passed} of ${s.total} checks passed`);

// one record: the matrix, the other checks, the failures with the end of
// their output, the jobs that did not succeed and the tool versions
function checksDetail(d) {
  const wrap = el("div");
  const res = d.results || [];
  const inMatrix = r => CHECK_COLS.some(([k]) => k === r.check) && setOf(r.target);
  // a job that did not succeed although none of its recorded checks failed
  // stopped for another reason (toolchain, runner): its results are incomplete
  const stopped = Object.entries(d.meta?.jobs || {}).filter(([job, v]) => v !== "success" &&
    !res.some(r => !r.ok && (JOB_CHECKS[job] || []).includes(r.check)));
  for (const [job, v] of stopped) {
    const log = d.meta?.job_logs?.[job];
    wrap.append(el("div", { class: "notice" },
      `The ${job} job ended with "${v}" before any of its checks failed: its results below are incomplete.`,
      log?.length ? el("pre", { class: "log", text: log.join("\n") }) : null));
  }
  const sets = [...new Set(res.filter(inMatrix).map(r => setOf(r.target)))].sort(bySet);
  if (sets.length) {
    const tb = el("tbody");
    for (const s of sets) tb.append(el("tr", {}, el("td", { text: setName(s) }), ...CHECK_COLS.map(([k]) => {
      const rs = res.filter(r => r.check === k && setOf(r.target) === s);
      if (!rs.length) return el("td", { class: "muted", text: "—" });
      const td = el("td", {}, okMark(rs.every(r => r.ok)));
      const n = rs.reduce((a, r) => a + passedN(r), 0);
      if (n) td.append(el("span", { class: "muted", text: ` · ${n} tests` }));
      td.title = rs.map(r => `${r.target}: ${r.ok ? "passed" : "failed"}` +
        `${r.summary ? ` (${r.summary})` : ""}, ${dur(r.seconds || 0)}`).join("\n");
      return td;
    })));
    wrap.append(el("div", { class: "tw" }, el("table", {}, el("thead", {}, el("tr", {},
      el("th", { text: "implementation" }), ...CHECK_COLS.map(([, h]) => el("th", { text: h })))), tb)));
  }
  const other = res.filter(r => !inMatrix(r))
    .sort((a, b) => byCheck(a.check, b.check) || byTarget(a.check)(a.target, b.target));
  if (other.length) {
    const tb = el("tbody");
    for (const r of other) tb.append(el("tr", {}, el("td", { text: r.check }), el("td", { class: "mono", text: r.target }),
      el("td", {}, okMark(r.ok)), el("td", { class: "num", text: dur(r.seconds || 0) }),
      el("td", { class: "muted", text: r.summary || "" })));
    wrap.append(el("h3", { text: "Other checks" }), el("div", { class: "tw" }, el("table", {}, el("thead", {}, el("tr", {},
      el("th", { text: "check" }), el("th", { text: "target" }), el("th", { text: "result" }),
      el("th", { class: "num", text: "time" }), el("th", { text: "summary" }))), tb)));
  }
  const failed = res.filter(r => !r.ok);
  if (failed.length) {
    wrap.append(el("h3", { text: `Failures (${failed.length})` }));
    for (const r of failed) wrap.append(el("details", { open: "" }, el("summary", { text: `${r.check} · ${r.target}` }),
      el("pre", { class: "log", text: (r.tail || []).join("\n") || "(no output recorded)" })));
  }
  const tools = Object.entries(d.meta?.tools || {});
  if (tools.length) wrap.append(el("h3", { text: "Tools" }), el("div", { class: "tw" }, el("table", {}, el("tbody", {},
    ...tools.map(([k, v]) => el("tr", {}, el("td", { text: k }), el("td", { class: "mono", text: v })))))));
  return wrap;
}

// ---------------------------------------------------------------- proofs
// The claims of a checks record (data.claims, printed by scripts/claims.py
// of the commit): the specification of each algorithm with its security
// theorem, and each implementation with the lemma of every operation for each
// proved property. Links point into the commit itself, so they stay right
// when files move. A lemma counts as checked when its file is in the proofs
// record of the same commit (published only for a successful proofs run).
const PROOF_COLS = [["safety", "Safety"], ["correctness", "Correctness"]];
const blob = (sha, file, line) => `${REPO}/blob/${sha}/${file}${line ? `#L${line}` : ""}`;

function proofsMatrix(claims, sha, proofs) {
  const checked = proofs ? new Set((proofs.files || []).map(f => `proofs/${f.path}`)) : null;
  const status = l => !checked
    ? el("span", { class: "st none", text: "○", title: "no proofs run recorded for this commit" })
    : checked.has(l.file)
      ? el("span", { class: "st ok", text: "●", title: "checked by the proofs run of this commit" })
      : el("span", { class: "st ko", text: "✗", title: "not checked by the proofs run of this commit" });
  // a lemma: its status and a link to its declaration, labelled with the
  // lemma's name or, in the implementation rows, with the operation
  const lemma = (l, label) => el("span", { class: "lemma" }, status(l), " ",
    el("a", { href: blob(sha, l.file, l.line), class: label ? "" : "mono",
              title: `${l.lemma}\n${l.file}:${l.line}`, text: label || l.lemma }));
  const wrap = el("div");

  const specs = claims.specifications || [];
  const ops = Object.fromEntries(specs.map(s => [s.primitive, s.operations || []]));
  if (specs.length) {
    const tb = el("tbody");
    for (const s of specs) {
      const sec = s.security;
      tb.append(el("tr", {},
        el("td", { text: s.primitive }), el("td", { text: s.standard || "" }),
        el("td", {}, el("a", { href: blob(sha, s.spec), class: "mono", title: s.spec, text: s.spec.split("/").pop() })),
        el("td", { text: sec ? sec.notion : "—" }),
        el("td", { text: sec?.assumptions?.join(", ") || "" }),
        el("td", { text: sec ? (sec.leakage ? "yes" : "no") : "" }),
        el("td", {}, sec?.theorem ? lemma(sec.theorem) : "—"),
        el("td", {}, ...Object.entries(sec?.instances || {}).map(([set, l]) =>
          el("span", { class: "op" }, lemma(l, set))))));
      // the corollaries of the theorem: the same statement in another game
      for (const c of sec?.corollaries || [])
        tb.append(el("tr", {},
          el("td", { colspan: 3 }),
          el("td", { colspan: 3, class: "muted", text: `↳ ${c.game}` }),
          el("td", {}, c.theorem ? lemma(c.theorem) : "—"),
          el("td", {}, ...Object.entries(c.instances || {}).map(([set, l]) =>
            el("span", { class: "op" }, lemma(l, set))))));
    }
    wrap.append(el("h3", { text: "Specifications" }), el("div", { class: "tw" }, el("table", { class: "pf" },
      el("thead", {}, el("tr", {}, ...["algorithm", "standard", "specification", "security", "assumptions",
        "leakage", "theorem", "instances"].map(h => el("th", { text: h })))), tb)));
  }

  // an implementation of every parameter set ("all") is named by the standard
  // of its specification: "FIPS 202 (all sets)"
  const standard = Object.fromEntries(specs.map(s => [s.primitive, s.standard]));
  const implName = i => i.parameter_set === "all"
    ? `${standard[i.primitive] || i.primitive} (all sets)` : `${i.primitive}-${i.parameter_set}`;
  const impls = (claims.implementations || []).slice().sort((a, b) =>
    bySchemeOrder(implName(a), implName(b)) ||
    `${a.target}/${a.profile}`.localeCompare(`${b.target}/${b.profile}`));
  if (impls.length) {
    const tb = el("tbody");
    for (const i of impls) {
      const cells = PROOF_COLS.map(([p]) => {
        if (!(i.claims || []).includes(p)) return el("td", { class: "muted", text: "not claimed" });
        const byOp = i.proofs?.[p] || {};
        return el("td", {}, ...(ops[i.primitive] || Object.keys(byOp)).map(op =>
          el("span", { class: "op" }, byOp[op] ? lemma(byOp[op], op)
            : el("span", { class: "st ko", text: `✗ ${op}`, title: "no lemma" }))));
      });
      const ps = i.provsec;
      tb.append(el("tr", {},
        el("td", {}, implName(i), el("span", { class: "muted", text: ` · ${i.target}/${i.profile}` })),
        ...cells,
        el("td", {}, !ps ? el("span", { class: "muted", text: "—" })
          : ps.theorem ? el("span", { class: "op" }, lemma(ps.theorem, ps.kind)) : ps.kind)));
    }
    wrap.append(el("h3", { text: "Implementations" }), el("div", { class: "tw" }, el("table", { class: "pf" },
      el("thead", {}, el("tr", {}, el("th", { text: "implementation" }),
        ...PROOF_COLS.map(([, h]) => el("th", { text: h })),
        el("th", {}, el("a", { href: blob(sha, "docs/assurance.md") + "#provsec", text: "ProvSec" })))), tb)));
  }
  return wrap;
}

// the Proofs card of a commit or PR run: claims from its checks record,
// statuses from its proofs record (proofs: a loader, or null without one)
async function proofsCard(claims, sha, proofs) {
  const card = el("div", { class: "card" }, el("h2", { text: "Proofs" }),
    el("p", { class: "sub", text: "What the meta.toml files of the commit claim, and the EasyCrypt lemma behind each " +
      "proved claim (checked by scripts/claims.py). ● checked by the proofs run of this commit, " +
      "○ no proofs run recorded for it, ✗ not checked. An operation opens its lemma (its name on hover); " +
      "a theorem is generic, its instance for a parameter set opens the clone that instantiates it; " +
      "a line under a theorem (↳) is the same theorem in another game; " +
      "ProvSec opens the instance for the implementation's parameter set." }));
  let p = null;
  if (proofs) { try { p = await proofs(); } catch (e) { p = null; } }
  card.append(proofsMatrix(claims, sha, p));
  return card;
}

// The last HISTORY main commits that have a record, newest first: one row
// per commit, one column per check and implementation (the KAT files of an
// implementation make one cell), then the other checks by target. A row opens
// its commit.
async function checksHistory(cur) {
  const card = el("div", { class: "card" }, el("h2", { text: "History" }),
    el("p", { class: "sub", text: `The last ${HISTORY} commits of main that have checks, newest first. ` +
      "● passed, ✗ failed, ○ not run; hover a cell for the check, click a row to show the commit." }));
  let s;
  try { s = await checksSeries(); }
  catch (e) { card.append(el("div", { class: "empty", text: String(e) })); return card; }
  const keys = Object.keys(s.r).map(k => k.split("|"));
  // the columns: per check, its implementations (matrix checks) or targets
  const groups = [...new Set(keys.map(([c]) => c))].sort(byCheck).map(check => {
    const matrix = CHECK_COLS.some(([k]) => k === check);
    const ts = keys.filter(([c]) => c === check).map(([, t]) => t);
    const cols = matrix ? [...new Set(ts.map(setOf).filter(Boolean))].sort(bySet)
                        : [...new Set(ts)].sort(byTarget(check));
    return { check, title: CHECK_TITLE[check] || check, matrix, cols };
  });
  const colLabel = (g, t) => g.matrix ? setName(t) : t;
  // one cell: every key of the column, at commit index j
  const cell = (g, t, j) => {
    const ks = keys.filter(([c, x]) => c === g.check && (g.matrix ? setOf(x) === t : x === t));
    const vs = ks.map(([c, x]) => s.r[`${c}|${x}`][j]).filter(v => v != null);
    return !vs.length ? null : vs.every(Boolean);
  };
  const thead = el("thead", {},
    el("tr", {}, el("th", { colspan: "3" }), ...groups.map(g =>
      el("th", { class: "grp gs", colspan: String(g.cols.length), text: g.title }))),
    el("tr", {}, el("th", { text: "commit" }), el("th", { text: "date" }), el("th", { text: "subject" }),
      ...groups.flatMap(g => g.cols.map((t, i) => el("th", {
        class: "set" + (i === 0 ? " gs" : "") + (g.matrix && i && setOf(t)?.slice(0, 5) !== g.cols[i - 1].slice(0, 5) ? " fs" : ""),
        title: colLabel(g, t) }, el("span", { class: "v", text: colLabel(g, t) }))))));
  const tb = el("tbody");
  const n = s.commits.length;
  for (let j = n - 1; j >= Math.max(0, n - HISTORY); j--) {
    const sha = s.commits[j], c = COMMITS[POS.get(sha)] || { commit: sha };
    const tr = el("tr", { class: sha === cur.commit ? "cur" : "" },
      el("td", {}, el("a", { href: `#/checks/${sha}`, class: "mono", text: short(sha) })),
      el("td", { class: "muted nw", text: day(c.commit_date) }),
      el("td", { class: "subj", title: c.subject || "", text: c.subject || "" }),
      ...groups.flatMap(g => g.cols.map((t, i) => {
        const v = cell(g, t, j);
        const what = v == null ? "not run" : v ? "passed" : "failed";
        const fam = g.matrix && i && setOf(t)?.slice(0, 5) !== g.cols[i - 1].slice(0, 5);
        return el("td", { class: "c" + (i === 0 ? " gs" : "") + (fam ? " fs" : ""),
                          title: `${g.title} ${g.matrix ? setName(t) : t}: ${what}` },
          el("span", { class: v == null ? "st none" : v ? "st ok" : "st ko", text: v == null ? "○" : v ? "●" : "✗" }));
      })));
    tr.addEventListener("click", ev => { if (!ev.target.closest("a")) go(`#/checks/${sha}`); });
    tb.append(tr);
  }
  card.append(el("div", { class: "tw" }, el("table", { class: "ckhist" }, thead, tb)));
  return card;
}

async function checksView(c) {
  nav("checks");
  view.replaceChildren();
  const all = COMMITS.filter(x => x.checks);
  const head = el("div", { class: "card" });
  view.append(head);
  head.append(el("h2", { text: "Checks" }),
    el("p", { class: "sub", text: "Known-answer tests, Valgrind's memcheck, constant time (CT) and speculative constant " +
      "time (SCT) of every implementation, and the extraction of the EasyCrypt models and of the assembly: the checks workflow of each commit; " +
      "then the proofs that the implementations claim." }));
  if (!all.length) { head.append(el("div", { class: "empty", text: "No checks recorded yet: they appear after the next checks run on main." })); return; }
  const bar = el("div", { class: "row" });
  const cp = commitPicker(c, x => go(`#/checks/${x.commit}`), "commit", all);
  cp.style.flex = "1 1 320px";
  const i = all.indexOf(c), p = i > 0 ? all[i - 1] : null, n = i >= 0 ? all[i + 1] : null;
  const bp = el("button", { text: "◀ older" }); bp.disabled = !p; bp.addEventListener("click", () => go(`#/checks/${p.commit}`));
  const bn = el("button", { text: "newer ▶" }); bn.disabled = !n; bn.addEventListener("click", () => go(`#/checks/${n.commit}`));
  bar.append(cp, bp, bn);
  head.append(bar);
  const card = el("div", { class: "card" });
  view.append(card);
  card.append(el("h2", { text: c.subject || short(c.commit) }),
    el("p", { class: "sub" }, el("span", { class: "mono", text: c.commit }), ` · ${day(c.commit_date)} · `,
      el("a", { href: `#/results/${c.commit}`, text: "results" }), " · ", el("a", { href: `${REPO}/commit/${c.commit}`, text: "commit" }),
      c.checks?.run_url && runAlive(c.checks.date) ? " · " : null,
      c.checks?.run_url && runAlive(c.checks.date) ? el("a", { href: c.checks.run_url, text: "checks run" }) : null));
  if (!c.checks) card.append(el("div", { class: "empty", text: "No checks recorded for this commit: its checks run may " +
    "still be in progress, or did not run for this commit." }));
  else {
    card.append(el("p", { class: "sub" }, checksLine(c.checks)));
    try {
      const d = await checksFile(c.commit);
      card.append(checksDetail(d));
      if (d.data?.claims)
        view.append(await proofsCard(d.data.claims, c.commit, c.proofs ? () => proofsFile(c.commit) : null));
    } catch (e) { card.append(el("div", { class: "empty", text: String(e) })); }
  }
  view.append(await checksHistory(c));
}

// ---------------------------------------------------------------- PRs
function prsView() {
  nav("prs");
  const prs = INDEX.prs || [];
  const card = el("div", { class: "card" }, el("h2", { text: "Pull requests" }),
    el("p", { class: "sub", text: "Checks, proof timings and benchmarks of pull requests, " +
      "each run compared with the PR's merge base on main. PR records are kept apart from main's history." }));
  view.replaceChildren(card);
  if (!prs.length) { card.append(el("div", { class: "empty", text: "No pull request results recorded yet." })); return; }
  const tb = el("tbody");
  for (const p of prs)
    tb.append(el("tr", {}, el("td", {}, el("a", { href: `#/pr/${p.number}`, text: `#${p.number}` })),
      el("td", { text: p.title || "" }), el("td", { class: "mono", text: p.head_ref || "" }),
      el("td", { class: "num", text: String(p.runs) }), el("td", { class: "num", text: day(p.last) })));
  card.append(el("div", { class: "tw" }, el("table", {}, el("thead", {}, el("tr", {},
    el("th", { text: "PR" }), el("th", { text: "title" }), el("th", { text: "branch" }),
    el("th", { class: "num", text: "runs" }), el("th", { class: "num", text: "last run" }))), tb)));
}

async function prView(number, params) {
  nav("prs");
  view.replaceChildren(el("div", { class: "card empty", text: "Loading…" }));
  let pr;
  try { pr = await fetchJSON(`pr/${number}.json`); }
  catch (e) { view.replaceChildren(el("div", { class: "card empty", text: `No results recorded for PR #${number}.` })); return; }
  const runs = pr.runs;
  const want = params.get("run");
  const run = (want && runs.filter(r => r.commit.startsWith(want)).pop()) || runs[runs.length - 1];
  const head = el("div", { class: "card" });
  view.replaceChildren(head);
  head.append(el("h2", { text: `PR #${pr.number}${pr.title ? " · " + pr.title : ""}` }),
    el("p", { class: "sub" }, el("span", { class: "mono", text: pr.head_ref || "" }), " · ",
       el("a", { href: `${REPO}/pull/${pr.number}`, text: "pull request" }), " · ",
       el("a", { href: `#/prs`, text: "all PRs" }), " · ",
       el("a", { href: `#/compare/${ref({ ...run, pr: pr.number })}`, text: "compare with another commit or PR run" })));
  if (runs.length > 1) {
    const sel = el("select", { "aria-label": "PR run" });
    for (const r of runs.slice().reverse()) {
      const o = el("option", { value: r.commit, text: `${short(r.commit)} · ${day(r.date)} · ${r.subject || ""}` });
      if (r === run) o.selected = true;
      sel.append(o);
    }
    sel.addEventListener("change", () => go(`#/pr/${pr.number}?run=${sel.value}`));
    head.append(el("div", { class: "row" }, el("span", { class: "muted", text: `Run (${runs.length}):` }), sel));
  }

  const baseFor = has => baseOf(run, has);
  const sides = (base, runId, date) => el("p", { class: "sub" },
    "A = ", !base ? "—" : isRun(base)
      ? el("a", { href: `#/pr/${base.pr}?run=${base.commit}`, class: "mono", text: tag(base) })
      : el("a", { href: `#/results/${base.commit}`, class: "mono", text: short(base.commit) }),
    base && isRun(base) ? " (PR run) · B = " : " (main) · B = ", el("span", { class: "mono", text: short(run.commit) }), ` (PR run, ${day(run.date)})`,
    runId && runAlive(date) ? " · " : null, runId && runAlive(date) ? el("a", { href: `${REPO}/actions/runs/${runId}`, text: "CI run" }) : null,
    base ? " · " : null, base ? el("a", { href: `${REPO}/compare/${base.commit}...${run.commit}`, text: "code diff" }) : null);
  const ck = el("div", { class: "card" }, el("h2", { text: "Checks" }));
  view.append(ck);
  if (!run.checks) ck.append(el("div", { class: "empty", text: "No checks for this run (published once its checks run completes)." }));
  else {
    ck.append(el("p", { class: "sub" }, checksLine(run.checks),
      run.checks.run_url && runAlive(run.checks.date) ? " · " : null,
      run.checks.run_url && runAlive(run.checks.date) ? el("a", { href: run.checks.run_url, text: "checks run" }) : null));
    try {
      const d = await prChecksFile(pr.number, run.commit);
      ck.append(checksDetail(d));
      if (d.data?.claims) view.append(await proofsCard(d.data.claims, run.commit,
        run.proofs ? () => prProofsFile(pr.number, run.commit) : null));
    } catch (e) { ck.append(el("div", { class: "empty", text: String(e) })); }
  }

  const approxNote = (base, what) => el("div", { class: "notice", text: `The merge base ${short(run.merge_base || "?")} has no recorded ` +
    `${what}, on main or as a PR run; compared with ${short(base.commit)}, the closest earlier main commit that has one.` });

  for (const runner of INDEX.bench_runners) {
    const card = el("div", { class: "card" }, el("h2", { text: `Benchmarks · ${runner}` }));
    view.append(card);
    const rb = run.bench?.[runner];
    if (!rb) { card.append(el("div", { class: "empty", text: "No benchmark for this run (published once its bench run succeeds)." })); continue; }
    const { base, approx } = baseFor(c => c.bench?.[runner]);
    card.append(sides(base, rb.run_id, rb.date));
    if (!base) { card.append(el("div", { class: "empty", text: "No main commit with a recorded benchmark to compare with." })); continue; }
    if (approx) card.append(approxNote(base, "benchmark"));
    const n = envNotice(envDiff(benchEnv(base, runner), { ...rb.env, reps: rb.reps, iters: rb.iters }), "Bench");
    if (n) card.append(n);
    try {
      const [ma, mb] = await Promise.all([benchOf(base, runner), prBenchFile(pr.number, runner, run.commit)])
        .then(ds => ds.map(toM));
      card.append(benchCompare(ma, mb),
                  el("details", {}, el("summary", { text: "The PR run on its own (charts)" }), benchBars(runner, mb)));
    } catch (e) { card.append(el("div", { class: "empty", text: String(e) })); }
  }

  const card = el("div", { class: "card" }, el("h2", { text: "Proof checking" }));
  view.append(card);
  if (!run.proofs) { card.append(el("div", { class: "empty", text: "No proof timings for this run (published once its proofs run succeeds)." })); return; }
  const { base, approx } = baseFor(c => c.proofs);
  card.append(sides(base, run.proofs.run_id, run.proofs.date));
  if (!base) { card.append(el("div", { class: "empty", text: "No main commit with recorded proof timings to compare with." })); return; }
  if (approx) card.append(approxNote(base, "proof timings"));
  const n = envNotice(envDiff(proofsEnv(base), proofsEnv({ proofs: run.proofs })), "Proofs");
  if (n) card.append(n);
  try {
    const [fa, fb] = await Promise.all([proofsOf(base), prProofsFile(pr.number, run.commit)]);
    proofsCompare(card, fa, fb, params);
  } catch (e) { card.append(el("div", { class: "empty", text: String(e) })); }
}

// ---------------------------------------------------------------- router
// before the first published run: say so, under the tab that was asked for
function emptyView(tab) {
  nav(tab);
  view.replaceChildren(el("div", { class: "card empty", text: "No results recorded yet: they appear after the next CI run on main." }));
}

function route() {
  const { parts, params } = parseHash();
  const [v, arg] = parts;
  if (!v || v === "results" || v === "commit") {
    if (!COMMITS.length) return emptyView("results");
    const c = arg ? resolve(arg) : COMMITS[COMMITS.length - 1];
    if (c) return commitView(c, params);
  } else if (v === "trends") {
    return timeline(params);
  } else if (v === "checks") {
    if (!COMMITS.length) return emptyView("checks");
    const all = COMMITS.filter(x => x.checks);
    const c = arg ? resolve(arg) : all[all.length - 1] || COMMITS[COMMITS.length - 1];
    if (c) return checksView(c);
  } else if (v === "prs") {
    return prsView();
  } else if (v === "pr" && /^\d+$/.test(arg || "")) {
    return prView(+arg, params);
  } else if (v === "compare") {
    if (!COMMITS.length) return emptyView("compare");
    let a, b;
    if (arg && arg.includes("..")) { const [x, y] = arg.split(".."); a = resolveRef(x); b = resolveRef(y); }
    else {
      b = arg ? resolveRef(arg) : COMMITS[COMMITS.length - 1];
      a = b && ((isRun(b) ? baseOf(b, () => true).base : prevOf(b)) || b);
    }
    if (a && b) return compareView(a, b, params);
  }
  view.replaceChildren(el("div", { class: "card empty", text: `Unknown or ambiguous link: #/${parts.join("/")}` }));
}

fetchJSON("index.json").then(ix => {
  INDEX = ix;
  COMMITS = ix.commits;
  COMMITS.forEach((c, i) => POS.set(c.commit, i));
  RUNS = ix.pr_runs || [];
  ENTRIES = [...COMMITS, ...RUNS].sort((x, y) => (when(x) || "").localeCompare(when(y) || ""));
  const nprs = (ix.prs || []).length;
  const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
  document.getElementById("gen").textContent = `${plural(COMMITS.length, "commit")}${nprs ? ` · ${plural(nprs, "PR")}` : ""} · ` +
    `updated ${ix.generated.replace("T", " ").replace("Z", " UTC")}`;
  window.addEventListener("hashchange", route);
  route();
}).catch(e => view.replaceChildren(el("div", { class: "card empty", text: `Cannot load the index: ${e}` })));
