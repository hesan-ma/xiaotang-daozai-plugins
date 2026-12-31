/*
 * 续费管家 · 岛仔插件入口（SDK API 1）
 *
 * 作者：鹤三 · 插件 ID：hesan.renewal-butler
 *
 * 宿主每次调用都会从头执行本脚本：脚本变量不会跨调用保留，
 * 需要记住的内容（已付记录、已提醒记录、已付历史）全部放进返回值的 storage。
 *
 * 入口函数：
 *   refresh(input)  -> 定时刷新，返回 card / marker / pinned / status / notice / canvas / storage
 *   action(input)   -> 状态页点击（记已付、取消/恢复、撤销），返回同结构
 */

var DAY_MS = 86400000;
var STORAGE_VERSION = 1;

var CYCLES = {
  weekly: { label: "每周", months: 0 },
  monthly: { label: "每月", months: 1 },
  quarterly: { label: "每季度", months: 3 },
  semiannual: { label: "每半年", months: 6 },
  yearly: { label: "每年", months: 12 },
  once: { label: "一次性", months: 0 }
};

/* 币种表：symbol 为展示符号，decimals 为小数位；汇率一律换算到「基准货币」 */
var CURRENCIES = {
  CNY: { symbol: "¥", name: "人民币", decimals: 2 },
  USD: { symbol: "$", name: "美元", decimals: 2 },
  EUR: { symbol: "€", name: "欧元", decimals: 2 },
  JPY: { symbol: "JP¥", name: "日元", decimals: 0 },
  HKD: { symbol: "HK$", name: "港币", decimals: 2 },
  GBP: { symbol: "£", name: "英镑", decimals: 2 }
};

/* ---------- 日期与格式化工具（全部按 UTC 做纯日期运算，避免夏令时误差） ---------- */

function pad2(n) {
  return n < 10 ? "0" + n : "" + n;
}

function parseDate(text) {
  if (typeof text !== "string") return null;
  var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text.trim());
  if (!m) return null;
  var y = Number(m[1]);
  var mo = Number(m[2]);
  var d = Number(m[3]);
  var t = Date.UTC(y, mo - 1, d);
  var dt = new Date(t);
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return t;
}

function formatDate(ms) {
  var d = new Date(ms);
  return d.getUTCFullYear() + "-" + pad2(d.getUTCMonth() + 1) + "-" + pad2(d.getUTCDate());
}

function monthKey(ms) {
  var d = new Date(ms);
  return d.getUTCFullYear() + "-" + pad2(d.getUTCMonth() + 1);
}

function dateLabel(ms, todayMs) {
  var d = new Date(ms);
  var t = new Date(todayMs);
  var md = (d.getUTCMonth() + 1) + "月" + d.getUTCDate() + "日";
  return d.getUTCFullYear() === t.getUTCFullYear() ? md : d.getUTCFullYear() + "年" + md;
}

function addMonthsClamped(anchorMs, months) {
  var d = new Date(anchorMs);
  var total = d.getUTCFullYear() * 12 + d.getUTCMonth() + months;
  var ny = Math.floor(total / 12);
  var nm = total - ny * 12;
  var lastDay = new Date(Date.UTC(ny, nm + 1, 0)).getUTCDate();
  return Date.UTC(ny, nm, Math.min(d.getUTCDate(), lastDay));
}

/* 某个周期锚点的第 k 次到期日 */
function occurrence(anchorMs, cycle, k) {
  if (cycle === "weekly") return anchorMs + 7 * k * DAY_MS;
  var step = CYCLES[cycle].months;
  if (step <= 0) return anchorMs;
  return addMonthsClamped(anchorMs, step * k);
}

/* 不早于 target 的第一次到期日（只用于循环周期） */
function nextOccurrence(anchorMs, cycle, targetMs) {
  if (cycle === "weekly") {
    var k = Math.ceil((targetMs - anchorMs) / (7 * DAY_MS));
    if (k < 0) k = 0;
    return occurrence(anchorMs, cycle, k);
  }
  var step = CYCLES[cycle].months;
  var a = new Date(anchorMs);
  var t = new Date(targetMs);
  var diffMonths = (t.getUTCFullYear() - a.getUTCFullYear()) * 12 + (t.getUTCMonth() - a.getUTCMonth());
  var n = Math.floor(diffMonths / step);
  if (n < 0) n = 0;
  while (occurrence(anchorMs, cycle, n) < targetMs) n++;
  while (n > 0 && occurrence(anchorMs, cycle, n - 1) >= targetMs) n--;
  return occurrence(anchorMs, cycle, n);
}

/* [fromMs, toMs] 区间内的全部到期日（用于年度支出图），一次性项目只取锚点 */
function occurrencesInRange(anchorMs, cycle, fromMs, toMs) {
  var out = [];
  if (cycle === "once") {
    if (anchorMs >= fromMs && anchorMs <= toMs) out.push(anchorMs);
    return out;
  }
  var k = 0;
  if (cycle === "weekly") {
    k = Math.ceil((fromMs - anchorMs) / (7 * DAY_MS));
    if (k < 0) k = 0;
  } else {
    var step = CYCLES[cycle].months;
    var a = new Date(anchorMs);
    var f = new Date(fromMs);
    var diff = (f.getUTCFullYear() - a.getUTCFullYear()) * 12 + (f.getUTCMonth() - a.getUTCMonth());
    k = Math.floor(diff / step);
    if (k < 0) k = 0;
    while (k > 0 && occurrence(anchorMs, cycle, k - 1) >= fromMs) k--;
    while (occurrence(anchorMs, cycle, k) < fromMs) k++;
  }
  var guard = 0;
  while (guard < 600) {
    var t = occurrence(anchorMs, cycle, k);
    if (t > toMs) break;
    if (t >= fromMs) out.push(t);
    k++;
    guard++;
  }
  return out;
}

