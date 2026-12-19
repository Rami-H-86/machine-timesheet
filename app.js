/* Machine Timesheet - Wialon app
 * Builds the machine timesheet (working / idling / total hours, working day, location)
 * from the Wialon report template "TIMESHEET DATA" and exports XLSX + PDF
 * in the layout of TIMESHEET_TEMPLATE-_TELEMATICS_1.xlsx.
 */

/* ===================== CONFIG ===================== */
const CONFIG = {
  RESOURCE_NAME: "Colas Main",        // resource that holds the template
  RESOURCE_ID: 30024666,              // used if the name is not found
  TEMPLATE_NAME: "TIMESHEET DATA",    // Phase 1 template
  TEMPLATE_ID: 7,                     // used if the name is not found
  PRODUCTIVITY_SENSOR: "productivity",// paver sensor name (case-insensitive)
  WORKING_DAY_MIN: 60,                // total >= 1:00 -> working day
  TZ_OFFSET_SEC: 4 * 3600,            // Asia/Dubai, UTC+4, no DST
  TZ_LABEL: "UTC+4 (Asia/Dubai)",
  WIALON_TZ: 0x08003840,              // same zone in Wialon's encoding (UTC+4, no DST)
  DEFAULT_API: "https://hst-api.wialon.com",
  APP_NAME: "machine-timesheet",
  ROWS_PAGE: 1000                     // report rows fetched per request
};

