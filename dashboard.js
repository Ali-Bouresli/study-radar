(function () {
  "use strict";
  const SR = window.SR;

  // ---------- storage (chrome.storage in the extension, localStorage when previewing) ----------
  const hasChrome = typeof chrome !== "undefined" && chrome.storage && chrome.storage.local;
  const store = {
    async get(keys) {
      if (hasChrome) return chrome.storage.local.get(keys);
      const out = {};
      for (const k of keys) {
        try { const v = localStorage.getItem("sr:" + k); if (v != null) out[k] = JSON.parse(v); } catch (_) {}
      }
      return out;
    },
    async set(obj) {
      if (hasChrome) return chrome.storage.local.set(obj);
      for (const [k, v] of Object.entries(obj)) {
        try { localStorage.setItem("sr:" + k, JSON.stringify(v)); } catch (_) {}
      }
    },
    async clear() {
      if (hasChrome) return chrome.storage.local.clear();
      try { Object.keys(localStorage).filter((k) => k.startsWith("sr:")).forEach((k) => localStorage.removeItem(k)); } catch (_) {}
    },
  };

  let state = { tasks: [], done: {}, grades: {}, calUrl: "", lastImport: null, filter: "", theme: "system", gpaBase: {}, scale: null };

  // ---------- tiny DOM helper (always textContent, never innerHTML) ----------
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === "class") el.className = v;
      else if (k === "style") for (const [p, pv] of Object.entries(v)) el.style.setProperty(p, pv);
      else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
      else if (k in el && k !== "list") el[k] = v;
      else el.setAttribute(k, v);
    }
    for (const kid of kids.flat()) {
      if (kid == null || kid === false) continue;
      el.appendChild(typeof kid === "string" || typeof kid === "number" ? document.createTextNode(String(kid)) : kid);
    }
    return el;
  }
  const $ = (s) => document.querySelector(s);

  // SVG built with createElementNS (no markup strings).
  const NS = "http://www.w3.org/2000/svg";
  function svg(attrs, ...kids) {
    const el = document.createElementNS(NS, "svg");
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    kids.forEach((k) => el.appendChild(k));
    return el;
  }
  function svgEl(tag, attrs) {
    const el = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    return el;
  }
  const ICONS = {
    check: "M20 6 9 17l-5-5",
    alert: "M12 9v4M12 17h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z",
    x: "M18 6 6 18M6 6l12 12",
    info: "M12 16v-4M12 8h.01M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0z",
    sun: "M12 17a5 5 0 1 0 0-10 5 5 0 0 0 0 10zM12 1v2M12 21v2M4.2 4.2l1.4 1.4M18.4 18.4l1.4 1.4M1 12h2M21 12h2M4.2 19.8l1.4-1.4M18.4 5.6l1.4-1.4",
    moon: "M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z",
    monitor: "M3 4h18v12H3zM8 20h8M12 16v4",
    trash: "M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6",
    plus: "M12 5v14M5 12h14",
    chev: "M9 18l6-6-6-6",
  };
  const icon = (name) => svg({ viewBox: "0 0 24 24", "aria-hidden": "true" }, svgEl("path", { d: ICONS[name] }));

  // ---------- formatting ----------
  const fmtDay = new Intl.DateTimeFormat(undefined, { weekday: "short", day: "numeric", month: "short" });
  const fmtTime = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
  const fmtWeekday = new Intl.DateTimeFormat(undefined, { weekday: "short" });
  const fmtLong = new Intl.DateTimeFormat(undefined, { weekday: "long", day: "numeric", month: "long" });
  const fmtWhen = (t) => `${fmtDay.format(t)}, ${fmtTime.format(t)}`;

  function relParts(t, now) {
    const diff = t - now;
    const abs = Math.abs(diff);
    const mins = Math.round(abs / 6e4), hrs = Math.round(abs / 36e5), days = Math.round(abs / 864e5);
    const [num, unit] = mins < 60 ? [mins, "min"] : hrs < 36 ? [hrs, "h"] : [days, days === 1 ? "day" : "days"];
    return { num, unit, past: diff < 0 };
  }
  function relative(t, now) {
    const p = relParts(t, now);
    return p.past ? `${p.num} ${p.unit} ago` : `in ${p.num} ${p.unit}`;
  }
  function urgency(due, now) {
    const hrs = (due - now) / 36e5;
    if (hrs < 0) return "";
    if (hrs < 24) return "hot";
    if (hrs < 72) return "warm";
    return "";
  }

  const pct = (n, d = 1) => (n == null || !isFinite(n) ? "–" : `${n.toFixed(d).replace(/\.0$/, "")}%`);

  // Stable colour per course, from its name.
  function hue(name) {
    let x = 0;
    for (const ch of String(name || "")) x = (x * 31 + ch.charCodeAt(0)) >>> 0;
    return String((x * 137) % 360);
  }
  const courseTag = (name) =>
    h("span", { class: "course" }, h("span", { class: "cdot", style: { "--hue": hue(name) } }), name);

  // ---------- load / save ----------
  async function load() {
    const s = await store.get(["tasks", "done", "grades", "calUrl", "lastImport", "theme", "gpaBase", "scale"]);
    state.tasks = s.tasks || [];
    state.done = s.done || {};
    state.grades = s.grades || {};
    state.calUrl = s.calUrl || "";
    state.lastImport = s.lastImport || null;
    state.theme = s.theme || "system";
    // One-time fix for Banner rows saved before we knew Banner shows points, not percent.
    let fixed = false;
    for (const g of Object.values(state.grades)) {
      const r = SR.normalizeBanner(g.components || []);
      if (r.changed) { g.components = r.components; fixed = true; }
    }
    if (fixed) await store.set({ grades: state.grades });
    state.gpaBase = s.gpaBase || {};
    state.scale = s.scale || null;
  }

  async function importICS(text, source) {
    const events = SR.parseICS(text);
    if (!events.length) throw new Error("That file has no calendar events in it.");
    const fresh = SR.buildTasks(events);
    const byId = new Map(state.tasks.map((t) => [t.id, t]));
    for (const t of fresh) byId.set(t.id, t);
    state.tasks = [...byId.values()];
    state.lastImport = { at: Date.now(), source, count: fresh.length };
    await store.set({ tasks: state.tasks, lastImport: state.lastImport });
    return fresh.length;
  }

  async function refreshFromUrl() {
    if (!state.calUrl) return null;
    let res;
    try {
      res = await fetch(state.calUrl, { credentials: "omit", cache: "no-store" });
    } catch (_) {
      throw new Error(hasChrome
        ? "Couldn't reach Moodle. Check your connection."
        : "Moodle blocks this link outside the browser extension. On this device, export the .ics file from Moodle and import it in step 1.");
    }
    if (!res.ok) throw new Error(`Moodle answered ${res.status}. The link may have expired.`);
    const text = await res.text();
    if (!text.includes("BEGIN:VCALENDAR")) throw new Error("That link didn't return a calendar.");
    return importICS(text, "link");
  }

  // ---------- render: deadlines ----------
  const when = (t) => t.dueAt ?? t.opensAt ?? Infinity;

  function renderDeadlines() {
    const now = Date.now();
    const has = state.tasks.length > 0;
    $("#emptyDeadlines").classList.toggle("hidden", has);
    $("#deadlinesView").classList.toggle("hidden", !has);
    $("#todayLabel").textContent = fmtLong.format(now);

    const allUpcoming = state.tasks.filter((t) => when(t) >= now && !state.done[t.id]);
    const weekAll = allUpcoming.filter((t) => when(t) - now < 7 * 864e5);
    $("#navDeadlineCount").textContent = weekAll.length ? String(weekAll.length) : "";
    if (!has) return;

    // course filter chips
    const courses = [...new Set(state.tasks.map((t) => t.course))].sort();
    if (!courses.includes(state.filter)) state.filter = "";
    const countFor = (c) => allUpcoming.filter((t) => !c || t.course === c).length;
    const chip = (value, label) =>
      h("button", {
        class: "fchip", type: "button", "aria-pressed": String(state.filter === value),
        onclick: () => { state.filter = value; renderDeadlines(); },
      },
      value ? h("span", { class: "cdot", style: { "--hue": hue(value) } }) : null,
      label, h("span", { class: "n" }, String(countFor(value))));
    $("#courseChips").replaceChildren(chip("", "All courses"), ...courses.map((c) => chip(c, c)));

    const tasks = state.tasks.filter((t) => !state.filter || t.course === state.filter);
    const upcoming = tasks.filter((t) => when(t) >= now && !state.done[t.id]);

    // summary tiles
    const groups = { today: [], tomorrow: [], week: [], later: [], past: [] };
    for (const t of tasks) groups[SR.bucket(t, now)].push(t);
    const open = (list) => list.filter((t) => !state.done[t.id]);
    const dueToday = open(groups.today).length;
    const week = upcoming.filter((t) => when(t) - now < 7 * 864e5);
    const weekWeight = week.reduce((s, t) => s + (t.weightOf ? 0 : t.weight || 0), 0);
    const doneCount = tasks.filter((t) => state.done[t.id]).length;
    const tile = (k, v, unit, cls) =>
      h("div", { class: "tile" + (cls ? " " + cls : "") }, h("div", { class: "k" }, k), h("div", { class: "v" }, v, unit ? h("small", {}, unit) : null));
    $("#summaryTiles").replaceChildren(
      tile("Due today", String(dueToday), dueToday === 1 ? "item" : "items", dueToday ? "hot" : ""),
      tile("Next 7 days", String(week.length), week.length === 1 ? "item" : "items"),
      tile("Grade at stake this week", pct(weekWeight, 0), "of courses"),
      tile("Marked done", String(doneCount), `of ${tasks.length}`)
    );

    // Do next: top 3 upcoming, not done, ranked by urgency x weight
    const top = [...upcoming].sort((a, b) => SR.priority(b, now) - SR.priority(a, now)).slice(0, 3);
    $("#doNext").replaceChildren(
      ...(top.length
        ? top.map((t, i) => card(t, now, i))
        : [h("div", { class: "calm" }, icon("check"), "Nothing urgent. Enjoy it.")])
    );

    // grouped list
    const labels = { today: "Today", tomorrow: "Tomorrow", week: "This week", later: "Later" };
    const wrap = $("#groups");
    wrap.replaceChildren();
    for (const key of ["today", "tomorrow", "week", "later"]) {
      const list = groups[key].sort((a, b) => when(a) - when(b));
      if (!list.length) continue;
      wrap.appendChild(h("div", { class: "group" },
        h("div", { class: "group-head" }, h("h3", {}, labels[key]), h("span", { class: "line" }), h("span", { class: "n" }, String(list.length))),
        h("div", { class: "list" }, list.map((t) => item(t, now)))));
    }
    const past = groups.past.sort((a, b) => when(b) - when(a));
    $("#pastCount").textContent = `(${past.length})`;
    $("#pastWrap").classList.toggle("hidden", !past.length);
    $("#pastList").replaceChildren(...(past.length ? [h("div", { class: "list" }, past.map((t) => item(t, now)))] : []));
  }

  function weightBadge(t) {
    if (t.weight == null) return null;
    return t.weightOf
      ? h("span", { class: "weight small", title: `${t.weight}% of ${t.weightOf}` }, `${t.weight}% of ${t.weightOf}`)
      : h("span", { class: "weight", title: "Share of your course grade" }, `${t.weight}%`);
  }

  function card(t, now, rank) {
    const due = t.dueAt ?? t.opensAt;
    const p = relParts(due, now);
    const u = urgency(due, now);
    return h("article", { class: ["card", rank === 0 ? "first" : "", u].filter(Boolean).join(" ") },
      h("span", { class: "rank" }, `#${rank + 1}`),
      h("div", { class: "countdown" },
        h("span", { class: "num" }, String(p.num)),
        h("span", { class: "unit" }, p.unit),
        h("span", { class: "lbl" }, t.dueAt ? "until due" : "until it opens")),
      h("div", { class: "title" }, t.title),
      h("div", { class: "meta" }, courseTag(t.course), weightBadge(t)),
      h("div", { class: "meta foot" },
        h("span", {}, (t.dueAt ? "Due " : "Opens ") + fmtWhen(due)),
        t.opensAt && t.dueAt
          ? (t.opensAt > now ? h("span", {}, `Opens ${fmtWhen(t.opensAt)}`) : h("span", { class: "open-now" }, "Open now"))
          : null)
    );
  }

  function item(t, now) {
    const due = t.dueAt ?? t.opensAt;
    const done = !!state.done[t.id];
    const u = done ? "" : urgency(due, now);
    const d = new Date(due);
    return h("div", { class: "item" + (done ? " done" : "") },
      h("input", {
        type: "checkbox", class: "check", checked: done, title: "Mark as done", "aria-label": `Mark "${t.title}" as done`,
        onchange: async (e) => {
          if (e.target.checked) state.done[t.id] = Date.now(); else delete state.done[t.id];
          await store.set({ done: state.done });
          renderDeadlines();
        },
      }),
      h("div", { class: "date", "aria-hidden": "true" },
        h("span", { class: "d" }, String(d.getDate())),
        h("span", { class: "w" }, fmtWeekday.format(d))),
      h("div", { class: "body" },
        h("div", { class: "title" }, t.title),
        h("div", { class: "meta" },
          courseTag(t.course),
          weightBadge(t),
          t.opensAt && t.dueAt ? h("span", {}, `Opens ${fmtWhen(t.opensAt)}`) : null),
        t.notes ? h("details", {}, h("summary", {}, "Details"), h("p", {}, t.notes)) : null
      ),
      h("div", { class: "right" },
        h("span", { class: "pill" + (u ? " " + u : "") }, relative(due, now)),
        h("span", { class: "at" }, (t.dueAt ? "Due " : "Opens ") + fmtTime.format(due)))
    );
  }

  // ---------- render: grades ----------
  // Convert any raw Banner rows (from any source, any time) to real percents.
  function fixBanner() {
    let fixed = false;
    for (const g of Object.values(state.grades)) {
      const r = SR.normalizeBanner(g.components || []);
      if (r.changed) { g.components = r.components; fixed = true; }
      const sy = SR.applySyllabus(g.code, g.components);
      if (sy.changed) { g.components = sy.components; fixed = true; }
      const dd = SR.dedupeGroups(g.components);
      if (dd.changed) { g.components = dd.components; fixed = true; }
    }
    if (fixed) store.set({ grades: state.grades });
  }

  function renderGrades() {
    fixBanner();
    const list = Object.values(state.grades).sort((a, b) => a.code.localeCompare(b.code));
    $("#emptyGrades").classList.toggle("hidden", list.length > 0);
    $("#navGradeCount").textContent = list.length ? String(list.length) : "";
    $("#gradeCards").replaceChildren(...list.map(gradeCard));
    renderGpa(list);
  }

  // Groups the student has opened (resets on reload: collapsed by default).
  const expanded = new Set();

  async function saveGrades() { await store.set({ grades: state.grades }); }

  function ring(value, target) {
    const r = 58, c = 2 * Math.PI * r;
    const v = value == null ? 0 : Math.max(0, Math.min(value, 100));
    const color = value == null ? "var(--line)" : value >= target ? "var(--ok)" : value >= target - 10 ? "var(--warn)" : "var(--bad)";
    const s = svg({ viewBox: "0 0 140 140", "aria-hidden": "true" },
      svgEl("circle", { class: "track", cx: 70, cy: 70, r }),
      svgEl("circle", { class: "val", cx: 70, cy: 70, r, "stroke-dasharray": c, "stroke-dashoffset": c * (1 - v / 100) }));
    return h("div", { class: "ring", style: { "--rc": color }, role: "img", "aria-label": `Average on graded work: ${pct(value)}` },
      s,
      h("div", { class: "center" }, h("b", {}, pct(value, 0)), h("span", {}, "average so far")));
  }

  const scale = () => state.scale || SR.DEFAULT_SCALE;
  const isNum = (v) => v !== null && v !== undefined && v !== "" && !isNaN(Number(v));
  const num = (n) => (n == null || !isFinite(n) ? "–" : n.toFixed(1).replace(/\.0$/, ""));
  // AUM transcripts show GPA to 3 decimals, truncated (Student Handbook 2.1.4).
  const gp = (n) => (n == null || !isFinite(n) ? "–" : (Math.floor(n * 1000 + 1e-9) / 1000).toFixed(3));
  const names = (items) => {
    const n = items.map((c) => c.name || "unnamed item");
    return n.length <= 2 ? n.join(" and ") : `${n.slice(0, -1).join(", ")} and ${n[n.length - 1]}`;
  };

  // What grade this course will count as in the GPA estimate, and why.
  function courseOutcome(g) {
    const target = g.target ?? 80;
    const flat = SR.flatten(g.components);
    if (!flat.length) return { percent: target, basis: "target" };
    const p = SR.predictSummary(flat, target);
    if (p.projectedFinal != null) return { percent: p.projectedFinal, basis: p.predictedPoints > 0 || flat.some((c) => !isNum(c.score)) ? "predicted" : "final" };
    if (p.neededOnOpen <= 100) return { percent: Math.max(target, p.projectedSoFar), basis: "target" };
    return { percent: p.bestCase, basis: "best" };
  }
  const BASIS = { final: "Final", predicted: "Your prediction", target: "If you hit target", best: "Best possible" };

  function progressBar(g, p, target) {
    const scaleMax = Math.max(p.totalWeight, 100) || 100;
    let gradedW = 0, predW = 0;
    for (const c of SR.flatten(g.components)) {
      const w = Number(c.weight) || 0;
      if (isNum(c.score)) gradedW += w; else if (isNum(c.predicted)) predW += w;
    }
    const got = Math.max(p.pointsSoFar, 0);
    const pred = Math.max(p.predictedPoints, 0);
    const lost = Math.max(gradedW - p.pointsSoFar, 0) + Math.max(predW - p.predictedPoints, 0);
    const left = p.openWeight;
    const w = (n) => `${(n / scaleMax) * 100}%`;
    return h("div", { class: "bar-wrap" },
      h("div", { class: "bar", role: "img", "aria-label": `${pct(got)} locked in, ${pct(pred)} predicted, ${pct(lost)} lost, ${pct(left, 0)} open, target ${pct(target, 0)}` },
        h("span", { class: "seg got", style: { width: w(got) } }),
        h("span", { class: "seg pred", style: { width: w(pred) } }),
        h("span", { class: "seg lost", style: { width: w(lost) } }),
        h("span", { class: "seg left", style: { width: w(left) } }),
        h("span", { class: "mark", style: { left: w(Math.min(target, scaleMax)) } }, h("span", {}, `Target ${pct(target, 0)}`))),
      h("div", { class: "legend" },
        h("span", { class: "got" }, h("i"), "Locked in ", h("b", {}, pct(got))),
        pred ? h("span", { class: "pred" }, h("i"), "Predicted ", h("b", {}, pct(pred))) : null,
        h("span", { class: "lost" }, h("i"), "Lost ", h("b", {}, pct(lost))),
        h("span", { class: "left" }, h("i"), "Still open ", h("b", {}, pct(left, 0))),
        h("span", {}, "Best possible ", h("b", {}, pct(p.bestCase))))
    );
  }

  function gradeCard(g) {
    const target = g.target ?? 80;
    // Keep auto-filled groups in step with Banner's running total (before any maths).
    for (const c of g.components) {
      if (!c.autoFill || !Array.isArray(c.items) || !c.items.length) continue;
      const fill = SR.fillFromPoints(c.points, c.weight, c.items.length);
      c.items.forEach((it, k) => { it.score = fill[k]; if (fill[k] != null) it.predicted = null; });
    }
    const flat = SR.flatten(g.components);
    const s = SR.gradeSummary(flat, target);
    const p = SR.predictSummary(flat, target);
    const L = (n) => { const l = SR.letterFor(n, scale()); return l ? l.letter : "–"; };

    let verdict;
    if (!flat.length) verdict = ["info", "Add this course's grade items (from the syllabus) to see where you stand."];
    else if (Math.abs(p.totalWeight - 100) > 0.01) verdict = ["warn", `Weights add up to ${pct(p.totalWeight)}, not 100%. Check the syllabus so the maths is right.`];
    else if (p.openWeight === 0) {
      const f = p.projectedFinal;
      const pre = p.predictedPoints > 0 || flat.some((c) => !isNum(c.score)) ? "Projected final" : "Final result";
      verdict = [f >= target ? "ok" : "warn", `${pre}: ${pct(f)} (${L(f)}). ${f >= target ? `That meets your ${pct(target, 0)} target.` : `That's ${pct(target - f)} short of ${pct(target, 0)}.`} Clear a prediction to solve for that item instead.`];
    }
    else if (p.neededOnOpen <= 0) verdict = ["ok", `You've already reached ${pct(target, 0)} with what's graded${p.predictedPoints ? " and predicted" : ""}. Nice.`];
    else if (p.neededOnOpen > 100) verdict = ["bad", `${pct(target, 0)} isn't reachable${p.predictedPoints ? " with those predictions" : ""}. The most you can get is ${pct(p.bestCase)} (${L(p.bestCase)}).`];
    else verdict = [p.neededOnOpen > 85 ? "warn" : "ok", `You need ${pct(p.neededOnOpen)} on ${names(p.openItems)} to reach ${pct(target, 0)} (${L(target)}).`];
    const vIcon = { ok: "check", warn: "alert", bad: "x", info: "info" }[verdict[0]];

    const save = (rerender) => saveGrades().then(rerender ? renderGrades : null);
    const weightsOk = Math.abs(p.totalWeight - 100) <= 0.01;

    // "Result" cell for one scored/predicted/open entry worth w% of the course.
    function resultCell(score, predicted, w) {
      if (isNum(score)) return h("span", { class: "need muted" }, `+${num((w * score) / 100)} pts`);
      if (isNum(predicted)) return h("span", { class: "need pred" }, `+${num((w * predicted) / 100)} pts`);
      if (p.neededOnOpen == null || !weightsOk) return h("span", { class: "need muted" }, "–");
      const n = p.neededOnOpen;
      return h("span", { class: "need " + (n > 100 ? "bad" : n > 85 ? "warn" : "ok") }, n <= 0 ? "Any score" : `Need ${pct(n)}`);
    }
    const scoreInput = (obj, label) => h("input", { type: "number", min: 0, max: 150, step: "any", value: obj.score ?? "", placeholder: "Not yet", "aria-label": label,
      onchange: (e) => { obj.score = SR.toNumber(e.target.value); save(true); } });
    const predictInput = (obj, label) => isNum(obj.score)
      ? h("span", { class: "need muted" }, "Graded")
      : h("input", { type: "number", min: 0, max: 150, step: "any", value: obj.predicted ?? "", placeholder: "What if?", class: "predict", "aria-label": label,
          onchange: (e) => { obj.predicted = SR.toNumber(e.target.value); save(true); } });
    const btn = (name, title, onclick) => h("button", { class: "icon-btn" + (name === "plus" ? " add" : ""), title, "aria-label": title, onclick }, icon(name));
    const rowClass = (o) => (isNum(o.score) ? "graded" : isNum(o.predicted) ? "predicted" : "open");

    const rows = [];
    const remove = (c) => { const i = g.components.indexOf(c); if (i >= 0) g.components.splice(i, 1); };
    function renderComponent(c, asSub) {
      const items = Array.isArray(c.items) ? c.items : [];
      const key = `${g.code}::${c.name || ""}::${g.components.indexOf(c)}`;
      const isOpen = expanded.has(key);
      const w = Number(c.weight) || 0;
      const nameInput = h("input", { value: c.name || "", placeholder: "e.g. Quizzes", "aria-label": "Grade item name",
        onchange: (e) => { c.name = e.target.value; c.source = "manual"; save(true); } });
      const weightInput = h("input", { type: "number", min: 0, max: 100, step: "any", value: c.weight ?? "", placeholder: "%", "aria-label": "Weight %",
        onchange: (e) => { c.weight = SR.toNumber(e.target.value); c.source = "manual"; save(true); } });
      const addItem = () => {
        if (!items.length) {
          if (c.partial && c.source === "banner") {
            // Banner GROUP row: its number is points so far, not a score.
            // Split it and spread those points over the items (see fillFromPoints).
            c.splitFrom = c.name;
            c.autoFill = true;
            if (c.points == null && isNum(c.score)) c.points = (Number(c.score) * (Number(c.weight) || 0)) / 100;
            c.items = [{ name: `${c.name || "Item"} 1`, score: null, predicted: null }];
          } else {
            // Turn a single item into a group; keep any score it already had as item 1.
            c.items = [{ name: `${c.name || "Item"} 1`, score: c.score ?? null, predicted: c.predicted ?? null }];
          }
          delete c.score; delete c.predicted; delete c.partial;
        }
        c.items.push({ name: `${c.name || "Item"} ${c.items.length + 1}`, score: null, predicted: null });
        c.source = "manual";
        expanded.add(key);
        save(true);
      };

      if (!items.length) {
        rows.push(h("tr", { class: (asSub ? "sub " : "") + rowClass(c) },
          h("td", {}, nameInput),
          h("td", { class: "n" }, weightInput),
          h("td", { class: "n" }, c.partial
            ? h("div", { class: "partial-wrap" }, scoreInput(c, "Your actual score %"),
                h("button", { class: "partial", type: "button", title: "Banner only gives points earned so far for this group. Click to split it into its items (e.g. GCA 1, GCA 2) so the average is right.", "aria-label": `Split ${c.name} into items`, onclick: addItem }, "Split"))
            : scoreInput(c, "Your actual score %")),
          h("td", { class: "n" }, predictInput(c, "Predicted score %")),
          h("td", { class: "need-cell" }, resultCell(c.score, c.predicted, w)),
          h("td", { class: "x" }, btn("plus", "Split into several items (e.g. Quiz 1, Quiz 2)", addItem),
            btn("trash", "Remove", () => { remove(c); save(true); }))));
        return;
      }

      // Group header row
      const share = w / items.length;
      const graded = items.filter((it) => isNum(it.score));
      const avg = graded.length ? graded.reduce((a, it) => a + Number(it.score), 0) / graded.length : null;
      const pts = items.reduce((a, it) => a + (isNum(it.score) ? share * it.score / 100 : isNum(it.predicted) ? share * it.predicted / 100 : 0), 0);
      const open = items.filter((it) => !isNum(it.score) && !isNum(it.predicted)).length;
      const toggle = () => { if (isOpen) expanded.delete(key); else expanded.add(key); renderGrades(); };
      rows.push(h("tr", { class: "group-row" + (isOpen ? " open" : "") },
        h("td", {}, h("div", { class: "group-name" },
          h("button", { class: "chev", type: "button", "aria-expanded": String(isOpen),
            title: isOpen ? "Hide items" : "Show items", "aria-label": `${isOpen ? "Hide" : "Show"} ${c.name || "group"} items`, onclick: toggle }, icon("chev")),
          nameInput,
          h("button", { class: "group-count", type: "button", onclick: toggle }, `${items.length} items`))),
        h("td", { class: "n" }, weightInput),
        h("td", { class: "n" }, h("span", { class: "avg", title: "Average of graded items" }, avg == null ? "–" : `avg ${num(avg)}`)),
        h("td", { class: "n" }, h("span", { class: "need muted" }, `${graded.length}/${items.length} graded`)),
        h("td", { class: "need-cell" },
          !isOpen && open && weightsOk && p.neededOnOpen != null
            ? h("span", { class: "need " + (p.neededOnOpen > 100 ? "bad" : p.neededOnOpen > 85 ? "warn" : "ok"), title: `${open} item${open > 1 ? "s" : ""} still open` },
                p.neededOnOpen <= 0 ? "Any score" : `Need ${pct(p.neededOnOpen)} ×${open}`)
            : h("span", { class: "need " + (open ? "muted" : "pred") }, `${num(pts)} / ${num(w)} pts`)),
        h("td", { class: "x" }, btn("plus", `Add another ${c.name || "item"}`, addItem),
          btn("trash", "Remove whole group", () => {
            if (items.some((it) => isNum(it.score)) && !confirm(`Remove "${c.name}" and all ${items.length} of its items?`)) return;
            remove(c); save(true);
          }))));

      if (isOpen) items.forEach((it, k) => {
        rows.push(h("tr", { class: "sub " + rowClass(it) },
          h("td", {}, h("input", { value: it.name || "", placeholder: `${c.name || "Item"} ${k + 1}`, "aria-label": "Sub-item name",
            onchange: (e) => { it.name = e.target.value; save(false); } })),
          h("td", { class: "n" }, h("span", { class: "share", title: `${num(w)}% split equally between ${items.length} items` }, `${num(share)}%`)),
          h("td", { class: "n" }, (() => {
            // Typing a real score stops auto-filling this group from Banner's total.
            const el = scoreInput(it, `${it.name} actual score %`);
            el.addEventListener("change", () => { c.autoFill = false; }, { capture: true });
            return el;
          })()),
          h("td", { class: "n" }, predictInput(it, `${it.name} predicted score %`)),
          h("td", { class: "need-cell" }, resultCell(it.score, it.predicted, share)),
          h("td", { class: "x" }, btn("trash", "Remove", () => {
            items.splice(k, 1);
            if (!items.length) delete c.items;
            save(true);
          }))));
      });
    }

    // Numbered items ("GCA 1", "GCA 2", "Assignment 1"...) share one dropdown.
    // Each keeps its own weight; nothing about the saved data changes.
    const stemOf = (n) => {
      const m = /^(.*?)[\s#._-]*(\d+)\s*$/.exec(String(n || "").trim());
      return m && m[1].trim() ? m[1].trim() : null;
    };
    const buckets = new Map();
    for (const c of g.components) {
      if (Array.isArray(c.items) && c.items.length) continue;
      const st = stemOf(c.name);
      if (!st) continue;
      const k = st.toLowerCase();
      if (!buckets.has(k)) buckets.set(k, { stem: st, members: [] });
      buckets.get(k).members.push(c);
    }
    const inAuto = new Set();
    const entries = [];
    for (const b of buckets.values()) {
      if (b.members.length < 2) continue;
      b.members.forEach((m) => inAuto.add(m));
      entries.push({ auto: b, name: b.stem, weight: b.members.reduce((a, m) => a + (Number(m.weight) || 0), 0) });
    }
    for (const c of g.components) {
      if (inAuto.has(c)) continue;
      const w = Array.isArray(c.items) && c.items.length ? Number(c.weight) || 0 : Number(c.weight) || 0;
      entries.push({ c, name: c.name || "", weight: w });
    }
    entries.sort((a, b) => b.weight - a.weight || String(a.name).localeCompare(String(b.name)));

    for (const e of entries) {
      if (e.c) { renderComponent(e.c, false); continue; }
      const { stem, members } = e.auto;
      members.sort((a, b) => String(a.name).localeCompare(String(b.name), undefined, { numeric: true }));
      const key = `${g.code}::auto::${stem.toLowerCase()}`;
      const isOpen = expanded.has(key);
      const wOf = (m) => Number(m.weight) || 0;
      const graded = members.filter((m) => isNum(m.score));
      const gw = graded.reduce((a, m) => a + wOf(m), 0);
      const avg = gw ? graded.reduce((a, m) => a + wOf(m) * Number(m.score), 0) / gw : null;
      const pts = members.reduce((a, m) => a + wOf(m) * (isNum(m.score) ? Number(m.score) : isNum(m.predicted) ? Number(m.predicted) : 0) / 100, 0);
      const open = members.filter((m) => !isNum(m.score) && !isNum(m.predicted)).length;
      const toggle = () => { if (isOpen) expanded.delete(key); else expanded.add(key); renderGrades(); };
      rows.push(h("tr", { class: "group-row" + (isOpen ? " open" : "") },
        h("td", {}, h("div", { class: "group-name" },
          h("button", { class: "chev", type: "button", "aria-expanded": String(isOpen),
            title: isOpen ? "Hide items" : "Show items", "aria-label": `${isOpen ? "Hide" : "Show"} ${stem} items`, onclick: toggle }, icon("chev")),
          h("button", { class: "group-title", type: "button", onclick: toggle }, stem),
          h("button", { class: "group-count", type: "button", onclick: toggle }, `${members.length} items`))),
        h("td", { class: "n" }, h("span", { class: "avg" }, num(e.weight))),
        h("td", { class: "n" }, h("span", { class: "avg", title: "Weighted average of graded items" }, avg == null ? "–" : `avg ${num(avg)}`)),
        h("td", { class: "n" }, h("span", { class: "need muted" }, `${graded.length}/${members.length} graded`)),
        h("td", { class: "need-cell" },
          !isOpen && open && weightsOk && p.neededOnOpen != null
            ? h("span", { class: "need " + (p.neededOnOpen > 100 ? "bad" : p.neededOnOpen > 85 ? "warn" : "ok"), title: `${open} item${open > 1 ? "s" : ""} still open` },
                p.neededOnOpen <= 0 ? "Any score" : `Need ${pct(p.neededOnOpen)} ×${open}`)
            : h("span", { class: "need " + (open ? "muted" : "pred") }, `${num(pts)} / ${num(e.weight)} pts`)),
        h("td", { class: "x" })));
      if (isOpen) members.forEach((m) => renderComponent(m, true));
    }
    if (!rows.length) rows.push(h("tr", { class: "empty-row" }, h("td", { colSpan: 6 }, "No grade items yet.")));

    const out = courseOutcome(g);
    const outL = SR.letterFor(out.percent, scale());
    const fromBanner = g.components.some((c) => c.source === "banner");
    const hasPred = flat.some((c) => !isNum(c.score) && isNum(c.predicted));
    const short = (g.code || "").replace(/\s.*/, "");
    return h("article", { class: "gcard" },
      h("div", { class: "ghead" },
        h("div", { class: "gtitle" },
          h("span", { class: "badge", style: { "--hue": hue(g.title || g.code) }, "aria-hidden": "true" }, short),
          h("div", {},
            h("h3", {}, g.title || g.code),
            h("div", { class: "code" }, g.code))),
        h("div", { class: "gcontrols" },
          h("label", { class: "target" }, "Credits",
            h("input", { type: "number", min: 0, max: 12, step: 1, value: g.credits ?? "", placeholder: "3",
              onchange: (e) => { g.credits = SR.toNumber(e.target.value); save(true); } })),
          h("label", { class: "target" }, "Target",
            h("input", { type: "number", min: 0, max: 100, value: target,
              onchange: (e) => { g.target = SR.toNumber(e.target.value) ?? 80; save(true); } }), "%"))
      ),
      g.components.length
        ? h("div", { class: "gbody" }, ring(s.currentAverage, target), progressBar(g, p, target))
        : null,
      h("div", { class: "verdict " + verdict[0] }, icon(vIcon), h("span", {}, verdict[1])),
      (() => {
        const groups = g.components.filter((c) => c.partial && !(c.items && c.items.length));
        if (!groups.length) return null;
        return h("div", { class: "verdict warn" }, icon("alert"), h("span", {},
          `Banner only gives a running total for ${names(groups)}, so ${groups.length > 1 ? "their averages are" : "its average is"} off. `,
          `Click Split and add one item per ${groups.length > 1 ? "activity" : "activity or lab"} (e.g. 2 GCAs). The points get spread across them, and you can fix each score after.`));
      })(),
      h("div", { class: "comp-wrap" },
        h("table", { class: "comp" },
          h("thead", {}, h("tr", {},
            h("th", {}, "Grade item"), h("th", {}, "Weight %"), h("th", {}, "Actual %"),
            h("th", { title: "Type a score you expect, to see what happens" }, "Predict %"), h("th", {}, "Result"), h("th", {}))),
          h("tbody", {}, rows))),
      h("div", { class: "gfoot" },
        h("div", { class: "gfoot-l" },
          h("button", { class: "btn ghost", onclick: () => { g.components.push({ name: "", weight: null, score: null, source: "manual" }); save(true); } }, "+ Add grade item"),
          hasPred ? h("button", { class: "btn ghost", onclick: () => { g.components.forEach((c) => { delete c.predicted; (c.items || []).forEach((it) => { it.predicted = null; }); }); save(true); } }, "Clear predictions") : null),
        h("span", { class: "gpa-note" }, "Counts in GPA as ",
          h("b", {}, outL ? `${outL.letter} (${outL.points.toFixed(2)})` : "–"),
          ` · ${BASIS[out.basis].toLowerCase()}`)
      ),
      fromBanner ? h("p", { class: "src" }, "Some items imported from AUM Self-Service") : null
    );
  }

  // ---------- GPA panel ----------
  function renderGpa(list) {
    const panel = $("#gpaPanel");
    if (!list.length) { panel.replaceChildren(); return; }
    const rows = list.map((g) => {
      const out = courseOutcome(g);
      const l = SR.letterFor(out.percent, scale());
      return { g, out, l, credits: g.credits, points: l ? l.points : null };
    });
    const sum = SR.gpaSummary(rows, state.gpaBase);
    const missingCredits = rows.filter((r) => !Number(r.credits)).length;
    const saveBase = async (k, v) => { state.gpaBase[k] = SR.toNumber(v); await store.set({ gpaBase: state.gpaBase }); renderGpa(list); };
    const change = sum.change;
    const changeCls = change == null ? "" : change > 0.005 ? "up" : change < -0.005 ? "down" : "";

    panel.replaceChildren(
      h("div", { class: "gpa-top" },
        h("div", { class: "gpa-stats" },
          h("div", { class: "gstat" }, h("div", { class: "k" }, "Predicted term GPA"), h("div", { class: "v" }, gp(sum.termGpa)),
            h("div", { class: "s" }, `${sum.termCredits} credits`)),
          h("div", { class: "gstat" }, h("div", { class: "k" }, "Predicted cumulative GPA"), h("div", { class: "v" }, gp(sum.cumulative)),
            change != null ? h("div", { class: "s delta " + changeCls }, `${change >= 0 ? "▲ +" : "▼ "}${change.toFixed(2)} from ${gp(Number(state.gpaBase.gpa))}`)
              : h("div", { class: "s" }, "Add your current GPA →"))),
        h("div", { class: "gpa-base" },
          h("label", {}, "Current cumulative GPA",
            h("input", { type: "number", min: 0, max: 4, step: "0.01", value: state.gpaBase.gpa ?? "", placeholder: "e.g. 3.25",
              onchange: (e) => saveBase("gpa", e.target.value) })),
          h("label", {}, "Credits already completed",
            h("input", { type: "number", min: 0, step: 1, value: state.gpaBase.credits ?? "", placeholder: "e.g. 30",
              onchange: (e) => saveBase("credits", e.target.value) })))),
      h("table", { class: "gpa-table" },
        h("thead", {}, h("tr", {}, h("th", {}, "Course"), h("th", {}, "Credits"), h("th", {}, "Grade"), h("th", {}, "Letter"), h("th", {}, "Points"), h("th", {}, "Based on"))),
        h("tbody", {}, rows.map((r) => h("tr", {},
          h("td", {}, h("span", { class: "course" }, h("span", { class: "cdot", style: { "--hue": hue(r.g.title || r.g.code) } }), r.g.title || r.g.code)),
          h("td", {}, r.credits ? String(r.credits) : h("span", { class: "need warn" }, "set credits")),
          h("td", { class: "tnum" }, pct(r.out.percent)),
          h("td", {}, h("b", {}, r.l ? r.l.letter : "–")),
          h("td", { class: "tnum" }, r.l ? r.l.points.toFixed(2) : "–"),
          h("td", {}, h("span", { class: "basis " + r.out.basis }, BASIS[r.out.basis])))))),
      missingCredits
        ? h("p", { class: "gpa-foot warn" }, `${missingCredits} course${missingCredits > 1 ? "s have" : " has"} no credits set, so ${missingCredits > 1 ? "they're" : "it's"} left out of the GPA.`)
        : h("p", { class: "gpa-foot" }, "Uses the grade scale in Setup. Check it matches AUM's official scale.")
    );
  }

  // ---------- grade scale editor ----------
  async function saveScale() { await store.set({ scale: state.scale }); renderGrades(); }
  function renderScale() {
    const rows = scale().map((s, i) =>
      h("tr", {},
        h("td", {}, h("input", { value: s.letter, "aria-label": "Letter", onchange: (e) => { edit(i, "letter", e.target.value.trim()); } })),
        h("td", {}, h("input", { type: "number", min: 0, max: 100, step: "any", value: s.min, "aria-label": `Minimum % for ${s.letter}`, onchange: (e) => edit(i, "min", SR.toNumber(e.target.value) ?? 0) })),
        h("td", {}, h("input", { type: "number", min: 0, max: 4.5, step: "0.01", value: s.points, "aria-label": `Grade points for ${s.letter}`, onchange: (e) => edit(i, "points", SR.toNumber(e.target.value) ?? 0) }))));
    function edit(i, k, v) {
      state.scale = scale().map((s) => ({ ...s }));
      state.scale[i][k] = v;
      saveScale();
    }
    $("#scaleEditor").replaceChildren(h("div", { class: "comp-wrap scale" },
      h("table", { class: "comp" },
        h("thead", {}, h("tr", {}, h("th", {}, "Letter"), h("th", {}, "From %"), h("th", {}, "Points"))),
        h("tbody", {}, rows))));
  }
  $("#resetScale").addEventListener("click", async () => { state.scale = null; await store.set({ scale: null }); renderScale(); renderGrades(); });

  // ---------- header / theme ----------
  function renderHeader() {
    const li = state.lastImport;
    $("#lastSync").textContent = li
      ? `Updated ${relative(li.at, Date.now())} · ${state.tasks.length} items`
      : "No calendar imported yet";
    $("#syncDot").classList.toggle("live", !!li);
    $("#calUrl").value = state.calUrl;
  }

  const THEMES = ["system", "light", "dark"];
  function applyTheme() {
    const t = state.theme;
    if (t === "system") document.documentElement.removeAttribute("data-theme");
    else document.documentElement.setAttribute("data-theme", t);
    const btn = $("#themeToggle");
    btn.replaceChildren(icon(t === "light" ? "sun" : t === "dark" ? "moon" : "monitor"),
      h("span", { id: "themeLabel" }, `Theme: ${t}`));
  }
  $("#themeToggle").addEventListener("click", async () => {
    state.theme = THEMES[(THEMES.indexOf(state.theme) + 1) % THEMES.length];
    applyTheme();
    await store.set({ theme: state.theme });
  });

  function renderAll() { renderHeader(); renderDeadlines(); renderGrades(); renderScale(); }

  // ---------- events ----------
  function showTab(name) {
    document.querySelectorAll(".nav button").forEach((b) => {
      const on = b.dataset.tab === name;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", String(on));
    });
    document.querySelectorAll(".tab").forEach((s) => s.classList.toggle("active", s.id === "tab-" + name));
    window.scrollTo(0, 0);
  }
  document.querySelectorAll(".nav button").forEach((b) => b.addEventListener("click", () => showTab(b.dataset.tab)));
  document.querySelectorAll("[data-goto]").forEach((b) => b.addEventListener("click", () => showTab(b.dataset.goto)));

  function setMsg(el, text, kind) { el.textContent = text; el.className = "msg " + (kind || ""); }

  async function handleFile(file) {
    const msg = $("#importMsg");
    try {
      const n = await importICS(await file.text(), "file");
      setMsg(msg, `Imported ${n} items from ${file.name}.`, "ok");
      renderAll();
      showTab("deadlines");
    } catch (e) {
      setMsg(msg, e.message, "err");
    }
  }
  $("#icsFile").addEventListener("change", (e) => e.target.files[0] && handleFile(e.target.files[0]));
  const drop = $("#drop");
  drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("over"); });
  drop.addEventListener("dragleave", () => drop.classList.remove("over"));
  drop.addEventListener("drop", (e) => {
    e.preventDefault(); drop.classList.remove("over");
    if (e.dataTransfer.files[0]) handleFile(e.dataTransfer.files[0]);
  });

  $("#saveUrl").addEventListener("click", async () => {
    const msg = $("#urlMsg");
    const url = $("#calUrl").value.trim();
    if (url && !/^https:\/\/myportal\.aum\.edu\.kw\//.test(url)) {
      setMsg(msg, "That doesn't look like an AUM Moodle calendar link.", "err");
      return;
    }
    state.calUrl = url;
    await store.set({ calUrl: url });
    if (!url) { setMsg(msg, "Link removed.", "ok"); return; }
    try {
      const n = await refreshFromUrl();
      setMsg(msg, `Saved. Pulled ${n} items from Moodle.`, "ok");
      renderAll();
    } catch (e) {
      setMsg(msg, e.message, "err");
    }
  });

  $("#addCourse").addEventListener("submit", async (e) => {
    e.preventDefault();
    const code = SR.courseCode($("#newCode").value.toUpperCase()) || $("#newCode").value.trim().toUpperCase();
    if (!code) return;
    state.grades[code] = state.grades[code] || { code, title: $("#newTitle").value.trim(), components: [], target: 80 };
    await saveGrades();
    e.target.reset();
    renderGrades();
  });

  // ---------- move data between devices ----------
  // The calendar link is left out on purpose: it works like a password.
  const EXPORT_KEYS = ["tasks", "done", "grades", "lastImport", "theme", "gpaBase", "scale"];
  const isObj = (v) => v != null && typeof v === "object" && !Array.isArray(v);
  const VALID = {
    tasks: Array.isArray, done: isObj, grades: isObj, gpaBase: isObj,
    lastImport: (v) => v === null || isObj(v),
    theme: (v) => ["system", "light", "dark"].includes(v),
    scale: (v) => v === null || (Array.isArray(v) && v.every((s) => isObj(s) && typeof s.letter === "string" && isFinite(s.min) && isFinite(s.points))),
  };

  $("#exportData").addEventListener("click", async () => {
    const data = await store.get(EXPORT_KEYS);
    const file = { app: "study-radar", version: 1, exportedAt: new Date().toISOString(), data };
    const blob = new Blob([JSON.stringify(file, null, 2)], { type: "application/json" });
    const a = h("a", { href: URL.createObjectURL(blob), download: `study-radar-${new Date().toISOString().slice(0, 10)}.json` });
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    setMsg($("#moveMsg"), "Exported. Send the file to your other device (AirDrop won't work from Windows: use email to yourself, OneDrive or Google Drive).", "ok");
  });

  $("#importFile").addEventListener("change", async (e) => {
    const f = e.target.files[0];
    e.target.value = "";
    if (!f) return;
    const msg = $("#moveMsg");
    try {
      if (f.size > 5e6) throw new Error("That file is too big to be a Study Radar export.");
      const file = JSON.parse(await f.text());
      if (!isObj(file) || file.app !== "study-radar" || !isObj(file.data)) throw new Error("That isn't a Study Radar export file.");
      const clean = {};
      for (const k of EXPORT_KEYS) if (k in file.data && VALID[k](file.data[k])) clean[k] = file.data[k];
      if (!clean.grades && !clean.tasks) throw new Error("That file has no deadlines or grades in it.");
      if (!confirm("Replace the deadlines, grades and settings on this device with the ones in this file?")) return;
      await store.set(clean);
      await load();
      applyTheme();
      renderAll();
      const nG = Object.keys(state.grades).length, nT = state.tasks.length;
      setMsg(msg, `Imported ${nT} deadline${nT === 1 ? "" : "s"} and ${nG} course${nG === 1 ? "" : "s"}.`, "ok");
    } catch (err) {
      setMsg(msg, err instanceof SyntaxError ? "That file isn't valid JSON." : err.message, "err");
    }
  });

  // Website version (no extension APIs): say what it can't do.
  if (!hasChrome) $("#webNote").classList.remove("hidden");

  $("#clearAll").addEventListener("click", async () => {
    if (!confirm("Delete all deadlines, grades and settings saved by Study Radar?")) return;
    await store.clear();
    state = { tasks: [], done: {}, grades: {}, calUrl: "", lastImport: null, filter: "", theme: "system", gpaBase: {}, scale: null };
    applyTheme();
    renderAll();
  });

  // Live-update when the Banner page saves new grades in another tab.
  if (hasChrome && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener((changes) => {
      if (changes.grades) { state.grades = changes.grades.newValue || {}; renderGrades(); }
    });
  }

  // Refresh the "in 3 h" labels every minute.
  setInterval(() => { renderHeader(); renderDeadlines(); }, 60000);

  // ---------- start ----------
  (async () => {
    await load();
    applyTheme();
    renderAll();
    if (state.calUrl) {
      try { await refreshFromUrl(); renderAll(); } catch (_) { /* keep showing saved data */ }
    }
  })();
})();