function truncate(text, max) {
  var chars = Array.from(String(text == null ? "" : text));
  if (chars.length <= max) return chars.join("");
  return chars.slice(0, max).join("");
}

function money(value, currency) {
  var info = CURRENCIES[currency] || CURRENCIES.CNY;
  var n = Number(value);
  if (!isFinite(n)) n = 0;
  var neg = n < 0;
  var fixed = Math.abs(n).toFixed(info.decimals);
  var parts = fixed.split(".");
  var intPart = parts[0];
  var out = "";
  while (intPart.length > 3) {
    out = "," + intPart.slice(-3) + out;
    intPart = intPart.slice(0, -3);
  }
  out = intPart + out;
  return (neg ? "-" : "") + info.symbol + out + (parts[1] ? "." + parts[1] : "");
}

function dueShort(daysLeft) {
  if (daysLeft < 0) return "已逾期" + (-daysLeft) + "天";
  if (daysLeft === 0) return "今天";
  return daysLeft + "天后";
}

function clampInt(value, min, max, fallback) {
  var n = Math.round(Number(value));
  if (!isFinite(n)) return fallback;
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

/* ---------- 设置与存储解析 ---------- */

function baseCurrencyOf(settings) {
  var cur = settings && typeof settings.base_currency === "string" ? settings.base_currency : "CNY";
  return CURRENCIES[cur] ? cur : "CNY";
}

/* 内置人民币参考汇率（1 单位外币 = 多少人民币）：基准货币不是人民币时用于交叉换算兜底 */
var DEFAULT_CNY_RATES = { CNY: 1, USD: 7.2, EUR: 7.8, JPY: 0.048, HKD: 0.92, GBP: 9.1 };

/*
 * 汇率表统一按人民币报价（1 外币 = rate 人民币）：
 * - 基准货币为人民币：只认表里的行，缺行时该项不计入合计并告警（与旧版一致）；
 * - 基准货币为其他币种：表里的行覆盖内置参考价，自动按交叉汇率折算，无需手填「人民币对新基准」；
 *   若表里保留「人民币」一行（1 人民币 = rate 基准货币），优先用它反推基准货币的人民币价。
 */
function parseFx(settings, baseCurrency) {
  var rows = [];
  var raw = settings && typeof settings.fx_rates === "string" ? settings.fx_rates : "";
  if (raw && raw.trim()) {
    try {
      var parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) rows = parsed;
    } catch (e) {
      rows = [];
    }
  }

  if (baseCurrency === "CNY") {
    var direct = { CNY: 1 };
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      if (!row || typeof row !== "object") continue;
      var cur = row.currency;
      if (!CURRENCIES[cur] || cur === "CNY") continue;
      var r = Number(row.rate);
      if (isFinite(r) && r > 0) direct[cur] = r;
    }
    return direct;
  }

  var cny = {};
  var code;
  for (code in DEFAULT_CNY_RATES) cny[code] = DEFAULT_CNY_RATES[code];
  var cnyDirect = null;
  for (var j = 0; j < rows.length; j++) {
    var row2 = rows[j];
    if (!row2 || typeof row2 !== "object") continue;
    var c2 = row2.currency;
    if (!CURRENCIES[c2]) continue;
    var r2 = Number(row2.rate);
    if (!isFinite(r2) || r2 <= 0) continue;
    if (c2 === "CNY") cnyDirect = r2;
    else cny[c2] = r2;
  }
  var baseCny = cnyDirect !== null ? 1 / cnyDirect : (cny[baseCurrency] || 1);
  var out = {};
  for (code in CURRENCIES) {
    if (code === baseCurrency) out[code] = 1;
    else if (code === "CNY") out[code] = 1 / baseCny;
    else out[code] = cny[code] / baseCny;
  }
  return out;
}

function parseItems(settings, baseCurrency) {
  var raw = settings && typeof settings.items === "string" ? settings.items : "";
  var result = { items: [], invalid: 0 };
  if (!raw || !raw.trim()) return result;
  var rows;
  try {
    rows = JSON.parse(raw);
  } catch (e) {
    result.invalid = 1;
    return result;
  }
  if (!Array.isArray(rows)) {
    result.invalid = 1;
    return result;
  }
  var seen = {};
  for (var i = 0; i < rows.length; i++) {
    var row = rows[i];
    if (!row || typeof row !== "object") {
      result.invalid++;
      continue;
    }
    var name = typeof row.name === "string" ? row.name.trim() : "";
    var amount = Number(row.amount);
    var cycle = CYCLES[row.cycle] ? row.cycle : "";
    var anchor = parseDate(row.start);
    if (!name || !isFinite(amount) || amount < 0 || !cycle || anchor === null) {
      result.invalid++;
      continue;
    }
    seen[name] = (seen[name] || 0) + 1;
    var key = seen[name] === 1 ? name : name + "#" + seen[name];
    result.items.push({
      key: key,
      name: name,
      amount: amount,
      currency: CURRENCIES[row.currency] ? row.currency : baseCurrency,
      cycle: cycle,
      anchor: anchor,
      autopay: row.autopay === "auto" ? "auto" : "manual",
      cancelled: row.state === "cancelled"
    });
  }
  return result;
}