/* ===================== PURE LOGIC (no Wialon, testable) ===================== */
const TSCore = (() => {
  const DAY = 86400;

  // "2:05:07" or "1 days 2:05:07" -> seconds
  function parseDur(s) {
    if (typeof s !== "string") return 0;
    let days = 0, m = s.match(/(\d+)\s*days?\s+(.*)/);
    if (m) { days = +m[1]; s = m[2]; }
    const p = s.trim().split(":").map(Number);
    if (p.some(isNaN)) return 0;
    while (p.length < 3) p.unshift(0);
    return days * DAY + p[0] * 3600 + p[1] * 60 + p[2];
  }

  // local day index helpers (days counted in the configured time zone)
  const dayStart = (unix, tz) => Math.floor((unix + tz) / DAY) * DAY - tz;
  function dateKey(unix, tz) {
    const d = new Date((unix + tz) * 1000);
    return d.toISOString().slice(0, 10);
  }
  // "2026-12-01" -> unix of 00:00 local
  function keyToUnix(key, tz) {
    const [y, m, d] = key.split("-").map(Number);
    return Date.UTC(y, m - 1, d) / 1000 - tz;
  }
  function dayKeys(fromKey, toKey, tz) {
    const out = [];
    for (let t = keyToUnix(fromKey, tz); t <= keyToUnix(toKey, tz); t += DAY) out.push(dateKey(t, tz));
    return out;
  }

  // split [b,e) at local midnights -> [{key,b,e}]
  function splitByDay(b, e, tz) {
    const parts = [];
    let s = b;
    while (s < e) {
      const next = dayStart(s, tz) + DAY;
      const end = Math.min(e, next);
      parts.push({ key: dateKey(s, tz), b: s, e: end });
      s = end;
    }
    return parts;
  }

  // merge overlapping intervals
  function merge(list) {
    const a = list.filter(x => x.e > x.b).sort((x, y) => x.b - y.b);
    const out = [];
    for (const x of a) {
      const last = out[out.length - 1];
      if (last && x.b <= last.e) last.e = Math.max(last.e, x.e);
      else out.push({ b: x.b, e: x.e });
    }
    return out;
  }
  function overlap(a, b) { return Math.max(0, Math.min(a.e, b.e) - Math.max(a.b, b.b)); }
  function overlapWithSet(iv, set) { let s = 0; for (const x of set) s += overlap(iv, x); return s; }

  /**
   * Build one machine's day rows.
   * data = { engine:[{b,e,dur,move,stay,loc}], prod:[{b,e}], zones:[{name,b,e}] }
   * opts = { fromKey, toKey, tz, isPaver, thresholdMin }
   */
  function buildDays(data, opts) {
    const { fromKey, toKey, tz, isPaver, thresholdMin } = opts;
    const keys = dayKeys(fromKey, toKey, tz);
    const days = {};
    for (const k of keys) days[k] = { date: k, total: 0, move: 0, stay: 0, prodIn: 0, prodRaw: 0, firstLoc: null, firstT: Infinity, zones: {} };
    const engineParts = [];

    // engine intervals -> split at midnight; motion/idle split in proportion (only for intervals crossing midnight)
    for (const iv of data.engine) {
      const span = iv.e - iv.b;
      if (span <= 0) continue;
      const scale = iv.dur > 0 ? iv.dur / span : 1;
      for (const p of splitByDay(iv.b, iv.e, tz)) {
        const d = days[p.key]; if (!d) continue;
        const frac = (p.e - p.b) / span;
        d.total += (p.e - p.b) * scale;
        d.move += iv.move * frac;
        d.stay += iv.stay * frac;
        if (p.b < d.firstT) { d.firstT = p.b; d.firstLoc = iv.loc || ""; }
        engineParts.push({ key: p.key, b: p.b, e: p.e });
      }
    }
    const engineSet = merge(engineParts);

    // paver: productivity ON only counts inside engine hours
    let prodOutside = 0;
    if (isPaver) {
      for (const pv of merge(data.prod || [])) {
        for (const p of splitByDay(pv.b, pv.e, tz)) {
          const d = days[p.key]; if (!d) continue;
          const inside = overlapWithSet(p, engineSet);
          d.prodIn += inside;
          d.prodRaw += p.e - p.b;
          prodOutside += (p.e - p.b) - inside;
        }
      }
    }

    // geofences: engine hours inside each geofence per day
    for (const z of data.zones || []) {
      for (const p of splitByDay(z.b, z.e, tz)) {
        const d = days[p.key]; if (!d) continue;
        const eh = overlapWithSet(p, engineSet);
        if (eh > 0) d.zones[z.name] = (d.zones[z.name] || 0) + eh;
      }
    }

    // rules -> rows (whole minutes; total = working + idling)
    const rows = keys.map(k => {
      const d = days[k];
      const totalMin = Math.round(d.total / 60);
      let workMin = Math.round((isPaver ? d.prodIn : d.move) / 60);
      workMin = Math.min(workMin, totalMin);
      const idleMin = totalMin - workMin;
      let location = "";
      if (totalMin > 0 || d.total > 0) {
        const z = Object.entries(d.zones).sort((a, b) => b[1] - a[1])[0];
        location = z ? z[0] : shortAddress(d.firstLoc);
      }
      return {
        date: k, workMin, idleMin, totalMin,
        workingDay: totalMin >= thresholdMin ? "YES" : "NO",
        location,
        prodRawMin: Math.round(d.prodRaw / 60)
      };
    });
    const workingDays = rows.filter(r => r.workingDay === "YES").length;
    return { rows, workingDays, prodOutsideMin: Math.round(prodOutside / 60) };
  }

  // "15.12.2026 12:01:39" or "2026-12-15 12:01:39" (local time) -> unix
  function parseLocal(str, tz) {
    if (typeof str !== "string") return undefined;
    let m = str.match(/(\d{1,2})\.(\d{1,2})\.(\d{4})\D+(\d{1,2}):(\d{2}):(\d{2})/), y, mo, d;
    if (m) { d = +m[1]; mo = +m[2]; y = +m[3]; } else {
      m = str.match(/(\d{4})-(\d{1,2})-(\d{1,2})\D+(\d{1,2}):(\d{2}):(\d{2})/);
      if (!m) return undefined; y = +m[1]; mo = +m[2]; d = +m[3];
    }
    return Date.UTC(y, mo - 1, d, +m[4], +m[5], +m[6]) / 1000 - tz;
  }

  /**
   * Report tables -> intervals. tables = [{name, cols:[column keys], rows:[{c:[cells]}]}]
   * A time cell is {t,v} (v = unix) or sometimes plain text; the duration fills a missing end.
   */
  function rowsToData(tables, tz) {
    const data = { engine: [], prod: [], zones: [] };
    const txt = c => (c && typeof c === "object") ? (c.t || "") : (c == null ? "" : String(c));
    const time = c => (c && typeof c === "object" && c.v) ? c.v : parseLocal(txt(c), tz);
    for (const tb of tables) {
      const ix = k => tb.cols.indexOf(k);
      const cell = (row, k) => ix(k) >= 0 ? row.c[ix(k)] : undefined;
      for (const row of tb.rows) {
        const dur = parseDur(txt(cell(row, tb.name === "unit_zones_visit" ? "duration_in" : "duration")));
        let b = time(cell(row, "time_begin")), e = time(cell(row, "time_end"));
        if (b == null && e != null && dur) b = e - dur;
        if (e == null && b != null && dur) e = b + dur;
        if (b == null || e == null || e <= b) continue;
        if (tb.name === "unit_engine_hours") {
          data.engine.push({ b, e, dur, move: parseDur(txt(cell(row, "duration_move"))), stay: parseDur(txt(cell(row, "duration_stay"))), loc: txt(cell(row, "location_begin")) });
        } else if (tb.name === "unit_digital_sensors") {
          data.prod.push({ b, e });
        } else if (tb.name === "unit_zones_visit") {
          data.zones.push({ name: txt(cell(row, "zone_name")), b, e });
        }
      }
    }
    return data;
  }

  // "Centro Camino 11, Wadi Al Safa 5, Dubai, UAE" -> "Centro Camino 11, Wadi Al Safa 5"
  const EMIRATES = ["dubai", "sharjah", "ajman", "abu dhabi", "umm al quwain", "ras al khaimah", "fujairah"];
  function shortAddress(a) {
    const p = String(a || "").split(",").map(x => x.trim()).filter(Boolean);
    if (p.length > 1 && /^(uae|united arab emirates)$/i.test(p[p.length - 1])) p.pop();
    if (p.length > 1 && EMIRATES.includes(p[p.length - 1].toLowerCase())) p.pop();
    return p.join(", ");
  }

  const hhmm = min => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;

  // Excel sheet name: <=31 chars, no : \ / ? * [ ], unique
  function sheetName(name, used) {
    let base = String(name).replace(/[:\\\/\?\*\[\]]/g, "-").replace(/^'+|'+$/g, "").trim() || "Sheet";
    base = base.slice(0, 31);
    let n = base, i = 2;
    while (used.has(n.toLowerCase())) { const suf = ` (${i++})`; n = base.slice(0, 31 - suf.length) + suf; }
    used.add(n.toLowerCase());
    return n;
  }

  const natural = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });

  return { parseDur, parseLocal, shortAddress, rowsToData, dayKeys, dateKey, keyToUnix, splitByDay, merge, buildDays, hhmm, sheetName, natural };
})();

