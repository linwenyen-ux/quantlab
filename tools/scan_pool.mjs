/* 全池掃描：為「搖股票」產生各期間的排行資料。
   設計重點
     · 每檔只抓一次 5 年資料，1/2/3 年用切片算 —— 期間變 4 倍但 API 不變
     · 原始回應寫磁碟快取，重跑不重抓
     · 每檔寫一次進度檔，中斷可續跑
     · 402（額度用完）指數退避等待，不放棄
   產出 game/rank_<市場>_<年>y.js
*/
import { loadEngine } from './engine.mjs';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CACHE = path.join(HERE, '.cache');
const OUT = path.join(HERE, '..', 'game');
mkdirSync(CACHE, { recursive: true });

const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };
const MKT = (arg('market', 'TW')).toUpperCase();
const YEARS = (arg('years', '1,2,3,5')).split(',').map(Number);
const LIMIT = +arg('limit', 0);
const SYMS = (arg('syms', '') || '').split(',').map(x => x.trim()).filter(Boolean);   // 抽查用：只掃指定代號
const ITERS = +arg('iters', 5000);
const MAXY = Math.max(...YEARS);

/* FinMind token：放在 tools/.token（純文字一行），不經過對話 */
let TOKEN = '';
try { TOKEN = readFileSync(path.join(HERE, '.token'), 'utf8').trim(); } catch (e) { }

const E = loadEngine();
const { CFG, MARKETS, STRATS, isNA } = E;
/* 一定要用 setMarket：直接寫 E.MK = ... 改不到引擎內部那個 let MK 綁定 */
const applied = E.setMarket(MKT);
const MKDEF = MARKETS[MKT];
console.log(`市場 ${applied.key}｜基準 ${applied.bench}｜資料集 ${applied.ds}`);

const sleep = ms => new Promise(r => setTimeout(r, ms));
const ymd = d => d.toISOString().slice(0, 10);
const API = 'https://api.finmindtrade.com/api/v4/data';

let calls = 0, cacheHits = 0;
async function fm(params, tag) {
  const key = tag + '_' + Object.values(params).join('_').replace(/[^\w.-]/g, '');
  const f = path.join(CACHE, key + '.json');
  if (existsSync(f)) { cacheHits++; return JSON.parse(readFileSync(f, 'utf8')); }
  const qs = new URLSearchParams(params);
  if (TOKEN) qs.set('token', TOKEN);
  for (let a = 0; a < 40; a++) {
    try {
      const r = await fetch(API + '?' + qs);
      if (r.status === 402) {                  // 額度用完：等到下一個小時窗
        const wait = Math.min(600, 60 * (a + 1));
        process.stderr.write(`\n  [額度用完] 等 ${wait}s 後重試…\n`);
        await sleep(wait * 1000); continue;
      }
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      calls++;
      writeFileSync(f, JSON.stringify(j));
      await sleep(250);                        // 自我節流，避免瞬間打爆
      return j;
    } catch (e) {
      if (a >= 5) throw e;
      await sleep(1000 * Math.pow(2, a));
    }
  }
  throw new Error('重試上限');
}

const range = yrs => {
  const e = new Date(), s = new Date();
  s.setDate(s.getDate() - Math.round(yrs * 365.25) - 10);
  return [ymd(s), ymd(e)];
};

/* 和頁面 fetchBars 的對應方式必須一字不差，不然掃出來的排行跟使用者按下求籤算的不一樣。
   欄位名稱走 MKDEF.f（台股 open/max/min/close，美股 Open/High/Low/Close）——
   美股第一次掃描就是兩個分支都寫了台股欄位名，整池 546 檔算出來全是空的。
   收盤 0 的那幾天要濾掉：冷門股沒成交時 FinMind 的收盤價是 0，留著會把指標打爛。 */