function validHistoryEntry(e) {
  if (!e || typeof e !== "object") return null;
  if (typeof e.k !== "string" || !e.k) return null;
  if (typeof e.d !== "string" || parseDate(e.d) === null) return null;
  if (typeof e.a !== "number" || !isFinite(e.a) || e.a < 0) return null;
  if (typeof e.c !== "string" || !CURRENCIES[e.c]) return null;
  return { k: e.k, n: typeof e.n === "string" && e.n ? e.n : e.k, a: e.a, c: e.c, d: e.d };
}

function normalizeStorage(storage) {
  var paid = {};
  var notified = [];
  var last = null;
  var history = [];
  var flags = {};
  var lastCancel = null;
  if (storage && typeof storage === "object") {
    if (storage.flags && typeof storage.flags === "object") {
      for (var fk in storage.flags) {
        if (!Object.prototype.hasOwnProperty.call(storage.flags, fk)) continue;
        if (storage.flags[fk] === "cancelled" || storage.flags[fk] === "active") flags[fk] = storage.flags[fk];
      }
    }
    if (storage.lastCancel && typeof storage.lastCancel === "object" && typeof storage.lastCancel.key === "string") {
      lastCancel = {
        key: storage.lastCancel.key,
        prev: storage.lastCancel.prev === "cancelled" || storage.lastCancel.prev === "active" ? storage.lastCancel.prev : null
      };
    }
    if (storage.paid && typeof storage.paid === "object") {
      for (var k in storage.paid) {
        if (Object.prototype.hasOwnProperty.call(storage.paid, k) && typeof storage.paid[k] === "string") {
          paid[k] = storage.paid[k];
        }
      }
    }
    if (Array.isArray(storage.notified)) {
      for (var i = 0; i < storage.notified.length; i++) {
        if (typeof storage.notified[i] === "string") notified.push(storage.notified[i]);
      }
    }
    if (Array.isArray(storage.history)) {
      for (var h = 0; h < storage.history.length; h++) {
        var entry = validHistoryEntry(storage.history[h]);
        if (entry) history.push(entry);
        if (history.length >= 120) break;
      }
    }
    if (storage.last && typeof storage.last === "object" && typeof storage.last.key === "string") {
      last = {
        key: storage.last.key,
        prev: typeof storage.last.prev === "string" ? storage.last.prev : null,
        hist: validHistoryEntry(storage.last.hist)
      };
    }
  }
  return { paid: paid, notified: notified, last: last, history: history, flags: flags, lastCancel: lastCancel };
}

/* ---------- 核心计算 ---------- */

function computeModel(settings, todayMs, storage, keepOverdue, baseCurrency, rates) {
  var parsed = parseItems(settings, baseCurrency);
  var flags = storage && storage.flags ? storage.flags : {};
  var active = [];
  var cancelled = [];
  for (var i = 0; i < parsed.items.length; i++) {
    var item = parsed.items[i];
    var isCancelled = Object.prototype.hasOwnProperty.call(flags, item.key)
      ? flags[item.key] === "cancelled"
      : item.cancelled;
    var rate = Object.prototype.hasOwnProperty.call(rates, item.currency) ? rates[item.currency] : null;
    var converted = rate === null ? null : item.amount * rate;
    var base = {
      key: item.key,
      name: item.name,
      amount: item.amount,
      currency: item.currency,
      cycle: item.cycle,
      anchor: item.anchor,
      autopay: item.autopay,
      rate: rate,
      rateMissing: rate === null,
      converted: converted,
      cancelled: false,
      monthlyBase: null
    };

    if (isCancelled) {
      base.cancelled = true;
      cancelled.push(base);
      continue;
    }

    var paidMs = parseDate(storage.paid[item.key]);
    var due = null;

    if (item.cycle === "once") {
      // 一次性项目：已记已付就结束，否则一直保留（过期即逾期）
      if (paidMs !== null && paidMs >= item.anchor) continue;
      due = item.anchor;
    } else {
      var paidBase = paidMs !== null ? paidMs + DAY_MS : item.anchor;
      var target = keepOverdue ? Math.max(paidBase, item.anchor) : Math.max(paidBase, todayMs);
      due = nextOccurrence(item.anchor, item.cycle, target);
      if (due < todayMs && !keepOverdue) {
        due = nextOccurrence(item.anchor, item.cycle, todayMs);
      }
    }

    var monthly = 0;
    if (item.cycle === "monthly") monthly = item.amount;
    else if (item.cycle === "quarterly") monthly = item.amount / 3;
    else if (item.cycle === "semiannual") monthly = item.amount / 6;
    else if (item.cycle === "yearly") monthly = item.amount / 12;
    else if (item.cycle === "weekly") monthly = item.amount * 52 / 12;

    base.due = due;
    base.dueText = formatDate(due);
    base.daysLeft = Math.round((due - todayMs) / DAY_MS);
    base.monthlyBase = converted === null ? null : monthly * rate;
    active.push(base);
  }

  active.sort(function (a, b) {
    if (a.daysLeft !== b.daysLeft) return a.daysLeft - b.daysLeft;
    if (a.name < b.name) return -1;
    if (a.name > b.name) return 1;
    return 0;
  });
  cancelled.sort(function (a, b) {
    if (a.name < b.name) return -1;
    if (a.name > b.name) return 1;
    return 0;
  });

  return {
    active: active,
    cancelled: cancelled,
    rows: active.concat(cancelled),
    invalid: parsed.invalid,
    parsedCount: parsed.items.length
  };
}

