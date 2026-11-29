// Runs only on AUM's Banner "Student Grades" page.
// Reads your course list and any component grades you open, and saves them
// to this browser's extension storage. Nothing is sent anywhere.
(function () {
  "use strict";

  const cell = (row, prop) => {
    const td = row.querySelector(`td[data-property="${prop}"]`);
    if (!td) return "";
    const clone = td.cloneNode(true);
    clone.querySelectorAll(".sr-only").forEach((n) => n.remove());
    return clone.textContent.replace(/\s+/g, " ").trim();
  };

  const num = (text) => {
    const s = (text || "").trim();
    if (!s) return null;
    const frac = /^(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/.exec(s);
    if (frac) return (parseFloat(frac[1]) / parseFloat(frac[2])) * 100;
    const n = parseFloat(s.replace(/[%,\s]/g, ""));
    return isNaN(n) ? null : n;
  };

  const codeOf = (text) => {
    const m = /\b([A-Z]{2,5})\s?(\d{3}[A-Z]?)\b/.exec(text || "");
    return m ? m[1] + " " + m[2] : "";
  };

  function readCourses() {
    const out = [];
    document.querySelectorAll("tr").forEach((row) => {
      const subject = cell(row, "subjectCode");
      const title = cell(row, "courseTitle");
      if (!subject || !title) return;
      const code = codeOf(subject);
      if (!code) return;
      out.push({ code, title, credits: num(cell(row, "hoursAttempted")) });
    });
    return out;
  }

  function readComponents() {
    const span = document.querySelector("#courses-readonly-span, #select2-chosen-6");
    const code = codeOf(span ? span.textContent : "");
    if (!code) return null;
    const rows = [];
    document.querySelectorAll("tr").forEach((row) => {
      if (!row.querySelector('td[data-property="weight"]')) return;
      const name = cell(row, "name");
      if (!name) return;
      const score = cell(row, "score");
      const pct = cell(row, "percentage");
      rows.push({
        name,
        type: cell(row, "description"),
        weight: num(cell(row, "weight")),
        // Prefer an explicit percentage; fall back to the score column.
        score: num(pct) ?? (/[\/%]/.test(score) ? num(score) : null),
        rawScore: score,
        source: "banner",
      });
    });
    return rows.length ? { code, components: rows } : null;
  }

  let toastTimer;
  function toast(msg) {
    let el = document.getElementById("study-radar-toast");
    if (!el) {
      el = document.createElement("div");
      el.id = "study-radar-toast";
      el.style.cssText =
        "position:fixed;bottom:20px;right:20px;z-index:2147483647;background:#1d2433;color:#fff;" +
        "font:14px system-ui,sans-serif;padding:10px 14px;border-radius:10px;box-shadow:0 6px 20px rgba(0,0,0,.25)";
      document.body.appendChild(el);
    }
    el.textContent = "Study Radar: " + msg;
    el.style.display = "block";
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (el.style.display = "none"), 3500);
  }

  async function sync() {
    const courses = readCourses();
    const comps = readComponents();
    if (!courses.length && !comps) return;

    const { grades = {} } = await chrome.storage.local.get("grades");
    let changed = false;
    for (const c of courses) {
      const g = grades[c.code] || { code: c.code, components: [], target: 80 };
      if (g.title !== c.title || g.credits !== c.credits) {
        g.title = c.title; g.credits = c.credits; changed = true;
      }
      grades[c.code] = g;
    }
    let msg = "";
    if (comps) {
      const g = grades[comps.code] || { code: comps.code, components: [], target: 80 };
      const manual = g.components.filter((x) => x.source !== "banner");
      // Banner gives points out of the weight; convert to percent (see lib.js).
      const fresh = globalThis.SR ? globalThis.SR.normalizeBanner(comps.components).components : comps.components;
      // Keep any "what if" predictions the student typed on Banner rows.
      const oldByName = new Map(g.components.filter((x) => x.source === "banner").map((x) => [x.name, x]));
      for (const r of fresh) {
        const old = oldByName.get(r.name);
        if (old && old.predicted != null && r.score == null) r.predicted = old.predicted;
      }
      // A GROUP row the student split into items: refresh its points, don't re-add it.
      const splitByName = new Map(manual.filter((x) => x.splitFrom).map((x) => [x.splitFrom, x]));
      const kept = fresh.filter((r) => {
        const m = splitByName.get(r.name);
        if (!m) return true;
        if (r.points != null) m.points = r.points;
        return false;
      });
      let next = [...kept, ...manual];
      // Banner listed the items as well as GROUP totals: keep only the items.
      if (globalThis.SR) next = globalThis.SR.dedupeGroups(next).components;
      if (JSON.stringify(next) !== JSON.stringify(g.components)) {
        g.components = next; changed = true;
        msg = `saved ${comps.components.length} grade items for ${comps.code}`;
      }
      grades[comps.code] = g;
    }
    if (changed) {
      await chrome.storage.local.set({ grades, gradesUpdatedAt: Date.now() });
      toast(msg || `found ${courses.length} courses. Click "Components" on a course to import its grades.`);
    }
  }

  let t;
  const schedule = () => { clearTimeout(t); t = setTimeout(sync, 600); };
  new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true });
  schedule();
})();
