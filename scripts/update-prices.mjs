// 每天由 GitHub Actions 執行：抓台股、美股收盤價與美元匯率，寫進 prices.json
// 任何一個來源抓不到時，保留上一次的資料，不會把價格清空
import { readFile, writeFile } from 'node:fs/promises';

const OUT = 'prices.json';
const NAMES_OUT = 'names.json';   // 股票名稱（新增持股時搜尋用、列表顯示名稱）
const NAMES = { tw: {}, us: {} };
const prev = await readFile(OUT, 'utf8').then(JSON.parse).catch(() => ({}));
const US_LIST = 'us-tickers.txt';
const UA = { 'User-Agent': 'Mozilla/5.0 (finger price bot)' };

const num = v => { const n = parseFloat(String(v ?? '').replace(/,/g, '')); return Number.isFinite(n) && n > 0 ? n : null; };
// 民國日期 1151212 → 2026-12-12
const roc = s => { s = String(s || ''); if (!/^\d{7}$/.test(s)) return null; return `${+s.slice(0, 3) + 1911}-${s.slice(3, 5)}-${s.slice(5, 7)}`; };
const today = () => new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);   // 台北日期

async function getJSON(url) { const r = await fetch(url, { headers: UA }); if (!r.ok) throw new Error(`${url} → HTTP ${r.status}`); return r.json(); }
async function getText(url) { const r = await fetch(url, { headers: UA }); if (!r.ok) throw new Error(`${url} → HTTP ${r.status}`); return r.text(); }

// 台股：上市（證交所）＋ 上櫃（櫃買中心），全部代號的收盤價
async function twPrices() {
  const px = {}, dates = [];
  const add = (rows, codeKeys, closeKeys) => {
    let date = null;
    for (const r of rows || []) {
      const code = codeKeys.map(k => r[k]).find(Boolean), p = num(closeKeys.map(k => r[k]).find(v => v != null));
      if (code && p) px[String(code).trim().toUpperCase()] = p;
      const nm = String(r.Name || r.CompanyName || '').trim(); if (code && nm && !/[購售]\d+$/.test(nm)) NAMES.tw[String(code).trim().toUpperCase()] = nm;   // 權證不收
      const d = roc(r.Date); if (d && (!date || d > date)) date = d;
    }
    if (date) dates.push(date);
  };
  const errs = [];
  // 上市：先用證交所「每日收盤行情」（收盤後約一小時就有當天資料），沒有當天資料才改用 OpenAPI（通常隔天才更新）
  let listed = false;
  try {
    const t = today(), j = await getJSON(`https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX?date=${t.replace(/-/g, '')}&type=ALLBUT0999&response=json`);
    const tables = (j.tables || []).filter(tb => (tb.fields || []).includes('證券代號') && (tb.fields || []).includes('收盤價'));
    let n = 0;
    for (const tb of tables) {
      const ci = tb.fields.indexOf('證券代號'), ni = tb.fields.indexOf('證券名稱'), pi = tb.fields.indexOf('收盤價');
      for (const row of tb.data || []) {
        const code = String(row[ci] || '').trim().toUpperCase(), p = num(row[pi]), nm = String(row[ni] || '').trim();
        if (code && p) { px[code] = p; n++; }
        if (code && nm && !/[購售]\d+$/.test(nm)) NAMES.tw[code] = nm;
      }
    }
    if (n > 500) { listed = true; dates.push(t); console.log(`上市（每日收盤行情）：${n} 檔`); }
    else console.warn(`⚠️ 上市每日收盤行情：今天還沒有資料（${j.stat || '無資料'}）`);
  } catch (e) { console.warn('⚠️ 上市每日收盤行情：' + e.message); }
  if (!listed) {
    try { add(await getJSON('https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL'), ['Code'], ['ClosingPrice']); }
    catch (e) { errs.push('上市：' + e.message); if (prev.tw?.date) dates.push(prev.tw.date); }
  }
  let otc = false;
  for (let i = 0; i < 2 && !otc; i++) {   // 上櫃偶爾連線失敗：重試一次
    try { add(await getJSON('https://www.tpex.org.tw/openapi/v1/tpex_mainboard_daily_close_quotes'), ['SecuritiesCompanyCode', 'Code'], ['Close', 'ClosingPrice']); otc = true; }
    catch (e) { errs.push(`上櫃（第 ${i + 1} 次）：` + e.message); if (!i) await new Promise(r => setTimeout(r, 5000)); }
  }
  if (!otc && prev.tw?.date) dates.push(prev.tw.date);   // 上櫃沿用上次的價格，日期也不能標得比上次新
  errs.forEach(e => console.warn('⚠️ ' + e));
  dates.sort();   // 上市、上櫃各自的資料日期取較舊的一天，不會把還沒更新的價格標成今天
  return Object.keys(px).length ? { date: dates[0] || today(), px } : null;
}