/* 年度支出：按计划枚举本年各月到期金额，并用已付历史叠出「已付」部分 */
function buildYearPlan(active, rates, year, history) {
  var plan = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  var paid = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  var yearStart = Date.UTC(year, 0, 1);
  var yearEnd = Date.UTC(year, 11, 31);
  var totalPlan = 0;
  var totalPaid = 0;
  var i;

  for (i = 0; i < active.length; i++) {
    var it = active[i];
    if (it.converted === null) continue;
    var times = occurrencesInRange(it.anchor, it.cycle, yearStart, yearEnd);
    for (var j = 0; j < times.length; j++) {
      var m = new Date(times[j]).getUTCMonth();
      plan[m] += it.converted;
      totalPlan += it.converted;
    }
  }

  for (i = 0; i < history.length; i++) {
    var e = history[i];
    var ms = parseDate(e.d);
    if (ms === null) continue;
    var d = new Date(ms);
    if (d.getUTCFullYear() !== year) continue;
    var r = Object.prototype.hasOwnProperty.call(rates, e.c) ? rates[e.c] : null;
    if (r === null) continue;
    var add = e.a * r;
    paid[d.getUTCMonth()] += add;
    totalPaid += add;
  }

  return { plan: plan, paid: paid, totalPlan: totalPlan, totalPaid: totalPaid };
}

/* 年度支出画布：12 根月柱（浅色=计划，实色=已付）+ 月预算虚线 */
function buildCanvas(year, currentMonth, baseCurrency, yearPlan, budget) {
  var plotLeft = 6;
  var plotRight = 381;
  var plotTop = 32;
  var plotBottom = 116;
  var slot = (plotRight - plotLeft) / 12;
  var barW = 18;
  var plotH = plotBottom - plotTop;
  var maxVal = 0;
  var i;

  for (i = 0; i < 12; i++) {
    if (yearPlan.plan[i] > maxVal) maxVal = yearPlan.plan[i];
    if (yearPlan.paid[i] > maxVal) maxVal = yearPlan.paid[i];
  }
  if (budget > 0 && budget > maxVal) maxVal = budget;
  if (!(maxVal > 0)) maxVal = 1;

  var nodes = [];
  nodes.push({ text: year + " 年度支出", at: [4, 14], size: 12, weight: 600, fill: "$text" });

  var rightText = "计划 " + money(yearPlan.totalPlan, baseCurrency) + " · 已付 " + money(yearPlan.totalPaid, baseCurrency);
  if (rightText.length > 36) rightText = "计划 " + money(yearPlan.totalPlan, baseCurrency);
  nodes.push({ text: rightText, at: [383, 14], size: 10, align: "right", fill: "$muted" });

  nodes.push({ text: money(maxVal, baseCurrency), at: [plotLeft, plotTop - 4], size: 9, fill: "$dim" });
  nodes.push({ line: [plotLeft, plotBottom + 0.5, plotRight, plotBottom + 0.5], stroke: "$track", width: 1 });

  for (i = 0; i < 12; i++) {
    var cx = plotLeft + slot * i + slot / 2;
    var x = Math.round(cx - barW / 2);
    var pv = yearPlan.plan[i];
    var paidVal = yearPlan.paid[i];
    var shownPaid = pv > 0 ? Math.min(paidVal, pv) : paidVal;

    if (pv > 0) {
      var hp = Math.max(2, Math.round(pv / maxVal * plotH));
      nodes.push({ rect: [x, plotBottom - hp, barW, hp], r: hp >= 6 ? 3 : 1, fill: "$accent", opacity: 0.3 });
    } else {
      nodes.push({ rect: [x, plotBottom - 2, barW, 2], r: 1, fill: "$track" });
    }
    if (shownPaid > 0) {
      var hd = Math.max(2, Math.round(shownPaid / maxVal * plotH));
      nodes.push({ rect: [x, plotBottom - hd, barW, hd], r: hd >= 6 ? 3 : 1, fill: "$accent" });
    }
    var isCurrent = i === currentMonth;
    nodes.push({
      text: String(i + 1),
      at: [Math.round(cx), 132],
      size: 9,
      align: "center",
      fill: isCurrent ? "$accent" : "$muted",
      weight: isCurrent ? 700 : 400
    });
  }

  if (budget > 0) {
    var by = plotBottom - Math.round(budget / maxVal * plotH);
    if (by < plotTop) by = plotTop;
    if (by > plotBottom) by = plotBottom;
    nodes.push({ line: [plotLeft, by, plotRight, by], stroke: "$muted", width: 1, dash: [3, 3], opacity: 0.9 });
    nodes.push({
      text: "预算 " + money(budget, baseCurrency),
      at: [plotRight, by - 4 < 24 ? by + 10 : by - 4],
      size: 9,
      align: "right",
      fill: "$muted"
    });
  }

  var ly = 150;
  nodes.push({ rect: [6, ly - 8, 8, 8], r: 2, fill: "$accent", opacity: 0.3 });
  nodes.push({ text: "计划", at: [18, ly], size: 9, fill: "$muted" });
  nodes.push({ rect: [52, ly - 8, 8, 8], r: 2, fill: "$accent" });
  nodes.push({ text: "已付", at: [64, ly], size: 9, fill: "$muted" });
  if (budget > 0) {
    nodes.push({ line: [96, ly - 4, 112, ly - 4], stroke: "$muted", width: 1, dash: [3, 3] });
    nodes.push({ text: "月预算", at: [116, ly], size: 9, fill: "$muted" });
  }

  return { height: 164, nodes: nodes };
}

