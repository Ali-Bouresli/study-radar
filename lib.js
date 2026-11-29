// Pure logic: calendar parsing, task building, ranking, grade maths.
// No browser APIs here, so it can be tested with Node.
(function (root) {
  "use strict";

  // ---------- .ics parsing ----------
  function unfold(text) {
    return text.replace(/\r\n?/g, "\n").replace(/\n[ \t]/g, "");
  }

  function unescapeText(v) {
    return v
      .replace(/\\n/gi, "\n")
      .replace(/\\,/g, ",")
      .replace(/\\;/g, ";")
      .replace(/\\\\/g, "\\");
  }

  function parseDate(v) {
    const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec((v || "").trim());
    if (!m) return null;
    const [, y, mo, d, h = "0", mi = "0", s = "0", z] = m;
    return z
      ? Date.UTC(+y, +mo - 1, +d, +h, +mi, +s)
      : new Date(+y, +mo - 1, +d, +h, +mi, +s).getTime();
  }

  function parseICS(text) {
    const events = [];
    let cur = null;
    for (const line of unfold(text).split("\n")) {
      if (line === "BEGIN:VEVENT") { cur = {}; continue; }
      if (line === "END:VEVENT") { if (cur) events.push(cur); cur = null; continue; }
      if (!cur) continue;
      const i = line.indexOf(":");
      if (i < 0) continue;
      const name = line.slice(0, i).split(";")[0].toUpperCase();
      cur[name] = line.slice(i + 1);
    }
    return events.map((e) => ({
      uid: e.UID || "",
      summary: unescapeText(e.SUMMARY || "").trim(),
      description: unescapeText(e.DESCRIPTION || "").trim(),
      category: unescapeText(e.CATEGORIES || "").trim(),
      start: parseDate(e.DTSTART),
    }));
  }

  // ---------- course + weight helpers ----------
  function courseCode(text) {
    const m = /\b([A-Z]{2,5})\s?(\d{3}[A-Z]?)\b/.exec(text || "");
    return m ? m[1] + " " + m[2] : "";
  }

  function courseName(category) {
    // "General Chemistry I - CHM115 - M17 - Fall 2026" -> "General Chemistry I"
    return (category || "").split(" - ")[0].trim() || "Other";
  }

  // "(5%)" -> {weight:5}, "(10 % of Lab Report)" -> {weight:10, of:"Lab Report"}
  function parseWeight(title) {
    const m = /\(([^()]*?)(\d+(?:\.\d+)?)\s*%\s*(?:of\s+([^()]+?))?\s*\)/i.exec(title || "");
    if (!m) return { weight: null, of: null };
    return { weight: parseFloat(m[2]), of: m[3] ? m[3].trim() : null };
  }

  const SUFFIX = /\s+(opens|closes|is due|due|ends|starts)$/i;

  // Merge Moodle's "X opens" / "X closes" pairs into one task.
  function buildTasks(events) {
    const map = new Map();
    for (const ev of events) {
      if (!ev.start) continue;
      const m = SUFFIX.exec(ev.summary);
      const kind = m ? m[1].toLowerCase() : "due";
      const base = m ? ev.summary.slice(0, m.index).trim() : ev.summary;
      const key = ev.category + "||" + base;
      if (!map.has(key)) {
        const w = parseWeight(base);
        map.set(key, {
          id: key,
          title: base,
          course: courseName(ev.category),
          code: courseCode(ev.category) || courseCode(base),
          opensAt: null,
          dueAt: null,
          weight: w.weight,
          weightOf: w.of,
          notes: ev.description,
        });
      }
      const t = map.get(key);
      if (kind === "opens" || kind === "starts") t.opensAt = ev.start;
      else t.dueAt = ev.start;
      if (!t.notes && ev.description) t.notes = ev.description;
    }
    return [...map.values()];
  }

  // Bigger = do it sooner. Weight matters, closeness matters more.
  function priority(task, now) {
    const when = task.dueAt ?? task.opensAt;
    if (when == null) return 0;
    const hours = Math.max((when - now) / 36e5, 1);
    let importance = task.weight ?? 3; // unknown weight treated as a small item
    if (task.weightOf) importance = importance * 0.3; // "% of a component", not of the course
    return importance / hours;
  }

  function bucket(task, now) {
    const when = task.dueAt ?? task.opensAt;
    if (when == null) return "later";
    if (when < now) return "past";
    const startOfToday = new Date(now); startOfToday.setHours(0, 0, 0, 0);
    const days = (when - startOfToday.getTime()) / 864e5;
    if (days < 1) return "today";
    if (days < 2) return "tomorrow";
    if (days < 7) return "week";
    return "later";
  }

  // ---------- grade maths ----------
  // components: [{name, weight (% of course), score (% earned) or null}]
  function gradeSummary(components, target) {
    let total = 0, graded = 0, points = 0;
    for (const c of components) {
      const w = Number(c.weight) || 0;
      total += w;
      if (c.score !== null && c.score !== "" && !isNaN(Number(c.score))) {
        graded += w;
        points += (w * Number(c.score)) / 100;
      }
    }
    const remaining = Math.max(total - graded, 0);
    const current = graded > 0 ? (points / graded) * 100 : null;
    let needed = null;
    if (target != null && remaining > 0) needed = ((target - points) / remaining) * 100;
    return {
      totalWeight: total,
      gradedWeight: graded,
      remainingWeight: remaining,
      pointsSoFar: points,      // % of the whole course already locked in
      currentAverage: current,  // average on what's been graded
      maxPossible: points + remaining,
      neededOnRest: needed,     // average needed on the rest to hit target
    };
  }

  function toNumber(text) {
    if (text == null) return null;
    const s = String(text).trim();
    if (!s) return null;
    const frac = /^(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/.exec(s);
    if (frac) return (parseFloat(frac[1]) / parseFloat(frac[2])) * 100;
    const n = parseFloat(s.replace(/[%,\s]/g, ""));
    return isNaN(n) ? null : n;
  }

  // ---------- grade groups ----------
  // A component can hold sub-items, e.g. "Quizzes 15%" with Quiz 1..5.
  // The group's weight is split equally between its sub-items, so the
  // maths below always works on a flat list.
  function flatten(components) {
    const out = [];
    for (const c of components || []) {
      const items = Array.isArray(c.items) ? c.items : [];
      if (!items.length) { out.push(c); continue; }
      const share = (Number(c.weight) || 0) / items.length;
      items.forEach((it, k) => out.push({
        name: it.name || `${c.name || "Item"} ${k + 1}`,
        weight: share,
        score: it.score ?? null,
        predicted: it.predicted ?? null,
        group: c.name || "",
      }));
    }
    return out;
  }

  // ---------- Banner score scale ----------
  // AUM Banner component rows carry two numbers:
  //   score column      "96/100"  -> the real percentage
  //   percentage column  14.4     -> weighted points (96% x weight 15)
  // The reader saves the score column as `rawScore` and the percentage column as
  // `score`. Convert every Banner row to a real percent, once (`pointsChecked`).
  // GROUP rows have no score column; their points are turned into a percent of
  // the group weight, which may only cover the parts graded so far.
  function bannerPercent(r) {
    const frac = /^\s*(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)\s*$/.exec(r.rawScore || "");
    if (frac && Number(frac[2]) > 0) return Math.round((Number(frac[1]) / Number(frac[2])) * 10000) / 100;
    if (isNum(r.score) && Number(r.weight) > 0) return Math.round((Number(r.score) / Number(r.weight)) * 10000) / 100;
    return null;
  }
  // ---------- syllabus structure ----------
  // From the Fall 2026 syllabi: Banner rows that are really several equal items.
  // Key = course code, then Banner row name -> item names (weight split equally).
  const SYLLABI = {
    "CHM 115": {
      "Graded Class Assignments": ["GCA 1", "GCA 2"],                        // 2 x 10%
      "Lab Assignments": ["Lab 1", "Lab 2", "Lab 3", "Lab 4", "Lab 5"],      // 5 x 4%
    },
    "ENGR 131": {
      "Graded Class Activity": ["GCA 1", "GCA 2"],                           // 2 x 15%
      "Labs": ["Lab 1", "Lab 2", "Lab 3"],                                   // 3 x 15%
      "Final Project": ["PD1 (presentation)", "PD2 (code demo)"],            // 2 x 10%
    },
  };

  // Banner sometimes lists a group's items ("Lab 1", "GCA 2"...) as well as the
  // GROUP total row. Then the GROUP rows, and any split we made from them, are
  // duplicates: drop them when the remaining rows add up to 100%.
  function dedupeGroups(components) {
    const rows = components || [];
    const groupish = (c) => c.splitFrom || (c.source === "banner" && String(c.type || "").toUpperCase() === "GROUP");
    if (!rows.some(groupish)) return { components: rows, changed: false };
    const w = (list) => list.reduce((a, c) => a + (Number(c.weight) || 0), 0);
    const rest = rows.filter((c) => !groupish(c));
    if (w(rows) > 100.01 && Math.abs(w(rest) - 100) < 0.01) return { components: rest, changed: true };
    return { components: rows, changed: false };
  }

  // Split Banner rows the syllabus says are groups. Banner's points so far are
  // kept on the group and spread over the items (fillFromPoints).
  function applySyllabus(code, components) {
    const preset = SYLLABI[code];
    const rows = components || [];
    if (!preset) return { components: rows, changed: false };
    let changed = false;
    const out = rows.map((c) => {
      const names = preset[c.name];
      if (!names || (Array.isArray(c.items) && c.items.length) || c.source !== "banner") return c;
      changed = true;
      const n = { ...c, splitFrom: c.name, autoFill: true, source: "manual",
        items: names.map((name) => ({ name, score: null, predicted: null })) };
      n.points = isNum(c.points) ? Number(c.points)
        : isNum(c.score) ? (Number(c.score) * (Number(c.weight) || 0)) / 100 : null;
      delete n.score; delete n.predicted; delete n.partial;
      return n;
    });
    return { components: out, changed };
  }

  // Banner GROUP rows (e.g. "Graded Class Activity", weight 30, 13.95 pts) only
  // give points earned so far. Once the student says how many items the group
  // has, fill the items in order: 13.95 pts over 2 items of 15% -> [93, null].
  function fillFromPoints(points, weight, n) {
    const out = [];
    if (!(n > 0)) return out;
    const share = (Number(weight) || 0) / n;
    let left = Number(points) || 0;
    for (let k = 0; k < n; k++) {
      if (left > 1e-9 && share > 0) {
        const s = Math.min(100, (left / share) * 100);
        out.push(Math.round(s * 100) / 100);
        left -= (share * s) / 100;
      } else out.push(null);
    }
    return out;
  }

  function normalizeBanner(components) {
    const rows = components || [];
    if (!rows.some((r) => r.source === "banner" && !r.pointsChecked)) return { components: rows, changed: false };
    const out = rows.map((r) => {
      if (r.source !== "banner" || r.pointsChecked) return r;
      const n = { ...r, pointsChecked: true, points: isNum(r.score) ? Number(r.score) : null, score: bannerPercent(r) };
      if (String(r.type || "").toUpperCase() === "GROUP" && n.score != null) n.partial = true; // running total, maybe only part graded
      return n;
    });
    return { components: out, changed: true };
  }

  // ---------- predictions ----------
  const isNum = (v) => v !== null && v !== undefined && v !== "" && !isNaN(Number(v));

  // Like gradeSummary, but ungraded items can carry a `predicted` score (%).
  // Items with neither score nor prediction are "open": we solve for the
  // average needed on them to reach the target.
  function predictSummary(components, target) {
    let total = 0, points = 0, predPoints = 0, openWeight = 0;
    const open = [];
    for (const c of components) {
      const w = Number(c.weight) || 0;
      total += w;
      if (isNum(c.score)) points += (w * Number(c.score)) / 100;
      else if (isNum(c.predicted)) predPoints += (w * Number(c.predicted)) / 100;
      else { openWeight += w; open.push(c); }
    }
    const projectedSoFar = points + predPoints;
    let neededOnOpen = null;
    if (target != null && openWeight > 0) neededOnOpen = ((target - projectedSoFar) / openWeight) * 100;
    return {
      totalWeight: total,
      pointsSoFar: points,
      predictedPoints: predPoints,
      openWeight,
      openItems: open,
      projectedSoFar,                                  // graded + predicted, % of course
      projectedFinal: openWeight === 0 ? projectedSoFar : null, // known only when nothing is open
      neededOnOpen,                                    // avg % needed on open items to hit target
      bestCase: projectedSoFar + openWeight,
    };
  }

  // ---------- GPA ----------
  // AUM Student Handbook, section 2.1.1 "Grading table" (undergraduate).
  const DEFAULT_SCALE = [
    { letter: "A", min: 93.5, points: 4.0 },
    { letter: "A-", min: 87.5, points: 3.67 },
    { letter: "B+", min: 83.5, points: 3.33 },
    { letter: "B", min: 80.5, points: 3.0 },
    { letter: "B-", min: 77.5, points: 2.67 },
    { letter: "C+", min: 73.5, points: 2.33 },
    { letter: "C", min: 70.5, points: 2.0 },
    { letter: "C-", min: 67.5, points: 1.67 },
    { letter: "D+", min: 63.5, points: 1.33 },
    { letter: "D", min: 59.5, points: 1.0 },
    { letter: "F", min: 0, points: 0.0 },
  ];

  function letterFor(percent, scale) {
    if (!isNum(percent)) return null;
    const sorted = [...(scale || DEFAULT_SCALE)].sort((a, b) => b.min - a.min);
    for (const s of sorted) if (Number(percent) >= s.min) return s;
    return sorted[sorted.length - 1] || null;
  }

  // courses: [{credits, points}]; base: {gpa, credits} already completed.
  function gpaSummary(courses, base) {
    let cr = 0, qp = 0;
    for (const c of courses) {
      const k = Number(c.credits) || 0;
      if (!k || !isNum(c.points)) continue;
      cr += k; qp += k * Number(c.points);
    }
    const term = cr ? qp / cr : null;
    const baseCr = Number(base && base.credits) || 0;
    const baseGpa = base && isNum(base.gpa) ? Number(base.gpa) : null;
    let cumulative = null;
    if (baseGpa != null && baseCr > 0) cumulative = (baseGpa * baseCr + qp) / (baseCr + cr);
    else if (term != null) cumulative = term;
    return { termCredits: cr, termGpa: term, cumulative, change: baseGpa != null && cumulative != null ? cumulative - baseGpa : null };
  }

  root.SR = { parseICS, buildTasks, priority, bucket, parseWeight, courseCode, courseName, gradeSummary, toNumber,
    predictSummary, letterFor, gpaSummary, flatten, normalizeBanner, fillFromPoints, applySyllabus, dedupeGroups, SYLLABI, DEFAULT_SCALE };
  if (typeof module !== "undefined") module.exports = root.SR;
})(typeof globalThis !== "undefined" ? globalThis : this);