// 紐約時間：判斷美股是否在交易時段（盤中抓到的是即時價，不是收盤價）
const nyParts = (ms = Date.now()) => Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' }).formatToParts(new Date(ms)).map(x => [x.type, x.value]));
const nyDate = ms => { const q = nyParts(ms); return `${q.year}-${q.month}-${q.day}`; };
const usSession = () => { const q = nyParts(), m = +q.hour * 60 + +q.minute; return !['Sat', 'Sun'].includes(q.weekday) && m >= 9 * 60 + 25 && m < 16 * 60 + 20; };   // 9:25～16:20（前後各留一點緩衝）

// 美股單檔：最近一個「完整交易日」的收盤價（Yahoo 每日K線；當天還沒收盤就用前一天）
async function usOne(t) {
  try {
    const j = await getJSON(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(t.replace('.', '-'))}?range=10d&interval=1d`);   // BRK.B → Yahoo 用 BRK-B
    const r = j?.chart?.result?.[0], ts = r?.timestamp || [], cl = r?.indicators?.quote?.[0]?.close || [];
    const m = r?.meta, reg = m?.currentTradingPeriod?.regular, now = Date.now() / 1000;
    if (!usSession() && num(m?.regularMarketPrice) && m?.regularMarketTime) return { p: Math.round(num(m.regularMarketPrice) * 100) / 100, d: nyDate(m.regularMarketTime * 1000) };   // 收盤後：Yahoo 的 regularMarketPrice 就是當天正規交易時段的收盤價（不含盤後）
    let i = ts.length - 1;
    if (reg && i >= 0 && ts[i] >= reg.start && now < reg.end + 15 * 60) i--;   // 最後一根是今天、而且還沒收盤 → 不算
    for (; i >= 0; i--) { const p = num(cl[i]); if (p) return { p: Math.round(p * 100) / 100, d: nyDate(ts[i] * 1000) }; }
  } catch (e) { console.warn(`⚠️ Yahoo ${t}：${e.message}`); }
  if (!usSession()) {   // 備援：Stooq 盤中給的是即時價，所以只在收盤後使用
    try {
      const csv = await getText(`https://stooq.com/q/l/?s=${t.toLowerCase()}.us&f=sd2c&h&e=csv`);
      const [, row] = csv.trim().split(/\r?\n/), [, d, c] = (row || '').split(','), p = num(c);
      if (p) return { p, d };
    } catch (e) { console.warn(`⚠️ Stooq ${t}：${e.message}`); }
  }
  return null;
}
// 即時報價（匯率備援用）
async function yahooLive(t) {
  try {
    const j = await getJSON(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(t)}?range=5d&interval=1d`);
    const m = j?.chart?.result?.[0]?.meta, p = num(m?.regularMarketPrice);
    if (p) return { p, d: new Date((m.regularMarketTime || 0) * 1000).toISOString().slice(0, 10) };
  } catch (e) { console.warn(`⚠️ Yahoo ${t}：${e.message}`); }
  return null;
}
// 美股全部：Nasdaq 篩選器一次回傳所有上市股票與 ETF 的最新價（盤後執行時就是收盤價）
const NASDAQ_H = { ...UA, 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36', Accept: 'application/json, text/plain, */*', Origin: 'https://www.nasdaq.com', Referer: 'https://www.nasdaq.com/' };
function rowsOf(o) {   // 回傳格式偶爾調整，所以直接找「有 symbol 欄位的陣列」
  if (Array.isArray(o)) return o.length && o[0] && typeof o[0] === 'object' && 'symbol' in o[0] ? o : o.flatMap(rowsOf);
  if (o && typeof o === 'object') return Object.values(o).flatMap(rowsOf);
  return [];
}
async function usAll() {
  const px = {};
  if (usSession()) { console.log('美股交易中：全美股暫不更新（避免把盤中價當成收盤價）'); return px; }
  for (const [name, url] of [['股票', 'https://api.nasdaq.com/api/screener/stocks?tableonly=true&download=true'], ['ETF', 'https://api.nasdaq.com/api/screener/etf?tableonly=true&download=true']]) {
    try {
      const r = await fetch(url, { headers: NASDAQ_H }); if (!r.ok) throw new Error('HTTP ' + r.status);
      let n = 0;
      for (const row of rowsOf(await r.json())) {
        const t = String(row.symbol || '').trim().toUpperCase().replace('/', '-'), p = num(String(row.lastsale ?? row.lastSalePrice ?? '').replace('$', ''));
        if (t && p) { px[t] = p; n++; }
        const nm = String(row.name || row.companyName || '').trim().replace(/\s+(Class [A-Z] )?(Common Stock|Ordinary Shares|Common Shares|American Depositary Shares|Depositary Shares).*$/i, (m, c) => c ? ' ' + c.trim() : '');
        if (t && nm) NAMES.us[t] = nm;
      }
      console.log(`Nasdaq ${name}：${n} 檔`);
      if (!n) console.log(`Nasdaq ${name} 回傳內容開頭：` + JSON.stringify(await (await fetch(url, { headers: NASDAQ_H })).json()).slice(0, 400));
    } catch (e) { console.warn(`⚠️ Nasdaq ${name}：${e.message}`); }
  }
  return px;
}
async function usPrices(list) {
  const px = await usAll(); let date = null;
  for (const t of list) { const r = await usOne(t); if (r) { px[t] = r.p; if (r.d && (!date || r.d > date)) date = r.d; } await new Promise(z => setTimeout(z, 300)); }   // 每檔間隔 0.3 秒，避免被 Yahoo 擋
  const usDay = () => { let ms = Date.now(); if (usSession() || +nyParts().hour < 9) ms -= 86400e3; while (['Sat', 'Sun'].includes(nyParts(ms).weekday)) ms -= 86400e3; return nyDate(ms); };   // 最近一個已收盤的交易日
  return Object.keys(px).length ? { date: date || usDay(), px } : null;
}

// 美元匯率：臺灣銀行即期買入／賣出的中間價；失敗再試 Yahoo
async function usdTwd() {
  try {
    const csv = await getText('https://rate.bot.com.tw/xrt/flcsv/0/day');
    const row = csv.split(/\r?\n/).map(l => l.split(',')).find(c => c[0] && c[0].trim() === 'USD');
    const buy = num(row?.[3]), sell = num(row?.[13]);
    if (buy && sell && buy > 20 && sell < 50) return { date: today(), rate: Math.round((buy + sell) / 2 * 1000) / 1000, src: '臺灣銀行即期中價' };
  } catch (e) { console.warn('⚠️ 臺灣銀行匯率：' + e.message); }
  const r = await yahooLive('TWD=X');
  if (r && r.p > 20 && r.p < 50) return { date: r.d, rate: Math.round(r.p * 1000) / 1000, src: 'Yahoo' };
  return null;
}

// 美股清單：Finger 使用者持有的美股代號（App 自動回報到 Firestore 的 tickers 共用清單，只有代號）＋ us-tickers.txt（選用）
const FIREBASE_PROJECTS = ['finger-tw', 'ellen-money'];   // 正式環境＋測試環境，兩邊回報的代號合併
async function heldTickers() {
  const out = [];
  for (const proj of FIREBASE_PROJECTS) {
    let token = '', n = 0;
    try {
      do {
        const j = await getJSON(`https://firestore.googleapis.com/v1/projects/${proj}/databases/(default)/documents/tickers?pageSize=300&mask.fieldPaths=seen${token ? '&pageToken=' + encodeURIComponent(token) : ''}`);
        for (const d of j.documents || []) { out.push(decodeURIComponent(d.name.split('/').pop())); n++; }
        token = j.nextPageToken || '';
      } while (token);
      console.log(`持有中的美股代號（${proj}）：${n} 檔`);
    } catch (e) { console.warn(`⚠️ 讀取美股代號清單（${proj}）：` + e.message); }
  }
  return out;
}
const list = [...new Set([...(await heldTickers()), ...(await readFile(US_LIST, 'utf8').catch(() => ''))
  .split(/\r?\n/).map(s => s.replace(/#.*/, '').trim().toUpperCase()).filter(Boolean)].filter(t => /^[A-Z][A-Z0-9.-]{0,9}$/.test(t)))];

const [tw, us, fx] = await Promise.all([twPrices(), usPrices(list), usdTwd()]);
const next = {
  tw: tw ? { date: tw.date, px: { ...(prev.tw?.px || {}), ...tw.px } } : (prev.tw || null),
  us: us ? { date: [us.date, prev.us?.date].filter(Boolean).sort().pop(), px: { ...(prev.us?.px || {}), ...us.px } } : (prev.us || null),
  fx: fx || prev.fx || null,
};
console.log(`台股 ${tw ? Object.keys(tw.px).length + ' 檔（' + tw.date + '）' : '沿用上次'}；美股 ${us ? Object.keys(us.px).length + ' 檔，' + list.map(t => t + ' ' + us.px[t]).join(', ') + '（' + us.date + '）' : '沿用上次'}；匯率 ${fx ? fx.rate + '（' + fx.src + '）' : '沿用上次'}`);

const body = JSON.stringify(next);
if (body === JSON.stringify({ tw: prev.tw || null, us: prev.us || null, fx: prev.fx || null })) { console.log('價格沒有變動，不更新檔案'); }
else { await writeFile(OUT, body); console.log('已更新 ' + OUT); }
// 名稱：這次抓到的覆蓋上次的；某個市場這次完全沒抓到就沿用上次
const prevNames = await readFile(NAMES_OUT, 'utf8').then(JSON.parse).catch(() => ({}));
const names = { tw: { ...(prevNames.tw || {}), ...NAMES.tw }, us: { ...(prevNames.us || {}), ...NAMES.us } };   // 這次抓到的覆蓋上次的，沒抓到的保留
const nBody = JSON.stringify(names);
if (nBody !== JSON.stringify({ tw: prevNames.tw || {}, us: prevNames.us || {} })) { await writeFile(NAMES_OUT, nBody); console.log(`已更新 ${NAMES_OUT}（台股 ${Object.keys(names.tw).length}、美股 ${Object.keys(names.us).length}）`); }
if (!tw && !us && !fx) { console.error('所有來源都抓不到'); process.exitCode = 1; }