function mapBars(rows) {
  const F = MKDEF.f, useAdj = MKDEF.adj && CFG.adj;
  const rnd = v => Math.round(v * 10000) / 10000;
  return (rows || []).filter(d => +d[F.c] > 0).map(d => {
    const c = +d[F.c];
    const k = (useAdj && d.Adj_Close != null && c) ? (+d.Adj_Close / c) : 1;
    return [d.date.replace(/-/g, ''), rnd(+d[F.o] * k), rnd(+d[F.h] * k),
      rnd(+d[F.l] * k), rnd(useAdj && d.Adj_Close != null ? +d.Adj_Close : c), +d[F.v] || 0];
  });
}
async function rawBars(sym) {
  const [s, e] = range(MAXY);
  const j = await fm({ dataset: MKDEF.ds, data_id: sym, start_date: s, end_date: e }, 'px');
  return mapBars(j.data);
}

console.log(`市場 ${MKT}｜期間 ${YEARS.join('/')} 年｜隨機檢定 ${ITERS} 次｜token ${TOKEN ? '有' : '無'}`);
export { fm, rawBars, E, MKT, YEARS, LIMIT, ITERS, MAXY, CACHE, OUT };

/* ---------- 一檔股票：抓一次 5 年，切成各期間 ---------- */
const { gMakeCtx, gStockScore, gSpec, gGrade, runAll, mcRun, mcVerdict,
        applyAdjTW, fetchAdjEvents, mean } = E;

/* 法人／融資／月營收一定要自己抓，不能用引擎內建的 fetchExtras：
   那一支在沙箱裡拿不到 token（FM_TOKEN 存在 localStorage），會走匿名的 300 次/小時，
   額度一滿就 catch 住回傳空陣列——靜悄悄的，掃完才發現整池少了 4 支策略沒出手。
   自己抓就會走 fm()：帶 token、寫磁碟快取、402 會等。 */
const EX_DS = { inst: 'TaiwanStockInstitutionalInvestorsBuySell',
                rev: 'TaiwanStockMonthRevenue',
                mar: 'TaiwanStockMarginPurchaseShortSale' };
async function rawExtras(sym) {
  const [a, b] = range(MAXY);
  const out = {};
  for (const [k, ds] of Object.entries(EX_DS)) {
    const j = await fm({ dataset: ds, data_id: sym, start_date: a, end_date: b }, 'ex');
    out[k] = (j.status === 200 && j.data) ? j.data : [];
  }
  return out;
}
/* 和頁面 fetchExtras 的輸出形狀一字不差；d0 是這個期間的起日（頁面是用 start_date 限制的，
   這裡抓 5 年一次再切，結果相同但 API 省 4 倍） */
function buildEx(raw, d0) {
  const instMap = {}, marMap = {};
  raw.inst.filter(r => r.date >= d0).forEach(r => {
    const d = r.date.replace(/-/g, '');
    instMap[d] = (instMap[d] || 0) + ((+r.buy || 0) - (+r.sell || 0));
  });
  raw.mar.filter(r => r.date >= d0).forEach(r => {
    marMap[r.date.replace(/-/g, '')] = +r.MarginPurchaseTodayBalance || 0;
  });
  const revList = raw.rev.filter(r => r.date >= d0).map(r => {
    const [y, m] = r.date.split('-').map(Number);
    return { know: `${y}${String(m).padStart(2, '0')}10`, rev: +r.revenue || 0,
      ym: `${r.revenue_year}/${String(r.revenue_month).padStart(2, '0')}` };
  }).filter(x => x.rev > 0).sort((x, y) => x.know < y.know ? -1 : 1);
  return { inst: instMap, margin: marMap, rev: revList,
    hasInst: Object.keys(instMap).length > 0,
    hasMargin: Object.keys(marMap).length > 0,
    hasRev: revList.length > 0 };
}

/* 必須完全比照頁面的 fetchAdjEvents：
     · f > 0 且 f <= 1.02（擋掉 after > before 的異常列）
     · 同一天可能同時出現在兩個資料集，要用「日期+因子」去重
   少了去重，同一次除權息會被 applyAdjTW 乘兩次、把過去價格壓太低，
   抱著不動就會灌水——2454 近 3 年會從 +297.23% 變成 +344.93%。 */
