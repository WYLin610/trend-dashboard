/* Client-side replay of the documented rules from the encrypted confirmed anchor to the latest official close.
   Market NAV JavaScript runs in a sandboxed Worker with no DOM, key, or portfolio access. */
(function () {
  "use strict";
  const SH = 8 * 3600 * 1000;
  const WEEK_CN = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
  const BRAKE_NAMES = { 0: "正常0档", 1: "一档降险", 2: "二档降险" };
  const LAMBDAS = { 0: 1.0, 1: 0.5, 2: 0.25 };

  function isoOf(ms) { return new Date(ms + SH).toISOString().slice(0, 10); }
  function todayIso() { return isoOf(Date.now()); }
  function parseIso(s) { return new Date(s + "T00:00:00Z"); }
  function addIso(s, days) { const d = parseIso(s); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); }
  function dowOf(s) { return parseIso(s).getUTCDay(); }
  function weekdayCn(s) { return WEEK_CN[dowOf(s)]; }
  function w(v) { return Number(v).toFixed(1).replace(/\.0$/, ""); }
  function targetText(a) { return "债" + w(a[0]) + "% / 红利低波" + w(a[1]) + "% / 黄金" + w(a[2]) + "% / 创业板" + w(a[3]) + "%"; }

  function workerRows(code) {
    return new Promise(function (resolve, reject) {
      const source = "self.onmessage=function(e){try{importScripts(e.data);if(typeof Data_netWorthTrend==='undefined'||!Array.isArray(Data_netWorthTrend))throw new Error('missing history');self.postMessage({ok:true,rows:Data_netWorthTrend});}catch(err){self.postMessage({ok:false,error:String(err&&err.message||err)});}};";
      const url = URL.createObjectURL(new Blob([source], { type: "application/javascript" }));
      let worker;
      const timer = setTimeout(function () { try { worker.terminate(); } catch (_) {} URL.revokeObjectURL(url); reject(new Error("净值接口超时")); }, 25000);
      try { worker = new Worker(url); } catch (err) { clearTimeout(timer); URL.revokeObjectURL(url); reject(err); return; }
      worker.onmessage = function (e) {
        clearTimeout(timer); try { worker.terminate(); } catch (_) {} URL.revokeObjectURL(url);
        if (e.data && e.data.ok) resolve(e.data.rows); else reject(new Error(e.data && e.data.error || "history parse failed"));
      };
      worker.onerror = function () { clearTimeout(timer); try { worker.terminate(); } catch (_) {} URL.revokeObjectURL(url); reject(new Error("无法连接净值数据源")); };
      worker.postMessage("https://fund.eastmoney.com/pingzhongdata/" + code + ".js?rt=" + Date.now());
    });
  }

  function buildSeries(rows, label) {
    let level = 1;
    const out = [];
    let prev = "";
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]; const g = Number(r && r.equityReturn); const x = Number(r && r.x);
      if (!Number.isFinite(g) || !Number.isFinite(x)) throw new Error(label + " 复权数据字段异常");
      const date = isoOf(x);
      if (!date || date <= prev) throw new Error(label + " 日期重复或未升序");
      prev = date; level *= 1 + g / 100; out.push({ d: date, raw: level });
    }
    if (out.length < 253) throw new Error(label + " 历史长度不足");
    return out;
  }

  function win(series, idx, n) {
    if (idx + 1 < n) throw new Error("历史窗口不足");
    const p = series[idx].raw; let sum = 0, high = -Infinity;
    for (let i = idx - n + 1; i <= idx; i++) { const v = series[i].raw; sum += v; if (v > high) high = v; }
    return { p, ma: sum / n, high };
  }
  function side(series, idx, factor) {
    const a = win(series, idx, 200), b = win(series, idx, 252);
    return { P: a.p * factor, MA200: a.ma * factor, P_over_MA200: a.p / a.ma, high252: b.high * factor, R252: b.p / b.high - 1, R252_pct: (b.p / b.high - 1) * 100 };
  }
  function brakeMetrics(series, idx, factor) {
    const m = win(series, idx, 20);
    return { P: m.p * factor, MA20: m.ma * factor, high20: m.high * factor, DD20_pct: (m.p / m.high - 1) * 100, MA20_times_1_05: m.ma * factor * 1.05, P_over_MA20: m.p / m.ma };
  }

  function makeCalendar(schedule) {
    const closed = new Set(schedule.closed_weekdays || []);
    function status(s) {
      const dow = dowOf(s); if (dow === 0 || dow === 6) return "closed";
      if (s >= schedule.coverage_start && s <= schedule.coverage_end) return closed.has(s) ? "closed" : "open";
      return "assumed_open";
    }
    function isLastWeek(s) {
      if (status(s) !== "open" && status(s) !== "assumed_open") return false;
      for (let i = 1; i < 7; i++) { const x = addIso(s, i); if (dowOf(x) === 0 || dowOf(x) === 6) break; const st = status(x); if (st === "closed") continue; return false; }
      return true;
    }
    function isLastMonth(s) {
      if (status(s) !== "open" && status(s) !== "assumed_open") return false;
      for (let i = 1; i < 32; i++) { const x = addIso(s, i); if (x.slice(0, 7) !== s.slice(0, 7)) break; const st = status(x); if (st === "closed") continue; return false; }
      return true;
    }
    function nextTrading(s) { for (let i = 1; i <= 20; i++) { const x = addIso(s, i); if (status(x) === "open" || status(x) === "assumed_open") return x; } return null; }
    return { status, isLastWeek, isLastMonth, nextTrading };
  }

  function weekly(old, m, label) {
    if (old === "OFF") return (m.P_over_MA200 > 1.05 && m.R252 > -0.2) ? ["ON", [label + "OFF→ON：P/MA200=" + m.P_over_MA200.toFixed(4) + ">1.05 且 R252=" + (m.R252 * 100).toFixed(3) + "%>-20%"]] : ["OFF", []];
    const rr = [];
    if (m.P_over_MA200 < 0.95) rr.push("P/MA200=" + m.P_over_MA200.toFixed(4) + "<0.95");
    if (m.R252 <= -0.2) rr.push("R252=" + (m.R252 * 100).toFixed(3) + "%≤-20%");
    return rr.length ? ["OFF", [label + "ON→OFF：" + rr.join(" 或 ")]] : ["ON", []];
  }
  function brake(old, b) {
    const dd = b.DD20_pct, release = b.P_over_MA20 > 1.05 && dd > -8;
    if (old === 0) return dd <= -10 ? [1, ["止跌正常0档→一档：DD20=" + dd.toFixed(4) + "%≤-10%"]] : [0, []];
    if (old === 1) {
      if (dd <= -15) return [2, ["止跌一档→二档：已在1档后收盘DD20=" + dd.toFixed(4) + "%≤-15%"]];
      if (release) return [0, ["止跌一档→正常0档解除：P/MA20=" + b.P_over_MA20.toFixed(4) + ">1.05 且 DD20=" + dd.toFixed(4) + "%>-8%"]];
      return [1, []];
    }
    if (old === 2) return release ? [0, ["止跌二档→正常0档解除：P/MA20=" + b.P_over_MA20.toFixed(4) + ">1.05 且 DD20=" + dd.toFixed(4) + "%>-8%"]] : [2, []];
    throw new Error("止跌档位非法");
  }
  function probeStatus(st) {
    if (st.repair_probe_active) return "启用";
    if (st.weekly_stock === "ON") return "由正式股票周频接管";
    if (Number(st.brake_state) !== 0) return "暂停（止跌非正常0档）";
    const c = Number(st.repair_count || 0);
    return c > 0 ? "等待确认（连续" + c + "/3日）" : "未触发";
  }

  function replay(bundle, stockRows, goldRows, lowvolRows, nowMs) {
    const base = bundle.dashboard, start = JSON.parse(JSON.stringify(bundle.state));
    const stock = buildSeries(stockRows, "159915"), gold = buildSeries(goldRows, "518880"), lowvol = buildSeries(lowvolRows, "563020");
    if (!start.repair_count && start.repair_count !== 0) start.repair_count = 0;
    start.repair_count = Number(start.repair_count || 0); start.repair_probe_active = !!start.repair_probe_active; start.repair_last_C = !!start.repair_last_C;
    start.gold_actual_weight = Number(start.gold_actual_weight);
    if (![5, 15, 25].includes(start.gold_actual_weight)) throw new Error("缺少有效的黄金实际目标权重（只允许5、15、25）");
    start.lowvol_risk_on = !!start.lowvol_risk_on; start.lowvol_guard_active = !!start.lowvol_guard_active;
    const sIdx = new Map(stock.map(function (x, i) { return [x.d, i]; })), gIdx = new Map(gold.map(function (x, i) { return [x.d, i]; })), lIdx = new Map(lowvol.map(function (x, i) { return [x.d, i]; }));
    const latest = stock[stock.length - 1].d, today = isoOf(nowMs);
    if (gold[gold.length - 1].d !== latest) throw new Error("两个资产最新数据日期不一致");
    if (lowvol[lowvol.length - 1].d !== latest) throw new Error("红利低波最新数据日期与股票不一致");
    if (latest < start.as_of) throw new Error("数据源日期早于已保存快照");
    if (latest > today) throw new Error("净值日期晚于当前日期");
    const cal = makeCalendar(base.schedule);
    const expectedParts = String(base.schedule.time || "17:00").split(":").map(Number);
    const expectedHour = Number.isFinite(expectedParts[0]) ? expectedParts[0] : 17, expectedMinute = Number.isFinite(expectedParts[1]) ? expectedParts[1] : 0;
    const nowClock = new Date(nowMs + SH), afterSchedule = nowClock.getUTCHours() * 60 + nowClock.getUTCMinutes() >= expectedHour * 60 + expectedMinute;
    let expectedTradingDate = today;
    for (let i = 0; i < 31; i++) { const st = cal.status(expectedTradingDate); if (st === "open" || st === "assumed_open") break; expectedTradingDate = addIso(expectedTradingDate, -1); }
    const pendingSchedule = latest < expectedTradingDate && !afterSchedule, waitingForToday = latest < expectedTradingDate && afterSchedule;
    const freshDates = stock.filter(function (x) { return x.d > start.as_of && x.d <= latest; }).map(function (x) { return x.d; });
    if (!freshDates.length) {
      const shown = Object.assign({}, base, { waiting_for_today: waitingForToday, pending_schedule: pendingSchedule, expected_trading_date: expectedTradingDate });
      return { dashboard: shown, updated: false, latest: latest, today: today, expected_trading_date: expectedTradingDate, waiting_for_today: waitingForToday, pending_schedule: pendingSchedule, note: waitingForToday ? "已到确认时间，等待今日正式净值" : (pendingSchedule ? "尚未到今日确认时间" : "已是最新收盘确认") };
    }
    for (const d of freshDates) { if (!gIdx.has(d)) throw new Error("黄金ETF缺少同日复权记录 " + d); if (!lIdx.has(d)) throw new Error("红利低波ETF缺少同日复权记录 " + d); }
    const anchorDate = start.initial_anchor.as_of;
    if (!sIdx.has(anchorDate) || !gIdx.has(anchorDate) || !lIdx.has(anchorDate)) throw new Error("数据源缺少起始快照日期");
    const fS = base.indicators.stock.P / stock[sIdx.get(anchorDate)].raw;
    const fG = base.indicators.gold.P / gold[gIdx.get(anchorDate)].raw;
    const fL = base.indicators.lowvol.P / lowvol[lIdx.get(anchorDate)].raw;
    const previousSnapshotDate = start.as_of;
    let events = [], latestRec = null, state = start;
    const table = base.table;
    function rowFor(stockState, b, probe, goldWeight, guardActive) {
      const kind = probe ? "修复试探" : "常规";
      const r = table.find(function (x) { return x.kind === kind && !!x.guard === !!guardActive && x.stock === stockState && x.brake_state === b && Number(x.gold_weight) === Number(goldWeight); });
      if (!r) throw new Error("缺少目标状态 " + kind + "/" + stockState + "/" + b + "档/黄金" + goldWeight + "%/" + (guardActive ? "低波自保" : "常规"));
      return r;
    }
    for (const d of freshDates) {
      const before = { weekly_stock: state.weekly_stock, weekly_gold: state.weekly_gold, gold_actual_weight: Number(state.gold_actual_weight), brake_state: state.brake_state, tilt: !!state.v6_tilt_active, probe: !!state.repair_probe_active, repair_count: Number(state.repair_count || 0), lowvol_risk_on: !!state.lowvol_risk_on, guard_active: !!state.lowvol_guard_active, target: state.target_pct_bond_lowvol_gold_chinext.slice() };
      const si = sIdx.get(d), gi = gIdx.get(d), reasons = [];
      const confirm = cal.isLastWeek(d);
      if (confirm) {
        const sm = side(stock, si, fS), gm = side(gold, gi, fG);
        const ns = weekly(state.weekly_stock, sm, "股票周频");
        const ngRaw = weekly(state.weekly_gold, gm, "黄金周频");
        const ng = [ngRaw[0], ngRaw[1].map(function (reason) { return reason.replace("黄金周频OFF→ON：", "黄金信号转强（目标25%）：").replace("黄金周频ON→OFF：", "黄金信号转弱（目标5%）："); })];
        reasons.push.apply(reasons, ns[1]); reasons.push.apply(reasons, ng[1]);
        state.weekly_stock = ns[0]; state.weekly_gold = ng[0];
        state.weekly_stock_effective = ns[0] === "ON" ? 1 : 0; state.weekly_gold_effective = ng[0] === "ON" ? 1 : 0;
        state.weekly_stock_last_confirmed_date = d; state.weekly_gold_last_confirmed_date = d;
        const desiredGold = state.weekly_gold === "ON" ? 25 : 5, oldGoldActual = Number(state.gold_actual_weight);
        let newGoldActual = oldGoldActual;
        if (newGoldActual < desiredGold) newGoldActual = Math.min(desiredGold, newGoldActual + 10);
        else if (newGoldActual > desiredGold) newGoldActual = Math.max(desiredGold, newGoldActual - 10);
        if (newGoldActual !== oldGoldActual) {
          state.gold_actual_weight = newGoldActual;
          reasons.push("黄金三档平滑：实际目标仓位" + oldGoldActual + "%→" + newGoldActual + "%（周频信号" + (state.weekly_gold === "ON" ? "偏强" : "偏弱") + "，最终目标档" + desiredGold + "%，每次周度复核最多调整10个百分点）");
        }
      }
      const bm = brakeMetrics(stock, si, fS);
      const nb = brake(Number(state.brake_state), bm); reasons.push.apply(reasons, nb[1]); state.brake_state = nb[0]; state.brake_name = BRAKE_NAMES[nb[0]]; state.lambda = LAMBDAS[nb[0]];
      const active = state.weekly_stock === "ON" && nb[0] === 0;
      if (active !== before.tilt) reasons.push("创业板倾斜" + (active ? "启用：股票周频ON且止跌正常0档" : "暂停：不再同时满足股票ON且止跌正常"));
      state.v6_tilt_active = active; state.v6_tilt_status = active ? "启用" : "暂停";
      const cToday = bm.P_over_MA20 > 1.05 && bm.DD20_pct > -8;
      const prevCount = Number(state.repair_count || 0); const count = cToday ? Math.min(3, prevCount + 1) : 0;
      const probe = state.weekly_stock === "OFF" && nb[0] === 0 && count >= 3;
      state.repair_count = count; state.repair_last_C = cToday; state.repair_probe_active = probe; state.repair_last_checked_date = d; state.repair_probe_status = probeStatus(state);
      if (probe !== before.probe) {
        if (probe) reasons.push("修复试探启用：股票周频OFF且止跌正常0档，连续" + count + "/3个交易日满足修复条件（P>MA20×1.05且DD20>-8%）");
        else if (state.weekly_stock === "ON") reasons.push("修复试探交回正式股票周频ON规则，不再按试探仓覆盖");
        else if (nb[0] !== 0) reasons.push("修复试探失效：止跌转为" + BRAKE_NAMES[nb[0]] + "，回到对应防守权重");
        else if (!cToday) reasons.push("修复试探退出：收盘不再满足修复条件C（P/MA20=" + bm.P_over_MA20.toFixed(4) + "、DD20=" + bm.DD20_pct.toFixed(4) + "%）");
      }
      const li = lIdx.get(d), lm = brakeMetrics(lowvol, li, fL), prevRisk = !!state.lowvol_risk_on;
      let lvRisk = prevRisk;
      if (!lvRisk && lm.DD20_pct <= -10) lvRisk = true;
      else if (lvRisk && lm.P_over_MA20 > 1.05 && lm.DD20_pct > -8) lvRisk = false;
      state.lowvol_risk_on = lvRisk;
      if (lvRisk !== prevRisk) reasons.push(lvRisk ? "低波自身风险打开：DD20_lv=" + lm.DD20_pct.toFixed(4) + "%≤−10%" : "低波自身风险恢复：P_lv/MA20_lv=" + lm.P_over_MA20.toFixed(4) + ">1.05 且 DD20_lv=" + lm.DD20_pct.toFixed(4) + "%>−8%");
      const guardActive = lvRisk && state.weekly_stock === "OFF" && !probe && nb[0] === 0;
      state.lowvol_guard_active = guardActive;
      if (guardActive && !before.guard_active) reasons.push("低波自保开关启用：低波自身风险打开，且股票OFF、未处于修复试探、止跌正常0档；低波目标减半，差额转入债券");
      else if (!guardActive && before.guard_active) reasons.push("低波自保开关停止：" + (!lvRisk ? "低波自身恢复normal，回补低波目标" : "资格不再满足（股票转ON、进入修复试探或止跌非0档），按v8基础目标") + "；相应调整债券");
      const row = rowFor(state.weekly_stock, nb[0], probe, state.gold_actual_weight, guardActive);
      const target = row.weights.slice(); state.target_pct_bond_lowvol_gold_chinext = target; state.target_text = targetText(target);
      const monthEnd = cal.isLastMonth(d);
      const changed = before.weekly_stock !== state.weekly_stock || before.weekly_gold !== state.weekly_gold || before.gold_actual_weight !== Number(state.gold_actual_weight) || before.brake_state !== nb[0] || before.tilt !== active || before.probe !== probe || before.guard_active !== guardActive;
      if (changed) state.last_signal_change_date = d;
      if (monthEnd) state.last_month_end_confirmed_date = d;
      const rec = { signal_date: d, is_weekly_confirmation_day: confirm, is_month_end_trading_day: monthEnd, state_changed: changed, reasons: reasons, target_changed: before.target.join("|") !== target.join("|"), before: before, after: { weekly_stock: state.weekly_stock, weekly_gold: state.weekly_gold, gold_actual_weight: Number(state.gold_actual_weight), brake_state: nb[0], tilt: active, probe: probe, repair_count: count, lowvol_risk_on: lvRisk, guard_active: guardActive, target: target } };
      latestRec = rec;
      if (changed || monthEnd) events.push({ type: changed ? "state_change" : "month_end_rebalance", signal_date: d, month_end_rebalance_day: monthEnd, reasons: reasons.slice(), target_text: state.target_text, after: rec.after, before: before });
    }
    state.as_of = latest;
    const si = sIdx.get(latest), gi = gIdx.get(latest);
    state.indicators = { as_of: latest, stock: side(stock, si, fS), gold: side(gold, gi, fG), brake: brakeMetrics(stock, si, fS), lowvol: brakeMetrics(lowvol, lIdx.get(latest), fL), normalization: "复权总回报指数定基到起始快照；仅比例与回撤用于信号。" };
    const nxt = cal.nextTrading(latest), nxtText = nxt ? nxt + "（" + weekdayCn(nxt) + "）" : "下一交易日（日历未覆盖，需核实）";
    let kind = "none", actionText = "无。维持现有仓位，不因未跨阈值的日常波动操作。";
    if (latestRec && latestRec.target_changed) { kind = "state_change"; actionText = "下一交易日（" + nxtText + "）收盘按新目标调整至：" + state.target_text + "。"; if (latestRec.is_month_end_trading_day) actionText += "当日同时是月度例行再平衡确认日，按该唯一目标一次调整，不重复叠加。"; }
    else if (latestRec && latestRec.is_month_end_trading_day) { kind = "month_end_rebalance"; actionText = "下一交易日（" + nxtText + "）收盘按当前目标做月度例行再平衡：" + state.target_text + "。"; }
    state.last_decision = { signal_date: latest, action_required: kind !== "none", action_kind: kind, next_trading_day: nxt, action_text: actionText, events_since_last_run: events };
    const dailyDelta = {
      previous_date: freshDates.length > 1 ? freshDates[freshDates.length - 2] : previousSnapshotDate,
      signal_date: latest,
      state_changed: !!latestRec.state_changed,
      target_changed: !!latestRec.target_changed,
      month_end_rebalance_day: !!latestRec.is_month_end_trading_day,
      reasons: latestRec.reasons.slice(),
      previous: latestRec.before,
      current: latestRec.after
    };
    state.repair_probe_status = probeStatus(state);
    const out = JSON.parse(JSON.stringify(base));
    out.generated_at = new Date(nowMs).toISOString();
    out.as_of = latest; out.as_of_weekday = weekdayCn(latest); out.is_anchor = false; out.data_status = "confirmed_close_client_recomputed";
    out.confirmation_label = latest === today ? "盘后收盘数据 · 已确认" : "最近收盘确认 · 已确认";
    out.weekly_stock = state.weekly_stock; out.weekly_gold = state.weekly_gold;
    out.weekly_stock_last_confirmed_date = state.weekly_stock_last_confirmed_date; out.weekly_gold_last_confirmed_date = state.weekly_gold_last_confirmed_date;
    out.brake_state = state.brake_state; out.brake_name = state.brake_name; out.lambda = state.lambda;
    out.v6_tilt_active = !!state.v6_tilt_active; out.v6_tilt_status = state.v6_tilt_active ? "启用" : "暂停";
    out.gold_actual_weight = Number(state.gold_actual_weight); out.gold_desired_weight = state.weekly_gold === "ON" ? 25 : 5; out.gold_smoothing_step_pct = 10;
    out.lowvol_risk_on = !!state.lowvol_risk_on; out.lowvol_guard_active = !!state.lowvol_guard_active; out.lowvol_multiplier = state.lowvol_guard_active ? 0.5 : 1;
    out.lowvol_eligible = state.weekly_stock === "OFF" && !state.repair_probe_active && Number(state.brake_state) === 0;
    out.repair_count = state.repair_count; out.repair_probe_active = !!state.repair_probe_active; out.repair_last_C = !!state.repair_last_C; out.repair_last_checked_date = state.repair_last_checked_date; out.repair_probe_status = probeStatus(state);
    out.target_pct = state.target_pct_bond_lowvol_gold_chinext; out.target_text = state.target_text; out.effective_equity_pct = Number(out.target_pct[1]) + Number(out.target_pct[3]);
    out.last_signal_change_date = state.last_signal_change_date || null; out.last_month_end_confirmed_date = state.last_month_end_confirmed_date || null; out.last_run_at = nowMs ? new Date(nowMs).toISOString() : null;
    out.indicators = state.indicators; out.decision = state.last_decision; out.next_trading_day_after_asof = nxt; out.next_trading_day_weekday = nxt ? weekdayCn(nxt) : null;
    out.daily_delta = dailyDelta;
    out.events = events.slice(-8).reverse();
    out.waiting_for_today = waitingForToday; out.pending_schedule = pendingSchedule; out.expected_trading_date = expectedTradingDate;
    out.table.forEach(function (row) { row.is_current = row.kind === (state.repair_probe_active ? "修复试探" : "常规") && !!row.guard === !!state.lowvol_guard_active && row.stock === state.weekly_stock && Number(row.gold_weight) === Number(state.gold_actual_weight) && row.brake_state === state.brake_state; });
    if (out.holdings) out.holdings.v6_comparison.target_pct = out.target_pct.slice();
    out.source.name = base.source.name + " · 页面打开时重算";
    out.source.live_feed = "交易日" + (base.schedule.time || "17:00") + "后或下次打开页面时，按东方财富正式复权净值在浏览器内从已确认快照逐日重算；不依赖个人电脑开机。";
    return { dashboard: out, updated: true, latest: latest, today: today, expected_trading_date: expectedTradingDate, waiting_for_today: waitingForToday, pending_schedule: pendingSchedule, note: waitingForToday ? "已到确认时间，等待今日正式净值" : (pendingSchedule ? "尚未到今日确认时间" : (latest === today ? "已更新至今日收盘确认" : "已更新至最近收盘确认")) };
  }

  async function compute(bundle) {
    const rows = await Promise.all([workerRows("159915"), workerRows("518880"), workerRows("563020")]);
    return replay(bundle, rows[0], rows[1], rows[2], Date.now());
  }

  window.PortfolioEngine = { compute: compute, replay: replay, _test: { buildSeries: buildSeries, side: side, brakeMetrics: brakeMetrics, weekly: weekly, brake: brake, probeStatus: probeStatus, makeCalendar: makeCalendar } };
})();