if (typeof module !== "undefined") module.exports = { TSCore, CONFIG };

/* ===================== BROWSER APP ===================== */
if (typeof window !== "undefined") (function () {
  const $ = id => document.getElementById(id);
  const state = { units: [], groups: [], tpl: null, resId: null, results: null };

  function log(msg, cls) {
    const el = $("status"); el.textContent = msg; el.className = cls || "";
  }
  function loadScript(src) {
    return new Promise((ok, fail) => {
      const s = document.createElement("script");
      s.src = src; s.onload = ok; s.onerror = () => fail(new Error("Cannot load " + src));
      document.head.appendChild(s);
    });
  }
  // Remote API call through the Wialon JS SDK (handles cross-domain)
  function call(svc, params) {
    return new Promise((ok, fail) => {
      wialon.core.Remote.getInstance().remoteCall(svc, params || {}, (code, data) => {
        if (code) fail(new Error(`${svc}: Wialon error ${code}${data && data.reason ? " (" + data.reason + ")" : ""}`));
        else ok(data);
      });
    });
  }

  /* ---------- login with the session Wialon passes to the app ---------- */
  async function login() {
    const q = new URLSearchParams(location.search);
    let base = q.get("baseUrl") || CONFIG.DEFAULT_API;
    if (!/^https?:\/\//.test(base)) base = "https://" + base;
    await loadScript(base.replace(/\/$/, "") + "/wsdk/script/wialon.js");
    const sess = wialon.core.Session.getInstance();
    sess.initSession(base, CONFIG.APP_NAME);
    await new Promise((ok, fail) => {
      const done = code => code ? fail(new Error("Wialon login failed (error " + code + "). Open the app from Wialon.")) : ok();
      if (q.get("authHash")) sess.loginAuthHash(q.get("authHash"), done);
      else if (q.get("sid")) sess.duplicate(q.get("sid"), q.get("user") || "", true, done);
      else fail(new Error("No Wialon session. Open this app from Wialon (Apps menu)."));
    });
    return sess.getCurrUser().getName();
  }

  /* ---------- load units, groups and the template ---------- */
  async function loadItems() {
    const search = (type, flags, mask) => call("core/search_items", {
      spec: { itemsType: type, propName: "sys_name", propValueMask: mask || "*", sortType: "sys_name" },
      force: 1, flags, from: 0, to: 0
    }).then(r => r.items || []);
    // 0x1 base, 0x400 last message, 0x1000 sensors
    state.units = (await search("avl_unit", 0x1 | 0x400 | 0x1000)).sort((a, b) => TSCore.natural(a.nm, b.nm));
    state.groups = await search("avl_unit_group", 0x1);
    const res = await search("avl_resource", 0x1 | 0x2000);
    let r = res.find(x => x.nm === CONFIG.RESOURCE_NAME) || res.find(x => x.id === CONFIG.RESOURCE_ID);
    if (!r) throw new Error(`Resource "${CONFIG.RESOURCE_NAME}" not found for this user.`);
    const t = Object.values(r.rep || {}).find(x => x.n === CONFIG.TEMPLATE_NAME) || (r.rep || {})[CONFIG.TEMPLATE_ID];
    if (!t) throw new Error(`Template "${CONFIG.TEMPLATE_NAME}" not found in ${r.nm}.`);
    const full = await call("report/get_report_data", { itemId: r.id, col: [t.id], flags: 0 });
    state.resId = r.id;
    state.tpl = full[0];
  }

  // Copy of the saved template with grouping removed -> one row per interval
  function detailTemplate() {
    const tpl = JSON.parse(JSON.stringify(state.tpl));
    tpl.id = 0;
    for (const t of tpl.tbl) {
      const p = t.p ? JSON.parse(t.p) : {};
      delete p.grouping;
      t.p = JSON.stringify(p);
      t.f = t.f & ~0x1;
    }
    return tpl;
  }

  async function fetchRows(index, count) {
    const out = [];
    for (let from = 0; from < count; from += CONFIG.ROWS_PAGE) {
      const to = Math.min(count, from + CONFIG.ROWS_PAGE) - 1;
      const rows = await call("report/select_result_rows", { tableIndex: index, config: { type: "range", data: { from, to, level: 0 } } });
      out.push(...rows);
    }
    return out;
  }

  // Run the template for one unit and turn rows into intervals
  async function unitData(unit, t0, t1) {
    const tpl = detailTemplate();
    const colsOf = name => { const t = tpl.tbl.find(x => x.n === name); return t && t.c ? JSON.parse(t.c) : []; };
    await call("report/cleanup_result", {});
    await call("render/set_locale", { tzOffset: CONFIG.WIALON_TZ, language: "en", formatDate: "%Y-%m-%E %H:%M:%S" });
    const r = await call("report/exec_report", {
      reportResourceId: state.resId, reportTemplateId: 0, reportTemplate: tpl,
      reportObjectId: unit.id, reportObjectSecId: 0, interval: { from: t0, to: t1, flags: 0 }
    });
    const tables = [];
    const list = (r.reportResult && r.reportResult.tables) || [];
    for (let i = 0; i < list.length; i++) {
      if (!list[i].rows) continue;
      tables.push({ name: list[i].name, cols: colsOf(list[i].name), rows: await fetchRows(i, list[i].rows) });
    }
    const data = TSCore.rowsToData(tables, CONFIG.TZ_OFFSET_SEC);
    await call("report/cleanup_result", {});
    return data;
  }

  /* ---------- run ---------- */
  async function run() {
    const ids = [...document.querySelectorAll("#units input:checked")].map(x => +x.value);
    const fromKey = $("from").value, toKey = $("to").value;
    if (!ids.length) return log("Pick at least one machine.", "err");
    if (!fromKey || !toKey || fromKey > toKey) return log("Check the period.", "err");
    const tz = CONFIG.TZ_OFFSET_SEC;
    const t0 = TSCore.keyToUnix(fromKey, tz), t1 = TSCore.keyToUnix(toKey, tz) + 86399;
    $("run").disabled = true;
    const machines = [], warnings = [];
    try {
      const units = state.units.filter(u => ids.includes(u.id));
      for (let i = 0; i < units.length; i++) {
        const u = units[i];
        log(`Running ${i + 1}/${units.length}: ${u.nm} ...`);
        const sens = Object.values(u.sens || {});
        const isPaver = sens.some(s => (s.n || "").trim().toLowerCase() === CONFIG.PRODUCTIVITY_SENSOR);
        const hasIgn = sens.some(s => s.t === "engine operation");
        const data = await unitData(u, t0, t1);
        const res = TSCore.buildDays(data, { fromKey, toKey, tz, isPaver, thresholdMin: CONFIG.WORKING_DAY_MIN });
        machines.push({ name: u.nm, isPaver, ...res });
        if (!hasIgn) warnings.push(`${u.nm}: no ignition (engine operation) sensor, so engine hours are 0.`);
        const last = u.lmsg && u.lmsg.t;
        if (!data.engine.length && (!last || last < t0)) warnings.push(`${u.nm}: no messages in the period${last ? " (last message " + new Date(last * 1000).toISOString().slice(0, 10) + ")" : ""}.`);
        if (isPaver && res.prodOutsideMin > 0) warnings.push(`${u.nm}: productivity ON for ${TSCore.hhmm(res.prodOutsideMin)} while the engine was off (not counted).`);
        for (const r of res.rows) if (isPaver && r.prodRawMin > r.totalMin) warnings.push(`${u.nm} ${r.date}: productivity ${TSCore.hhmm(r.prodRawMin)} is longer than engine hours ${TSCore.hhmm(r.totalMin)}.`);
      }
      machines.sort((a, b) => TSCore.natural(a.name, b.name));
      state.results = { fromKey, toKey, machines, warnings };
      render();
      log(`Done: ${machines.length} machine(s).`, "ok");
    } catch (e) {
      log(e.message, "err");
    } finally {
      $("run").disabled = false;
    }
  }

  /* ---------- preview ---------- */
  function fmtDate(key) {
    const d = new Date(key + "T00:00:00Z");
    return d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
  }
  function el(tag, text, cls) { const e = document.createElement(tag); if (text != null) e.textContent = text; if (cls) e.className = cls; return e; }
  function table(head, rows) {
    const t = el("table"); const tr = el("tr");
    head.forEach(h => tr.appendChild(el("th", h))); t.appendChild(tr);
    rows.forEach(r => { const x = el("tr"); r.forEach(c => x.appendChild(el("td", c))); t.appendChild(x); });
    return t;
  }
  function render() {
    const { fromKey, toKey, machines, warnings } = state.results;
    const out = $("preview"); out.replaceChildren();
    const w = $("warnings"); w.replaceChildren();
    warnings.forEach(x => w.appendChild(el("li", x)));
    $("warnbox").hidden = !warnings.length;
    out.appendChild(el("h2", "FLEET - TIMESHEET SUMMARY"));
    out.appendChild(el("p", `PERIOD FROM ${fmtDate(fromKey)}  PERIOD TO ${fmtDate(toKey)}`));
    out.appendChild(table(["FLEET ID", "WORKING DAYS - SELECTED PERIOD"], machines.map(m => [m.name, String(m.workingDays)])));
    for (const m of machines) {
      out.appendChild(el("h2", "EQUIPMENT TIMESHEET BREAKDOWN"));
      out.appendChild(el("p", `FLEET ID ${m.name}${m.isPaver ? " (paver)" : ""} · NO OF WORKING DAYS ${m.workingDays}`));
      out.appendChild(table(COLS, m.rows.map(r => [fmtDate(r.date), TSCore.hhmm(r.totalMin), TSCore.hhmm(r.idleMin), TSCore.hhmm(r.workMin), r.workingDay, r.location])));
    }
    $("export").hidden = false;
  }

  /* ---------- XLSX (ExcelJS) ---------- */
  const HDR_FILL = { type: "pattern", pattern: "solid", fgColor: { argb: "FFD9E1F2" } };
  const BORDER = { top: { style: "thin" }, left: { style: "thin" }, bottom: { style: "thin" }, right: { style: "thin" } };
  const xDate = key => { const [y, m, d] = key.split("-").map(Number); return new Date(Date.UTC(y, m - 1, d)); };
  const DATE_FMT = "d-mmm", DAY_FMT = "ddd d-mmm", TIME_FMT = "[h]:mm";
  // breakdown columns (order requested by Rami, 19 Dec 2026)
  const COLS = ["DATE", "TOTAL HOURS", "IDLING HOURS", "ACTIVE HOURS", "WORKING DAY", "LOCATION"];

  function title(ws, text) {
    ws.pageSetup = { paperSize: 9, orientation: "portrait", fitToPage: true, fitToWidth: 1, fitToHeight: 0 };
    ws.mergeCells("C1:G1");
    const c = ws.getCell("C1"); c.value = text; c.font = { bold: true, size: 14 }; c.alignment = { horizontal: "center" };
  }
  function label(ws, addr, text) { const c = ws.getCell(addr); c.value = text; c.font = { bold: true }; }
  function dateCell(ws, addr, key) { const c = ws.getCell(addr); c.value = xDate(key); c.numFmt = DATE_FMT; c.alignment = { horizontal: "left" }; }
  function headerRow(ws, rowNo, firstCol, labels) {
    labels.forEach((t, i) => { const c = ws.getRow(rowNo).getCell(firstCol + i); c.value = t; c.font = { bold: true }; c.fill = HDR_FILL; c.border = BORDER; c.alignment = { horizontal: "center", vertical: "middle", wrapText: true }; });
  }
  // writes day rows starting at startRow; firstCol = column of DATE; returns last row
  function dayRows(ws, startRow, firstCol, rows, fleetName) {
    let r = startRow;
    for (const d of rows) {
      const row = ws.getRow(r);
      let c = firstCol;
      if (fleetName != null) { row.getCell(c - 1).value = fleetName; row.getCell(c - 1).border = BORDER; }
      const L = n => ws.getColumn(firstCol + n).letter;
      row.getCell(c).value = xDate(d.date); row.getCell(c).numFmt = DAY_FMT;
      row.getCell(c + 1).value = { formula: `${L(2)}${r}+${L(3)}${r}`, result: d.totalMin / 1440 }; // TOTAL = IDLING + ACTIVE
      row.getCell(c + 2).value = d.idleMin / 1440;                                                  // IDLING
      row.getCell(c + 3).value = d.workMin / 1440;                                                  // ACTIVE (working)
      row.getCell(c + 4).value = { formula: `IF(ROUND(${L(1)}${r}*1440,0)>=${CONFIG.WORKING_DAY_MIN},"YES","NO")`, result: d.workingDay };
      row.getCell(c + 5).value = d.location;
      for (let k = 1; k <= 3; k++) row.getCell(c + k).numFmt = TIME_FMT;
      for (let k = 0; k <= 5; k++) { row.getCell(c + k).border = BORDER; if (k < 5) row.getCell(c + k).alignment = { horizontal: "center" }; }
      r++;
    }
    return r - 1;
  }

  async function exportXlsx() {
    const { fromKey, toKey, machines } = state.results;
    const layout = $("layout").value;
    const wb = new ExcelJS.Workbook();
    const used = new Set(["fleet summary", "all machines"]);
    const sum = wb.addWorksheet("FLEET SUMMARY");
    title(sum, "FLEET - TIMESHEET SUMMARY");
    label(sum, "C3", "PERIOD FROM"); dateCell(sum, "D3", fromKey);
    label(sum, "E3", "PERIOD TO"); dateCell(sum, "F3", toKey);
    headerRow(sum, 5, 3, ["FLEET ID", "WORKING DAYS - SELECTED PERIOD"]);
    sum.getColumn(3).width = 28; sum.getColumn(4).width = 34; sum.getColumn(5).width = 14; sum.getColumn(6).width = 12;
    const sumRefs = {};

    if (layout !== "one") {
      for (const m of machines) {
        const name = TSCore.sheetName(m.name, used);
        const ws = wb.addWorksheet(name);
        title(ws, "EQUIPMENT TIMESHEET BREAKDOWN");
        label(ws, "C3", "FLEET ID"); ws.getCell("D3").value = m.name;
        label(ws, "C4", "PERIOD FROM"); dateCell(ws, "D4", fromKey);
        label(ws, "E4", "PERIOD TO"); dateCell(ws, "F4", toKey);
        label(ws, "C5", "NO OF WORKING DAYS");
        headerRow(ws, 7, 2, COLS);
        const last = dayRows(ws, 8, 2, m.rows);
        const cnt = ws.getCell(`F${last + 1}`);
        cnt.value = { formula: `COUNTIF(F8:F${last},"YES")`, result: m.workingDays }; cnt.font = { bold: true }; cnt.border = BORDER; cnt.alignment = { horizontal: "center" };
        ws.getCell("D5").value = { formula: `F${last + 1}`, result: m.workingDays };
        ws.getCell("D5").alignment = { horizontal: "left" };
        [3, 14, 14, 14, 14, 14, 55].forEach((w, i) => ws.getColumn(i + 1).width = w);
        ws.getColumn(3).width = 22;
        ws.views = [{ state: "frozen", ySplit: 7 }];
        sumRefs[m.name] = `'${name.replace(/'/g, "''")}'!F8:F${last}`;
      }
    }
    if (layout !== "per") {
      const ws = wb.addWorksheet("ALL MACHINES");
      title(ws, "EQUIPMENT TIMESHEET BREAKDOWN");
      label(ws, "C4", "PERIOD FROM"); dateCell(ws, "D4", fromKey);
      label(ws, "E4", "PERIOD TO"); dateCell(ws, "F4", toKey);
      headerRow(ws, 7, 2, ["FLEET ID", ...COLS]);
      let r = 8;
      for (const m of machines) {
        const first = r;
        r = dayRows(ws, r, 3, m.rows, m.name) + 1;
        if (!sumRefs[m.name]) sumRefs[m.name] = { range: `'ALL MACHINES'!G${first}:G${r - 1}` };
      }
      [3, 26, 14, 14, 14, 14, 14, 55].forEach((w, i) => ws.getColumn(i + 1).width = w);
      ws.views = [{ state: "frozen", ySplit: 7 }];
    }
    machines.forEach((m, i) => {
      const row = sum.getRow(6 + i);
      row.getCell(3).value = m.name; row.getCell(3).border = BORDER;
      const ref = typeof sumRefs[m.name] === "string" ? sumRefs[m.name] : sumRefs[m.name].range;
      row.getCell(4).value = { formula: `COUNTIF(${ref},"YES")`, result: m.workingDays };
      row.getCell(4).border = BORDER; row.getCell(4).alignment = { horizontal: "center" };
    });
    const buf = await wb.xlsx.writeBuffer();
    download(new Blob([buf], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }), `TIMESHEET_${fromKey}_${toKey}.xlsx`);
  }

  /* ---------- PDF (jsPDF + AutoTable) ---------- */
  function exportPdf() {
    const { fromKey, toKey, machines } = state.results;
    const layout = $("layout").value;
    const doc = new window.jspdf.jsPDF({ orientation: "portrait", unit: "mm", format: "a4" });
    const head = { fillColor: [217, 225, 242], textColor: 0, fontStyle: "bold" };
    const period = `PERIOD FROM ${fmtDate(fromKey)}    PERIOD TO ${fmtDate(toKey)}`;
    const top = (t, sub) => { doc.setFontSize(14); doc.setFont(undefined, "bold"); doc.text(t, 105, 15, { align: "center" }); doc.setFontSize(10); doc.setFont(undefined, "normal"); sub.forEach((s, i) => doc.text(s, 14, 24 + i * 6)); };
    top("FLEET - TIMESHEET SUMMARY", [period]);
    doc.autoTable({ startY: 32, head: [["FLEET ID", "WORKING DAYS - SELECTED PERIOD"]], body: machines.map(m => [m.name, m.workingDays]), headStyles: head, theme: "grid" });
    const cols = COLS;
    const line = r => [fmtDate(r.date), TSCore.hhmm(r.totalMin), TSCore.hhmm(r.idleMin), TSCore.hhmm(r.workMin), r.workingDay, r.location];
    if (layout !== "one") for (const m of machines) {
      doc.addPage();
      top("EQUIPMENT TIMESHEET BREAKDOWN", [`FLEET ID ${m.name}`, period, `NO OF WORKING DAYS ${m.workingDays}`]);
      doc.autoTable({ startY: 44, head: [cols], body: m.rows.map(line), foot: [["", "", "", "", String(m.workingDays), ""]], headStyles: head, footStyles: head, theme: "grid", styles: { fontSize: 8, cellPadding: 1.2 }, columnStyles: { 5: { cellWidth: 70 } } });
    }
    if (layout !== "per") {
      doc.addPage();
      top("EQUIPMENT TIMESHEET BREAKDOWN", ["ALL MACHINES", period]);
      const body = [];
      machines.forEach(m => m.rows.forEach(r => body.push([m.name, ...line(r)])));
      doc.autoTable({ startY: 38, head: [["FLEET ID", ...cols]], body, headStyles: head, theme: "grid", styles: { fontSize: 7, cellPadding: 1 }, columnStyles: { 6: { cellWidth: 55 } } });
    }
    doc.save(`TIMESHEET_${fromKey}_${toKey}.pdf`);
  }

  function download(blob, name) {
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }

  /* ---------- UI setup ---------- */
  function fillUnits() {
    const box = $("units"); box.replaceChildren();
    for (const u of state.units) {
      const lab = el("label"); const cb = el("input"); cb.type = "checkbox"; cb.value = u.id;
      lab.appendChild(cb); lab.appendChild(document.createTextNode(" " + u.nm)); box.appendChild(lab);
    }
    const g = $("group");
    for (const gr of state.groups) { const o = el("option", gr.nm); o.value = gr.id; g.appendChild(o); }
    g.addEventListener("change", () => {
      const gr = state.groups.find(x => x.id === +g.value);
      const set = new Set(gr ? gr.u : []);
      document.querySelectorAll("#units input").forEach(cb => cb.checked = set.has(+cb.value));
    });
    $("all").addEventListener("click", () => document.querySelectorAll("#units input").forEach(cb => cb.checked = true));
    $("none").addEventListener("click", () => document.querySelectorAll("#units input").forEach(cb => cb.checked = false));
  }
  function defaultPeriod() {
    const now = new Date(Date.now() + CONFIG.TZ_OFFSET_SEC * 1000);
    const y = now.getUTCFullYear(), m = now.getUTCMonth();
    $("from").value = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
    $("to").value = new Date(Date.UTC(y, m + 1, 0)).toISOString().slice(0, 10);
  }

  // exposed for troubleshooting from the browser console
  window.TimesheetApp = { state, render, exportXlsx, exportPdf };

  window.addEventListener("DOMContentLoaded", async () => {
    defaultPeriod();
    $("tz").textContent = CONFIG.TZ_LABEL;
    $("run").addEventListener("click", run);
    $("xlsx").addEventListener("click", () => exportXlsx().catch(e => log(e.message, "err")));
    $("pdf").addEventListener("click", () => { try { exportPdf(); } catch (e) { log(e.message, "err"); } });
    try {
      log("Signing in to Wialon ...");
      const user = await login();
      log("Loading machines ...");
      await loadItems();
      fillUnits();
      $("user").textContent = user;
      log(`Ready. Template "${state.tpl.n}" loaded.`, "ok");
      $("run").disabled = false;
    } catch (e) {
      log(e.message, "err");
    }
  });
})();