async function rawAdj(sym) {
  if (MKT !== 'TW') return [];
  const [s, e] = range(MAXY);
  const ev = [];
  for (const ds of ['TaiwanStockDividendResult', 'TaiwanStockSplitPrice']) {
    const j = await fm({ dataset: ds, data_id: sym, start_date: s, end_date: e }, 'adj');
    (j.data || []).forEach(r => {
      const b = +r.before_price, a = +r.after_price;
      if (b > 0 && a > 0) ev.push({ d: String(r.date).replace(/-/g, ''), f: a / b });
    });
  }
  const seen = new Set();
  return ev.filter(x => x.f > 0 && x.f <= 1.02)
    .sort((x, y) => (x.d < y.d ? -1 : 1))
    .filter(x => { const k = x.d + '|' + x.f.toFixed(6); if (seen.has(k)) return false; seen.add(k); return true; });
}

/* 合併勝率：把該檔全部策略的「已結算」交易併成一池 */
function mergedStats(R) {
  let wins = 0, n = 0, sum = 0;
  R.rows.forEach(r => {
    if (!r.trades) return;
    r.trades.forEach(t => {
      if (t.openPos) return;
      n++; sum += t.ret; if (t.ret > 0) wins++;
    });
  });
  return { tr: n, wr: n ? wins / n : null, exp: n ? 100 * (1 + sum / n) : null };
}

async function scanOne(sym, bench5) {
  const bars5raw = await rawBars(sym);
  if (!bars5raw || bars5raw.length < 60) return null;
  const divsAll = await rawAdj(sym);
  const exAll = MKT === 'TW' ? await rawExtras(sym) : null;
  const out = {};
  for (const y of YEARS) {
    /* 期間要用「日期」切，不能用根數。頁面 rangeOf(y) 是往回推 y*365.25+10 天，
       用 y*252+10 根切會多出一個月左右（2330 近 2 年：根數切 514 根從 2024-11-12 起，
       日期切 493 根從 2024-12-11 起），排行的數字就和使用者按下求籤算的對不起來。 */
    const d0s = range(y)[0], d0y = d0s.replace(/-/g, '');
    /* 還原權息一定要「先切再還原」。頁面是用 start_date 只抓這個期間的 K 棒和除權息事件，
       再 applyAdjTW；先把 5 年還原完再切，還原的基準點不同，整條價格序列會偏掉——
       2454 近 3 年：先切再還原的抱著不動是 +297.23%，先還原再切變成 +344.93%。 */
    const barsRaw = bars5raw.filter(r => r[0] >= d0y);
    if (barsRaw.length < 60) { out[y] = null; continue; }
    const divs = divsAll.filter(d => d.d >= d0y);
    const bars = (MKT === 'TW' && divs.length) ? applyAdjTW(barsRaw, divs).bars : barsRaw;
    const exRaw = exAll ? buildEx(exAll, d0s) : null;
    const d0 = bars[0][0];
    const bench = bench5 ? bench5.filter(r => r[0] >= d0) : null;
    let ctx;
    try { ctx = gMakeCtx(bars, bench, exRaw); } catch (e) { out[y] = null; continue; }
    const R = runAll(ctx);
    const base = gStockScore(R);
    const m = mergedStats(R);
    let pass = 0;
    try {
      const mc = await mcRun(ctx, R.rows, ITERS);
      Object.values(mc || {}).forEach(v => { if (v && !isNA(v.qval) && v.qval <= 0.05) pass++; });
    } catch (e) { pass = -1; }           // -1 = 鑑定失敗
    out[y] = { s: sym, bars: ctx.n, asOf: ctx.dates[ctx.n - 1], ...base,
               wr: m.wr, tr: m.tr, exp: m.exp, mcPass: pass };
  }
  return out;
}
export { scanOne, mergedStats };

/* ---------- 主迴圈：可續跑 ---------- */
/* 股票池與公司名稱都沿用舊的 rank_<市場>.js——那一份已經查過名字，這裡不必再去打 API */
const NAMES = {};
const poolOf = mk => {
  const raw = readFileSync(path.join(OUT, `rank_${mk}.js`), 'utf8');
  const rows = JSON.parse(raw.match(/=\s*(\{[\s\S]*\})\s*;?\s*$/)[1]).rows;
  rows.forEach(r => { if (r.n) NAMES[r.s] = r.n; });
  return rows.map(r => r.s);
};