function nextMidnightSec(nowMs, tz) {
  var offsetMin = tz && typeof tz.offset_minutes === "number" ? tz.offset_minutes : -new Date(nowMs).getTimezoneOffset();
  var offset = offsetMin * 60;
  var local = Math.floor(nowMs / 1000) + offset;
  var next = (Math.floor(local / 86400) + 1) * 86400;
  return next - offset + 1;
}

function todayMsOf(input) {
  var now = typeof input.now === "number" ? input.now : Date.now();
  var todayMs = parseDate(input.today);
  if (todayMs === null) {
    var offsetMin = input.tz && typeof input.tz.offset_minutes === "number" ? input.tz.offset_minutes : -new Date(now).getTimezoneOffset();
    todayMs = parseDate(formatDate(now + offsetMin * 60000));
  }
  if (todayMs === null) todayMs = parseDate(formatDate(now));
  return todayMs;
}

function isKeepOverdue(settings) {
  return settings.keep_overdue === "true" || settings.keep_overdue === true;
}

function evaluate(input, storage, allowNotice) {
  var settings = input.settings || {};
  var now = typeof input.now === "number" ? input.now : Date.now();
  var todayMs = todayMsOf(input);

  var keepOverdue = isKeepOverdue(settings);
  var showAmount = !(settings.show_amount === "false" || settings.show_amount === false);
  var remindDays = clampInt(settings.remind_days, 0, 30, 3);
  var baseCurrency = baseCurrencyOf(settings);
  var rates = parseFx(settings, baseCurrency);
  var showChart = !(settings.show_chart === "false" || settings.show_chart === false);
  var budget = Number(settings.budget);
  if (!isFinite(budget) || budget <= 0) budget = 0;

  var model = computeModel(settings, todayMs, storage, keepOverdue, baseCurrency, rates);
  var active = model.active;
  var cancelled = model.cancelled;
  var rows = model.rows;

  /* 存储整理：只保留仍存在的项目记录，避免设置改动后残留脏数据 */
  var paid = {};
  var keepKeys = {};
  for (var i = 0; i < rows.length; i++) keepKeys[rows[i].key] = true;
  if (rows.length > 0) {
    for (var k in storage.paid) {
      if (keepKeys[k]) paid[k] = storage.paid[k];
    }
  } else {
    paid = storage.paid;
  }

  var notified = storage.notified.slice(-60);
  var notifiedSet = {};
  for (var j = 0; j < notified.length; j++) notifiedSet[notified[j]] = true;

  var overdue = [];
  var near = [];
  var near7 = 0;
  var autoCount = 0;
  var missingRate = 0;
  var monthTotal = 0;
  var monthlyAvg = 0;
  var overdueTotal = 0;
  var todayMonth = monthKey(todayMs);
  for (var n = 0; n < active.length; n++) {
    var it = active[n];
    if (it.autopay === "auto") autoCount++;
    if (it.rateMissing) missingRate++;
    if (it.monthlyBase !== null) monthlyAvg += it.monthlyBase;
    if (it.converted !== null && monthKey(it.due) === todayMonth) monthTotal += it.converted;
    if (it.daysLeft < 0) {
      overdue.push(it);
      if (it.converted !== null) overdueTotal += it.converted;
    }
    if (it.daysLeft >= 0 && it.daysLeft <= remindDays) near.push(it);
    if (it.daysLeft >= 0 && it.daysLeft <= 7) near7++;
  }

  /* 一次性提醒：每笔到期只提醒一次，多个候选取最紧急的一条 */
  var notice = null;
  if (allowNotice) {
    for (var c = 0; c < active.length; c++) {
      var cand = active[c];
      if (cand.daysLeft > remindDays) break;
      var nid = (cand.daysLeft < 0 ? "overdue-" : "due-") + cand.key + "-" + cand.dueText;
      if (notifiedSet[nid]) continue;
      var autoText = cand.autopay === "auto" ? "自动续费" : "手动续费";
      if (cand.daysLeft < 0) {
        notice = {
          id: truncate(nid, 128),
          title: truncate("已逾期：" + cand.name, 40),
          body: truncate((showAmount ? "应付 " + money(cand.amount, cand.currency) + "，" : "") + autoText + "，到期日 " + cand.dueText + "。点按条目可记为已付。", 120)
        };
      } else {
        var title = (cand.daysLeft === 0 ? "今天续费：" : cand.daysLeft + " 天后续费：") + cand.name;
        notice = {
          id: truncate(nid, 128),
          title: truncate(title, 40),
          body: truncate((showAmount ? money(cand.amount, cand.currency) + " · " : "") + autoText + " · " + CYCLES[cand.cycle].label + " · 到期日 " + cand.dueText, 120)
        };
      }
      notified.push(nid);
      notifiedSet[nid] = true;
      break;
    }
  }

  /* ---- 待办页文字卡片 ---- */
  var card;
  if (active.length === 0) {
    if (cancelled.length > 0) card = "续费管家 · 没有在管项目";
    else card = model.invalid > 0 ? "续费管家 · 项目格式有误，请到设置检查" : "续费管家 · 暂无续费项目";
  } else {
    var first = active[0];
    var amt = showAmount ? " " + money(first.amount, first.currency) : "";
    if (first.daysLeft < 0) {
      card = "续费管家 · 已逾期" + (-first.daysLeft) + "天 " + truncate(first.name, 10) + amt;
    } else {
      card = "续费管家 · " + dueShort(first.daysLeft) + " " + truncate(first.name, 10) + amt;
      if (near.length > 1) card += " 等" + near.length + "笔";
    }
  }

  /* ---- 日历当天标注 ---- */
  var todayItems = [];
  for (var t = 0; t < active.length; t++) {
    if (active[t].daysLeft === 0) todayItems.push(active[t]);
  }
  var marker = "";
  if (todayItems.length === 1) marker = "续费";
  else if (todayItems.length > 1) marker = "续费×" + todayItems.length;

  /* ---- 岛上常驻位 ---- */
  var pinned = null;
  if (active.length > 0) {
    var p = active[0];
    var pv = dueShort(p.daysLeft) + (showAmount ? " · " + money(p.amount, p.currency) : "");
    pinned = {
      text: truncate(p.name, 8),
      value: truncate(pv, 24),
      icon: "calendar"
    };
  }

  /* ---- 预算 ---- */
  var budgetPct = null;
  var budgetOver = false;
  var budgetAlert = "";
  if (budget > 0) {
    budgetPct = monthTotal / budget * 100;
    if (budgetPct > 100) {
      budgetOver = true;
      budgetAlert = showAmount
        ? "本月待付 " + money(monthTotal, baseCurrency) + " 超出月预算 " + money(budget, baseCurrency)
        : "本月待付已超出月预算";
    } else if (budgetPct >= 80) {
      budgetAlert = showAmount
        ? "本月待付 " + money(monthTotal, baseCurrency) + "，已用月预算 " + Math.round(budgetPct) + "%"
        : "本月待付已用月预算 " + Math.round(budgetPct) + "%";
    }
  }

  /* ---- 状态详情页 ---- */
  var state;
  var summary;
  if (active.length === 0) {
    if (cancelled.length > 0) {
      state = model.invalid > 0 ? "error" : "idle";
      summary = model.invalid > 0
        ? "没有在管项目，另有 " + model.invalid + " 条项目格式有误"
        : "没有在管项目，已取消 " + cancelled.length + " 项";
    } else if (model.invalid > 0) {
      state = "error";
      summary = "有 " + model.invalid + " 条项目格式有误，请到设置中检查名称、金额、周期和首次到期日";
    } else {
      state = "idle";
      summary = "还没有续费项目，请在设置中添加";
    }
  } else if (overdue.length > 0) {
    state = "error";
    summary = showAmount
      ? "有 " + overdue.length + " 笔已逾期，合计 " + money(overdueTotal, baseCurrency) + "，点按条目可记为已付"
      : "有 " + overdue.length + " 笔已逾期，点按条目可记为已付";
  } else {
    state = (active[0].daysLeft <= remindDays || budgetOver) ? "running" : "idle";
    var f = active[0];
    summary = "最近：" + f.name + (f.daysLeft === 0 ? " 今天到期" : " " + f.daysLeft + " 天后到期") +
      (showAmount ? " · " + money(f.amount, f.currency) : "") +
      (f.autopay === "auto" ? " · 自动续费" : "");
  }

  var alertParts = [];
  if (overdue.length > 0) {
    alertParts.push(showAmount
      ? "已逾期 " + overdue.length + " 笔，合计 " + money(overdueTotal, baseCurrency)
      : "已逾期 " + overdue.length + " 笔");
  }
  if (budgetAlert) alertParts.push(budgetAlert);
  if (missingRate > 0) alertParts.push(missingRate + " 项缺少汇率，未计入合计");
  var alert = alertParts.length > 0 ? truncate(alertParts.join("；"), 120) : null;

  var metrics = [];
  if (showAmount) {
    metrics.push({ label: "本月待付", value: money(monthTotal, baseCurrency) });
    metrics.push({ label: "月均支出", value: money(monthlyAvg, baseCurrency) });
    if (budget > 0) metrics.push({ label: "预算剩余", value: money(budget - monthTotal, baseCurrency) });
  }
  metrics.push({ label: "近 7 天到期", value: near7 + " 笔" });
  metrics.push({ label: "追踪项目", value: active.length + " 笔" });

  var statusItems = [];
  var limit = Math.min(rows.length, 8);
  for (var s = 0; s < limit; s++) {
    var row = rows[s];
    if (row.cancelled) {
      var cDetail = "已取消" +
        (showAmount ? " · " + money(row.amount, row.currency) : "") +
        " · " + CYCLES[row.cycle].label +
        (row.autopay === "auto" ? " · 原自动续费" : "") +
        " · 点按恢复";
      statusItems.push({
        label: truncate(row.name, 28),
        detail: truncate(cDetail, 80),
        state: "idle",
        action: "resume-" + s
      });
    } else {
      var detail = dateLabel(row.due, todayMs) + " · " + dueShort(row.daysLeft) +
        (showAmount ? " · " + money(row.amount, row.currency) : "") + " · " + CYCLES[row.cycle].label +
        (row.autopay === "auto" ? " · 自动续费" : "");
      statusItems.push({
        label: truncate(row.name, 28),
        detail: truncate(detail, 80),
        state: row.daysLeft < 0 ? "error" : (row.daysLeft <= remindDays ? "running" : "idle"),
        action: "pay-" + s
      });
    }
  }

  var tags = [];
  if (active.length > 0) tags.push(truncate(active.length + " 笔在管", 8));
  if (autoCount > 0) tags.push(truncate("自动续费 " + autoCount, 8));
  if (cancelled.length > 0) tags.push(truncate("已取消 " + cancelled.length, 8));
  if (budget > 0 && budgetPct !== null) tags.push(truncate("预算 " + Math.round(budgetPct) + "%", 8));

  var canResumeLast = false;
  if (storage.lastCancel && storage.lastCancel.key) {
    for (var cr = 0; cr < cancelled.length; cr++) {
      if (cancelled[cr].key === storage.lastCancel.key) {
        canResumeLast = true;
        break;
      }
    }
  }
  /* 宿主限制状态页最多 3 个按钮：「取消首项」与「恢复」共用同一个位置 */
  var actionList = [];
  if (active.length > 0) actionList.push({ id: "pay-next", label: "记已付" });
  if (canResumeLast) actionList.push({ id: "resume", label: "恢复" });
  else if (active.length > 0) actionList.push({ id: "cancel-next", label: "取消首项" });
  actionList.push({ id: "undo", label: "撤销" });

  var fxNote = baseCurrency === "CNY"
    ? "汇率表按人民币报价；未配置汇率的外币不计入合计。"
    : "基准货币非人民币时按内置参考汇率与汇率表自动交叉换算。";
  var note = "点按在管条目记为已付并顺延，点按已取消条目恢复；「记已付」处理最近一笔，「取消首项」停用最近到期的一笔，「恢复」还原上一次取消（与「取消首项」同位置切换），「撤销」恢复上一次已付操作。\n" +
    "金额按基准货币 " + baseCurrency + " 换算；「已取消」项目不提醒也不计入统计，「自动续费」仅作标记。\n" +
    fxNote + "在「设置 › 插件 › 续费管家」中增删项目、设置币种与汇率、月预算和年度图表。";
  if (missingRate > 0) note += "\n有 " + missingRate + " 项的外币汇率未配置，未计入合计与图表。";

  var status = {
    state: state,
    label: "续费管家",
    summary: truncate(summary, 120),
    metrics: metrics,
    items: statusItems,
    actions: actionList,
    note: truncate(note, 300),
    observed_at: Math.floor(now / 1000)
  };
  if (alert) status.alert = alert;
  if (budget > 0 && budgetPct !== null) status.progress_pct = Math.max(0, Math.min(100, round1(budgetPct)));
  if (tags.length > 0) status.tags = tags;

  /* ---- 年度支出画布 ---- */
  var canvas = null;
  if (showChart && active.length > 0) {
    var year = new Date(todayMs).getUTCFullYear();
    var yearPlan = buildYearPlan(active, rates, year, storage.history);
    canvas = buildCanvas(year, new Date(todayMs).getUTCMonth(), baseCurrency, yearPlan, budget);
  }

  var output = {
    card: card,
    marker: marker,
    pinned: pinned,
    status: status,
    notice: notice,
    canvas: canvas,
    storage: {
      version: STORAGE_VERSION,
      paid: paid,
      last: storage.last,
      notified: notified.slice(-60),
      history: storage.history.slice(-120),
      flags: storage.flags,
      lastCancel: storage.lastCancel
    },
    next_refresh_at: nextMidnightSec(now, input.tz)
  };
  return output;
}

/* ---------- 宿主入口 ---------- */

function refresh(input) {
  var storage = normalizeStorage(input ? input.storage : null);
  return evaluate(input || {}, storage, true);
}

function action(input) {
  var storage = normalizeStorage(input ? input.storage : null);
  var base = evaluate(input || {}, storage, false);
  var id = input && input.action && input.action.id ? String(input.action.id) : "";
  var paid = {};
  var k;
  for (k in storage.paid) paid[k] = storage.paid[k];
  var history = storage.history.slice();
  var last = storage.last;
  var flags = {};
  for (k in storage.flags) flags[k] = storage.flags[k];
  var lastCancel = storage.lastCancel;
  var changed = false;

  var settingsRef = input && input.settings ? input.settings : {};
  var baseCur = baseCurrencyOf(settingsRef);
  var modelRows = null;
  function rowsForAction() {
    if (modelRows === null) {
      var rr = parseFx(settingsRef, baseCur);
      modelRows = computeModel(settingsRef, todayMsOf(input || {}), storage, isKeepOverdue(settingsRef), baseCur, rr).rows;
    }
    return modelRows;
  }

  /* 恢复某一项：若上次取消前有显式标记则还原标记，否则按设置里的原始状态决定 */
  function restoreItem(key) {
    if (lastCancel && lastCancel.key === key) {
      if (lastCancel.prev === null) delete flags[key];
      else flags[key] = lastCancel.prev;
      lastCancel = null;
      return true;
    }
    // 条目在设置里原本就是「已取消」：显式标成在管；否则删掉覆盖标记即可回到设置状态
    var parsed = parseItems(settingsRef, baseCur);
    var originalCancelled = false;
    for (var pi = 0; pi < parsed.items.length; pi++) {
      if (parsed.items[pi].key === key) {
        originalCancelled = parsed.items[pi].cancelled;
        break;
      }
    }
    if (originalCancelled) flags[key] = "active";
    else delete flags[key];
    return true;
  }

  if (id === "undo") {
    if (last && Object.prototype.hasOwnProperty.call(paid, last.key)) {
      if (last.prev === null) delete paid[last.key];
      else paid[last.key] = last.prev;
      if (last.hist) {
        for (var hi = history.length - 1; hi >= 0; hi--) {
          if (history[hi].k === last.hist.k && history[hi].d === last.hist.d) {
            history.splice(hi, 1);
            break;
          }
        }
      }
      last = null;
      changed = true;
    }
  } else if (id.indexOf("pay-") === 0) {
    var index = id === "pay-next" ? 0 : parseInt(id.slice(4), 10);
    var target = null;
    if (isFinite(index) && index >= 0 && index < 8) {
      var rows = rowsForAction();
      target = rows[index] || null;
      if (target && target.cancelled) target = null;
    }
    if (target) {
      var prev = Object.prototype.hasOwnProperty.call(paid, target.key) ? paid[target.key] : null;
      paid[target.key] = target.dueText;
      var entry = { k: target.key, n: target.name, a: target.amount, c: target.currency, d: target.dueText };
      var dup = false;
      for (var h = 0; h < history.length; h++) {
        if (history[h].k === entry.k && history[h].d === entry.d) {
          dup = true;
          break;
        }
      }
      var pushed = null;
      if (!dup) {
        history.push(entry);
        if (history.length > 120) history = history.slice(-120);
        pushed = entry;
      }
      last = { key: target.key, prev: prev, hist: pushed };
      changed = true;
    }
  } else if (id === "cancel-next") {
    var cancelRows = rowsForAction();
    var cancelTarget = null;
    for (var ci = 0; ci < cancelRows.length; ci++) {
      if (!cancelRows[ci].cancelled) {
        cancelTarget = cancelRows[ci];
        break;
      }
    }
    if (cancelTarget) {
      lastCancel = {
        key: cancelTarget.key,
        prev: Object.prototype.hasOwnProperty.call(flags, cancelTarget.key) ? flags[cancelTarget.key] : null
      };
      flags[cancelTarget.key] = "cancelled";
      changed = true;
    }
  } else if (id === "resume") {
    if (lastCancel && lastCancel.key) {
      var resumeRows = rowsForAction();
      var foundCancelled = false;
      for (var ri = 0; ri < resumeRows.length; ri++) {
        if (resumeRows[ri].key === lastCancel.key && resumeRows[ri].cancelled) {
          foundCancelled = true;
          break;
        }
      }
      if (foundCancelled) {
        restoreItem(lastCancel.key);
        changed = true;
      }
    }
  } else if (id.indexOf("resume-") === 0) {
    var rIndex = parseInt(id.slice(7), 10);
    if (isFinite(rIndex) && rIndex >= 0 && rIndex < 8) {
      var rRows = rowsForAction();
      var rTarget = rRows[rIndex] || null;
      if (rTarget && rTarget.cancelled) {
        restoreItem(rTarget.key);
        changed = true;
      }
    }
  }

  if (!changed) return base;

  var nextStorage = {
    paid: paid,
    notified: storage.notified,
    last: last,
    history: history,
    flags: flags,
    lastCancel: lastCancel
  };
  return evaluate(input || {}, nextStorage, false);
}

/* 便于本地 Node 测试时复用（宿主环境没有 module，不影响运行） */
if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    refresh: refresh,
    action: action,
    _internals: {
      parseDate: parseDate,
      formatDate: formatDate,
      addMonthsClamped: addMonthsClamped,
      nextOccurrence: nextOccurrence,
      occurrencesInRange: occurrencesInRange,
      computeModel: computeModel,
      buildYearPlan: buildYearPlan,
      buildCanvas: buildCanvas,
      parseFx: parseFx,
      money: money
    }
  };
}