async function main() {
  const pool0 = poolOf(MKT);
  const pool = SYMS.length ? SYMS : (LIMIT ? pool0.slice(0, LIMIT) : pool0);
  const progFile = path.join(HERE, `.progress_${MKT}.json`);
  let done = {};
  if (existsSync(progFile)) { try { done = JSON.parse(readFileSync(progFile, 'utf8')); } catch (e) { } }

  const [bs, be] = range(MAXY);
  const bj = await fm({ dataset: MKDEF.ds, data_id: CFG.bench, start_date: bs, end_date: be }, 'px');
  const bench5 = mapBars(bj.data);
  console.log(`基準 ${CFG.bench}：${bench5.length} 根`);
  /* 基準抓不到就整批作廢：美股第一次掃描就是基準 0 根，546 檔全部算出 null 才發現 */
  if (bench5.length < 100) {
    console.error(`\n基準 ${CFG.bench} 只有 ${bench5.length} 根，不足以回測。先修好基準再掃，否則整批資料都是空的。`);
    process.exit(1);
  }

  const t0 = Date.now();
  let ok = 0, fail = 0, skip = 0;
  for (let i = 0; i < pool.length; i++) {
    const sym = pool[i];
    if (done[sym]) { skip++; continue; }
    try {
      const r = await scanOne(sym, bench5);
      if (r) { done[sym] = r; ok++; } else { done[sym] = { err: 'no-data' }; fail++; }
      /* 第一檔就沒有任何策略出手＝設定壞了，馬上停，不要把一整池算成空的 */
      if (ok === 1 && r && !Object.values(r).some(v => v && v.played > 0)) {
        console.error(`\n第一檔 ${sym} 的 ${STRATS.length} 支策略全部沒有出手，設定一定有問題。已停止。`);
        process.exit(1);
      }
    } catch (e) {
      done[sym] = { err: String(e.message || e).slice(0, 80) }; fail++;
    }
    writeFileSync(progFile, JSON.stringify(done));
    const n = i + 1, el = (Date.now() - t0) / 1000;
    const rate = (n - skip) > 0 ? el / (n - skip) : 0;
    const eta = Math.round(rate * (pool.length - n) / 60);
    process.stdout.write(`\r  ${n}/${pool.length}  成功${ok} 失敗${fail} 跳過${skip}  `
      + `API ${calls} 快取${cacheHits}  剩約 ${eta} 分   `);
  }
  console.log('\n掃描完成，輸出檔案…');

  for (const y of YEARS) {
    const rows = [];
    for (const sym of pool) {
      const d = done[sym]; if (!d || d.err || !d[y]) continue;
      const r = d[y];
      rows.push({ s: r.s, n: NAMES[r.s] || '', bars: r.bars, asOf: r.asOf, good: r.good, played: r.played,
        dist: r.dist, rtp: r.rtp, bh: r.bh, bhMdd: r.bhMdd, buy: r.buy, hold: r.hold,
        best: r.best, wr: r.wr, tr: r.tr, exp: r.exp, mcPass: r.mcPass });
    }
    const payload = { market: MKT, years: y, extras: MKT === 'TW', iters: ITERS,
      generatedAt: new Date().toISOString().slice(0, 16).replace('T', ' '),
      pool: pool.length, failed: fail, rows };
    const f = path.join(OUT, `rank_${MKT}_${y}y.js`);
    writeFileSync(f, `window.QGAME_RANK=window.QGAME_RANK||{};window.QGAME_RANK["${MKT}_${y}"]=${JSON.stringify(payload)};`);
    console.log(`  ${path.basename(f)}  ${rows.length} 檔  ${(readFileSync(f).length / 1024).toFixed(0)} KB`);
  }
  console.log(`\nAPI 實際呼叫 ${calls} 次，快取命中 ${cacheHits} 次，耗時 ${((Date.now() - t0) / 60000).toFixed(1)} 分`);
}
main().catch(e => { console.error('\n✗', e); process.exit(1); });
