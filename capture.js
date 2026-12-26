const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const baseDir = __dirname;
const screenshotDir = path.join(baseDir, 'screenshots');
const sites = JSON.parse(fs.readFileSync(path.join(baseDir, 'sites.json'), 'utf8'));

if (!fs.existsSync(screenshotDir)) {
  fs.mkdirSync(screenshotDir, { recursive: true });
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function collectDiagnostics(page, site) {
  const diag = { url: page.url() };
  try {
    Object.assign(diag, await page.evaluate(() => ({
      title: document.title,
      iframes: Array.from(document.querySelectorAll('iframe')).map(f => f.src).slice(0, 10),
      bodyStart: (document.body ? document.body.innerText || '' : '').replace(/\s+/g, ' ').slice(0, 500)
    })));
  } catch (_) {}
  try {
    const diagFile = path.join(screenshotDir, `diag-${site.file}`);
    await page.screenshot({ path: diagFile });
    diag.screenshot = `diag-${site.file}`;
  } catch (_) {}
  return diag;
}

async function dismissCommonPopups(page) {
  const selectors = [
    'button[data-testid="elite-features-dialog-close"]',
    '[data-testid*="close"]',
    'button:has-text("Accept")',
    'button:has-text("I Accept")',
    'button:has-text("Agree")',
    'button:has-text("OK")',
    'button:has-text("Got it")',
    '#onetrust-accept-btn-handler',
    '[aria-label="Close"]',
    'button[aria-label="Close"]'
  ];

  for (const selector of selectors) {
    try {
      const locator = page.locator(selector).first();
      if (await locator.isVisible({ timeout: 1500 })) {
        await locator.click({ timeout: 1500 });
        await sleep(800);
      }
    } catch (_) {}
  }
}

async function dismissFinvizElitePopup(page) {
  const closeButton = page.locator(
    'button[data-testid="elite-features-dialog-close"]'
  ).first();

  // Check repeatedly because Finviz may inject the popup after page load or scrolling.
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      if (await closeButton.isVisible({ timeout: 2500 })) {
        console.log(`Closing Finviz Elite popup (attempt ${attempt + 1})`);

        await closeButton.click({
          timeout: 3000,
          force: true
        });

        // Confirm it has actually disappeared before proceeding.
        await closeButton.waitFor({
          state: 'hidden',
          timeout: 5000
        }).catch(() => {});
      }
    } catch (_) {}

    await sleep(700);
  }
}

// ---------- shared helpers for self-rendered captures ----------
// AAII and CME both bot-wall datacenter IPs, and the previous third-party
// fallback screenshots were wrong (blank IdleChats canvas; MacroFinance
// matrix with incorrect probabilities/calendar). So for these two we fetch
// the underlying data from reachable sources, validate it, and render the
// exact card/table layout Yuen wants ourselves via setContent.

async function fetchText(url, timeoutMs = 30000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/json,*/*'
      }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return await res.text();
  } finally { clearTimeout(timer); }
}

function stripTags(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&ndash;/g, '–')
    .replace(/\s+/g, ' ');
}

async function renderCard(page, html, targetFile, width) {
  await page.setViewportSize({ width: width + 40, height: 1200 });
  await page.setContent(html, { waitUntil: 'load' });
  await sleep(300);
  const card = page.locator('#card').first();
  await card.waitFor({ state: 'visible', timeout: 10000 });
  const box = await card.boundingBox();
  if (!box || box.width < 400 || box.height < 150) {
    throw new Error(`Rendered card too small: ${JSON.stringify(box)}`);
  }
  await card.screenshot({ path: targetFile });
  return box;
}

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// ---------- AAII ----------
// Data chain (run #169: official page Imperva-walled on the runner and
// IdleChats' data JSON fetch blocked, so both failed):
//  1. Official AAII page in browser (sometimes reachable).
//  2. insights.aaii.com/feed — AAII's own Substack RSS, plain XML, no
//     bot wall; the sentiment block in each post gives that week's
//     Bullish/Neutral/Bearish, distinct triples = distinct weeks.
//  3. surveys.bluemagicai.com — static HTML with the latest 4 weeks
//     embedded as Plotly JSON ("votes":{"recent":...}).
//  4. IdleChats data JSON in-page (last resort; blocked in run #169).
// Rendered in the official card layout whichever source wins.

function parseAAIIOfficial(text) {
  const i = text.indexOf('Recent weekly results');
  if (i < 0) return null;
  const seg = text.slice(i, i + 600);
  const rows = [];
  const re = /(\d{1,2})\/(\d{1,2})\/(\d{4})\s+([\d.]+)%\s+([\d.]+)%\s+([\d.]+)%/g;
  let m;
  while ((m = re.exec(seg)) && rows.length < 4) {
    rows.push({
      date: new Date(Date.UTC(+m[3], +m[1] - 1, +m[2])),
      bullish: +m[4], neutral: +m[5], bearish: +m[6]
    });
  }
  return rows.length === 4 ? rows : null;
}

// Week-ending Wednesday for a result published Thu-Sat: most recent
// Wednesday strictly before the publication date (UTC).
function weekEndingBefore(d) {
  const r = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  let back = (r.getUTCDay() - 3 + 7) % 7; // Wed = 3
  if (back === 0) back = 7;
  r.setUTCDate(r.getUTCDate() - back);
  return r;
}

async function fetchAAIIInsightsFeed() {
  const xml = await fetchText('https://insights.aaii.com/feed', 30000);
  const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map(m => m[1]);
  const seen = [];
  // Oldest first so the first sighting of each triple dates that week.
  for (const it of items.reverse()) {
    const dm = it.match(/<pubDate>([^<]+)<\/pubDate>/);
    const body = stripTags(it.replace(/<!\[CDATA\[|\]\]>/g, ' '));
    const m = body.match(/Bullish:\s*([\d.]+)%[^N]{0,40}Neutral:\s*([\d.]+)%[^B]{0,40}Bearish:\s*([\d.]+)%/);
    if (!dm || !m) continue;
    const pub = new Date(dm[1]);
    if (isNaN(pub)) continue;
    const row = {
      date: weekEndingBefore(pub),
      bullish: +m[1], neutral: +m[2], bearish: +m[3]
    };
    const prev = seen[seen.length - 1];
    if (prev && prev.bullish === row.bullish && prev.neutral === row.neutral &&
        prev.bearish === row.bearish) continue; // same week, later post
    seen.push(row);
  }
  seen.sort((a, b) => b.date - a.date);
  // Distinct weeks must be ~7 days apart; drop any mis-dated duplicates.
  const rows = [];
  for (const r of seen) {
    if (rows.length && (rows[rows.length - 1].date - r.date) / 86400000 < 5) continue;
    rows.push(r);
    if (rows.length === 4) break;
  }
  if (rows.length < 4) throw new Error(`insights feed: only ${rows.length} distinct weeks`);
  return rows;
}

async function fetchAAIIBlueMagic() {
  const html = await fetchText('https://sentiment.bluemagicai.com/', 60000);
  const i = html.indexOf('"votes":{"recent"');
  if (i < 0) throw new Error('bluemagicai: votes.recent JSON not found');
  const seg = html.slice(i, i + 20000);
  const trace = name => {
    const re = new RegExp(`"name":"${name}"[\\s\\S]{0,600}?"text":\\[([^\\]]*)\\][\\s\\S]{0,600}?"y":\\[([^\\]]*)\\]`);
    const m = seg.match(re);
    if (!m) throw new Error(`bluemagicai: ${name} trace not found`);
    const vals = [...m[1].matchAll(/"([\d.]+)%"/g)].map(x => +x[1]);
    const dates = [...m[2].matchAll(/"(\d{4})-(\d{2})-(\d{2})"/g)]
      .map(x => new Date(Date.UTC(+x[1], +x[2] - 1, +x[3])));
    return { vals, dates };
  };
  const bull = trace('Bullish'), neut = trace('Neutral'), bear = trace('Bearish');
  const rows = [];
  for (let k = 0; k < Math.min(4, bull.vals.length); k++) {
    const d = new Date(bull.dates[k]);
    d.setUTCDate(d.getUTCDate() - 1); // Thursday release -> week ending Wed
    rows.push({ date: d, bullish: bull.vals[k], neutral: neut.vals[k], bearish: bear.vals[k] });
  }
  if (rows.length < 4) throw new Error('bluemagicai: fewer than 4 weeks');
  return rows;
}

async function fetchAAIIIdleChats(page) {
  await page.goto('https://idlechats.com/en/aaii-sentiment', { waitUntil: 'domcontentloaded', timeout: 90000 });
  const raw = await page.evaluate(async () => {
    const r = await fetch('https://data.idlechats.com/aaii.json');
    if (!r.ok) throw new Error('aaii.json HTTP ' + r.status);
    return await r.json();
  });
  // Rows are arrays: [date, bullish, neutral, bearish, ...]; date is the
  // Thursday release date, week-ending is the Wednesday before.
  const rows = [];
  for (const r of raw) {
    if (!Array.isArray(r) || r.length < 4) continue;
    const ds = String(r[0]).trim();
    let d = null;
    let m = ds.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
    if (m) d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
    else if ((m = ds.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{2,4})/))) {
      let y = +m[3]; if (y < 100) y += y > 80 ? 1900 : 2000;
      d = new Date(Date.UTC(y, +m[1] - 1, +m[2]));
    }
    const b = parseFloat(String(r[1]).replace('%', ''));
    const n = parseFloat(String(r[2]).replace('%', ''));
    const be = parseFloat(String(r[3]).replace('%', ''));
    if (!d || isNaN(b) || isNaN(n) || isNaN(be)) continue;
    d.setUTCDate(d.getUTCDate() - 1); // release Thu -> week ending Wed
    rows.push({ date: d, bullish: b, neutral: n, bearish: be });
  }
  rows.sort((a, b) => b.date - a.date);
  return rows.slice(0, 4);
}

function validateAAII(rows) {
  if (!rows || rows.length < 4) throw new Error('AAII: fewer than 4 weekly rows');
  for (const r of rows) {
    const sum = r.bullish + r.neutral + r.bearish;
    if (sum < 98.5 || sum > 101.5) throw new Error(`AAII row sums to ${sum.toFixed(1)}%`);
  }
  const ageDays = (Date.now() - rows[0].date.getTime()) / 86400000;
  if (ageDays > 10) throw new Error(`AAII latest week is ${ageDays.toFixed(0)} days old (stale)`);
  if (ageDays < -2) throw new Error('AAII latest week is in the future');
}

async function handleAAII(page, site, targetFile) {
  let rows = null;
  let source = 'AAII';
  const attempts = [
    ['AAII', async () => {
      const html = await fetchText(site.url, 30000);
      const r = parseAAIIOfficial(stripTags(html).replace(/\s+/g, ' '));
      if (!r) throw new Error('official fetch has no Recent weekly results (bot wall?)');
      return r;
    }],
    ['AAII (browser)', async () => {
      await page.goto(site.url, { waitUntil: 'domcontentloaded', timeout: 90000 });
      await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
      const text = await page.evaluate(() => document.body ? document.body.innerText : '');
      const r = parseAAIIOfficial(text.replace(/\s+/g, ' '));
      if (!r) throw new Error('official page has no Recent weekly results (bot wall?)');
      return r;
    }],
    ['AAII via insights.aaii.com feed', () => fetchAAIIInsightsFeed()],
    ['AAII via sentiment.bluemagicai.com', () => fetchAAIIBlueMagic()],
    ['AAII via IdleChats', () => fetchAAIIIdleChats(page)]
  ];
  const errors = [];
  for (const [name, fn] of attempts) {
    try {
      rows = await fn();
      validateAAII(rows);
      source = name;
      break;
    } catch (e) {
      errors.push(`${name}: ${e.message}`);
      console.error(`AAII source failed (${name}: ${e.message})`);
      rows = null;
    }
  }
  if (!rows) throw new Error(`AAII: all sources failed — ${errors.join(' | ')}`);
  const fmt = d => `${d.getUTCMonth() + 1}/${d.getUTCDate()}/${d.getUTCFullYear()}`;
  const bars = rows.map(r => `
    <div class="week">
      <div class="wdate">${fmt(r.date)}</div>
      <div class="bar">
        <div class="seg bull" style="width:${r.bullish}%">${r.bullish.toFixed(1)}%</div>
        <div class="seg neut" style="width:${r.neutral}%">${r.neutral.toFixed(1)}%</div>
        <div class="seg bear" style="width:${r.bearish}%">${r.bearish.toFixed(1)}%</div>
      </div>
    </div>`).join('');
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
    body{margin:0;background:#fff;font-family:Arial,Helvetica,sans-serif;color:#111}
    #card{width:900px;padding:36px 44px;border:1px solid #ddd;border-radius:18px;background:#fff;box-sizing:border-box}
    .kicker{letter-spacing:2px;color:#5b6b7a;font-size:19px;font-weight:700;margin-bottom:34px}
    .we{font-size:24px;font-weight:700;margin-bottom:14px}
    .legend{display:flex;align-items:center;gap:12px;font-size:21px;margin-bottom:36px}
    .sw{width:26px;height:26px;display:inline-block}
    .bull{background:#2e7d32}.neut{background:#9e9e9e}.bear{background:#d32f2f}
    .week{margin-bottom:34px}.wdate{font-size:22px;margin-bottom:8px}
    .bar{display:flex;height:40px;width:640px}
    .seg{color:#fff;font-size:20px;font-weight:700;display:flex;align-items:center;padding-left:10px;box-sizing:border-box;overflow:hidden;white-space:nowrap}
    .src{color:#888;font-size:15px;margin-top:6px}
  </style></head><body><div id="card">
    <div class="kicker">RECENT WEEKLY RESULTS</div>
    <div class="we">Week Ending</div>
    <div class="legend"><span>Sentiment Votes</span><span class="sw bull"></span><span>Bullish</span>
    <span class="sw neut"></span><span>Neutral</span><span class="sw bear"></span><span>Bearish</span></div>
    ${bars}
    <div class="src">Source: ${esc(source)} Investor Sentiment Survey</div>
  </div></body></html>`;
  const box = await renderCard(page, html, targetFile, 900);
  console.log(`Saved AAII card (self-rendered, ${source}, latest ${fmt(rows[0].date)} ${rows[0].bullish}/${rows[0].neutral}/${rows[0].bearish}, ${Math.round(box.width)}x${Math.round(box.height)})`);
}

// ---------- Dynamic Yield Curve ----------
// StockCharts removed freecharts/yieldcurve.php (404 since 2026-12), so
// self-render from U.S. Treasury daily par yield curve rates (official
// yield.xml, current month). Latest + ~1 week ago + first entry of month.

const YC_TENORS = [
  ['1M', 'BC_1MONTH', 1/12], ['2M', 'BC_2MONTH', 2/12],
  ['3M', 'BC_3MONTH', 0.25], ['6M', 'BC_6MONTH', 0.5],
  ['1Y', 'BC_1YEAR', 1], ['2Y', 'BC_2YEAR', 2], ['3Y', 'BC_3YEAR', 3],
  ['5Y', 'BC_5YEAR', 5], ['7Y', 'BC_7YEAR', 7], ['10Y', 'BC_10YEAR', 10],
  ['20Y', 'BC_20YEAR', 20], ['30Y', 'BC_30YEAR', 30]
];

async function fetchYieldCurve() {
  const xml = await fetchText(
    'https://home.treasury.gov/sites/default/files/interest-rates/yield.xml', 30000);
  const days = [];
  for (const m of xml.matchAll(/<G_NEW_DATE>([\s\S]*?)<\/G_NEW_DATE>/g)) {
    const seg = m[1];
    const dm = seg.match(/<NEW_DATE>(\d{2})-(\d{2})-(\d{4})<\/NEW_DATE>/);
    if (!dm) continue;
    const rates = {};
    for (const [label, tag] of YC_TENORS) {
      const rm = seg.match(new RegExp(`<${tag}>([\\d.]+)</${tag}>`));
      if (rm) rates[label] = +rm[1];
    }
    if (Object.keys(rates).length >= 10) {
      days.push({ date: new Date(Date.UTC(+dm[3], +dm[1] - 1, +dm[2])), rates });
    }
  }
  days.sort((a, b) => a.date - b.date);
  if (!days.length) throw new Error('Treasury yield.xml: no curve days parsed');
  const latest = days[days.length - 1];
  const ageDays = (Date.now() - latest.date.getTime()) / 86400000;
  if (ageDays > 10) throw new Error(`Treasury yield curve latest ${latest.date.toISOString().slice(0,10)} is ${ageDays.toFixed(0)} days old (stale)`);
  for (const [label] of YC_TENORS) {
    const v = latest.rates[label];
    if (v == null || v < 0 || v > 15) throw new Error(`Treasury yield ${label} bad/missing: ${v}`);
  }
  return days;
}

async function handleYieldCurve(page, site, targetFile) {
  const days = await fetchYieldCurve();
  const latest = days[days.length - 1];
  const weekAgo = days[Math.max(0, days.length - 6)];
  const monthStart = days[0];
  const fmt = d => d.toISOString().slice(0, 10);
  const W = 900, H = 520, L = 70, R = 30, T = 30, B = 60;
  const all = days.flatMap(d => Object.values(d.rates));
  let lo = Math.floor((Math.min(...all) - 0.2) * 2) / 2;
  let hi = Math.ceil((Math.max(...all) + 0.2) * 2) / 2;
  const x = yrs => L + (Math.log(yrs) - Math.log(1/12)) /
    (Math.log(30) - Math.log(1/12)) * (W - L - R);
  const y = v => T + (hi - v) / (hi - lo) * (H - T - B);
  const line = (d, color, width) => {
    const pts = YC_TENORS.filter(([l]) => d.rates[l] != null)
      .map(([l, , yrs]) => `${x(yrs).toFixed(1)},${y(d.rates[l]).toFixed(1)}`).join(' ');
    const dots = YC_TENORS.filter(([l]) => d.rates[l] != null)
      .map(([l, , yrs]) => `<circle cx="${x(yrs).toFixed(1)}" cy="${y(d.rates[l]).toFixed(1)}" r="4" fill="${color}"/>`).join('');
    return `<polyline points="${pts}" fill="none" stroke="${color}" stroke-width="${width}"/>${dots}`;
  };
  let grid = '';
  for (let v = lo; v <= hi + 1e-9; v += 0.5) {
    grid += `<line x1="${L}" y1="${y(v)}" x2="${W-R}" y2="${y(v)}" stroke="#e3e6ea"/>` +
      `<text x="${L-8}" y="${y(v)+5}" text-anchor="end" font-size="15" fill="#5b6b7a">${v.toFixed(1)}%</text>`;
  }
  const xlabels = YC_TENORS.map(([l, , yrs]) =>
    `<text x="${x(yrs)}" y="${H-B+26}" text-anchor="middle" font-size="15" fill="#5b6b7a">${l}</text>`).join('');
  const labels = YC_TENORS.map(([l, , yrs]) =>
    `<text x="${x(yrs)}" y="${y(latest.rates[l])-12}" text-anchor="middle" font-size="15" font-weight="700" fill="#1565c0">${latest.rates[l].toFixed(2)}</text>`).join('');
  const table = YC_TENORS.map(([l]) =>
    `<td>${l}<br><b>${latest.rates[l].toFixed(2)}%</b></td>`).join('');
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
    body{margin:0;background:#fff;font-family:Arial,Helvetica,sans-serif;color:#111}
    #card{width:980px;padding:32px 40px;border:1px solid #ddd;border-radius:18px;background:#fff;box-sizing:border-box}
    .kicker{letter-spacing:2px;color:#5b6b7a;font-size:19px;font-weight:700}
    .title{font-size:30px;font-weight:700;margin:8px 0 4px}
    .legend{font-size:18px;margin:10px 0 6px}
    table{border-collapse:collapse;margin-top:14px;width:100%}
    td{border:1px solid #e3e6ea;text-align:center;padding:8px 2px;font-size:16px;color:#5b6b7a}
    td b{color:#111;font-size:18px}
    .src{color:#888;font-size:15px;margin-top:14px}
  </style></head><body><div id="card">
    <div class="kicker">U.S. TREASURY DAILY PAR YIELD CURVE</div>
    <div class="title">Yield Curve — ${fmt(latest.date)}</div>
    <div class="legend"><span style="color:#1565c0">━</span> ${fmt(latest.date)}
      &nbsp;<span style="color:#ef6c00">━</span> ${fmt(weekAgo.date)} (~1w ago)
      &nbsp;<span style="color:#9e9e9e">━</span> ${fmt(monthStart.date)} (month start)</div>
    <svg width="${W}" height="${H}">${grid}
      ${line(monthStart, '#9e9e9e', 2)}${line(weekAgo, '#ef6c00', 2)}
      ${line(latest, '#1565c0', 3.5)}${labels}${xlabels}</svg>
    <table><tr>${table}</tr></table>
    <div class="src">Source: U.S. Treasury daily par yield curve rates (home.treasury.gov yield.xml), latest ${fmt(latest.date)}. Self-rendered; StockCharts yield curve page removed.</div>
  </div></body></html>`;
  const box = await renderCard(page, html, targetFile, 980);
  console.log(`Saved Yield Curve card (self-rendered, Treasury ${fmt(latest.date)}, 10Y ${latest.rates['10Y']}%, ${Math.round(box.width)}x${Math.round(box.height)})`);
}

// ---------- CME FedWatch ----------
// CME IP-blocks datacenter runners, and MacroFinance's matrix is wrong
// (Jan-27 hike 99% vs CME 80.4%; wrong FOMC calendar). Instead compute
// CME's own methodology from 30-Day Fed Funds futures prices (Yahoo
// Finance ZQ contracts): non-meeting months anchor EFFR start/end rates,
// meeting-month averages are split by calendar days, expected change is
// split across adjacent 25bp steps and convolved meeting to meeting.
// Validated 2026-12-12: reproduces CME's Jan-Apr 2027 rows exactly
// (19.6/80.4, 7.1/41.7/51.2, 4.7/29.8/47.9/17.6).
// Meeting dates + fallback distribution: rateprobability.com (OIS),
// whose Jan-27 80.4% and implied rates match CME.

const FOMC_FALLBACK = ['2027-01-27', '2027-03-17', '2027-04-28', '2027-06-09',
  '2027-07-28', '2027-09-15', '2027-11-17', '2028-01-26'];
const MONTH_CODES = 'FGHJKMNQUVXZ';
const MONTH_NAMES = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };

async function fetchRateProbability() {
  const text = stripTags(await fetchText('https://rateprobability.com/fed'));
  const band = text.match(/Target Band:\s*([\d.]+)[–-]([\d.]+)%/);
  const effr = text.match(/Last EFFR:\s*([\d.]+)%/);
  const rows = [];
  const re = /(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{1,2}),\s+(\d{4})\s+([\d.]+)%\s+\(?([\d.]+)%\)?\s+([\d.]+)/g;
  let m;
  while ((m = re.exec(text))) {
    rows.push({
      date: new Date(Date.UTC(+m[3], MONTH_NAMES[m[1]], +m[2])),
      implied: +m[4], cumSteps: +m[6]
    });
  }
  if (!rows.length) throw new Error('rateprobability: no meeting rows parsed');
  return {
    rows,
    bandLow: band ? +band[1] : null,
    effr: effr ? +effr[1] : null
  };
}

async function fetchEFFR() {
  const j = JSON.parse(await fetchText('https://markets.newyorkfed.org/api/rates/unsecured/effr/last/1.json'));
  const r = j.refRates && j.refRates[0];
  if (!r) throw new Error('NY Fed EFFR: empty response');
  return { effr: +r.percentRate, bandLow: +r.targetRateFrom, bandHigh: +r.targetRateTo };
}

async function fetchZQPrice(year, month) { // month 0-11
  const sym = `ZQ${MONTH_CODES[month]}${String(year).slice(2)}.CBT`;
  const label = `ZQ${MONTH_CODES[month]}${String(year).slice(3)}`;
  let lastErr = null;
  for (const host of ['query1.finance.yahoo.com', 'query2.finance.yahoo.com']) {
    try {
      const j = JSON.parse(await fetchText(`https://${host}/v8/finance/chart/${sym}?range=10d&interval=1d`));
      const res = j.chart && j.chart.result && j.chart.result[0];
      if (!res) throw new Error('no chart result');
      let price = res.meta && res.meta.regularMarketPrice;
      let ts = res.meta && res.meta.regularMarketTime;
      const closes = res.indicators && res.indicators.quote && res.indicators.quote[0] && res.indicators.quote[0].close;
      if ((price == null || isNaN(price)) && closes) {
        for (let i = closes.length - 1; i >= 0; i--) {
          if (closes[i] != null) { price = closes[i]; ts = res.timestamp[i]; break; }
        }
      }
      if (price == null || isNaN(price) || price < 80 || price > 100) throw new Error(`bad price ${price}`);
      const ageDays = ts ? (Date.now() / 1000 - ts) / 86400 : 0;
      if (ageDays > 7) throw new Error(`${sym} price ${ageDays.toFixed(0)} days old (stale)`);
      return { year, month, sym, label, price };
    } catch (e) { lastErr = e; }
  }
  throw new Error(`ZQ ${sym}: ${lastErr && lastErr.message}`);
}

function monthKey(y, m) { return y * 12 + m; }
function keyToYM(k) { return { year: Math.floor(k / 12), month: k % 12 }; }
function daysInMonth(y, m) { return new Date(Date.UTC(y, m + 1, 0)).getUTCDate(); }

function computeFedWatch(meetings, prices, effr, nowET) {
  // prices: Map monthKey -> price. meetings: [{date}] sorted.
  const avg = new Map();
  for (const [k, p] of prices) avg.set(k, 100 - p);
  const meetingDay = new Map();
  for (const mt of meetings) {
    meetingDay.set(monthKey(mt.date.getUTCFullYear(), mt.date.getUTCMonth()), mt.date.getUTCDate());
  }
  // End rate for a meeting month, solved backwards from the next
  // non-meeting anchor month (CME method).
  function endAndChainStart(mk) {
    const chain = [];
    let k = mk;
    while (meetingDay.has(k)) { chain.push(k); k++; }
    if (!avg.has(k)) throw new Error('FedWatch: no anchor month after meeting');
    let end = avg.get(k);
    const ends = new Map();
    for (let i = chain.length - 1; i >= 0; i--) {
      const ck = chain[i];
      ends.set(ck, end);
      const { year, month } = keyToYM(ck);
      const n = daysInMonth(year, month);
      const d = meetingDay.get(ck);
      end = (avg.get(ck) * n - end * (n - d)) / d; // start of ck
    }
    return { end: ends.get(mk), chainStart: end };
  }
  let dist = new Map([[0, 1]]);
  let prevEnd = null;
  const out = [];
  for (const mt of meetings) {
    const mk = monthKey(mt.date.getUTCFullYear(), mt.date.getUTCMonth());
    if (!avg.has(mk)) throw new Error(`FedWatch: no futures price for meeting month ${mk}`);
    const { end, chainStart } = endAndChainStart(mk);
    let start;
    const curKey = monthKey(nowET.year, nowET.month);
    if (meetingDay.has(mk - 1) && prevEnd != null) start = prevEnd;
    else if (mk === curKey && effr != null) start = effr;
    // Previous month anchors only if it is a full future month with no
    // meeting. The current month never anchors: its average blends the
    // pre/post-decision rates (e.g. Dec-2026 avg 4.0675 vs EFFR 4.14).
    else if (mk - 1 > curKey && avg.has(mk - 1) && !meetingDay.has(mk - 1)) start = avg.get(mk - 1);
    else start = chainStart;
    const steps = (end - start) / 0.25;
    if (!isFinite(steps) || Math.abs(steps) > 3) throw new Error(`FedWatch: implausible steps ${steps}`);
    const lo = Math.floor(steps);
    const frac = steps - lo;
    const nd = new Map();
    for (const [a, pa] of dist) {
      for (const [b, pb] of [[lo, 1 - frac], [lo + 1, frac]]) {
        nd.set(a + b, (nd.get(a + b) || 0) + pa * pb);
      }
    }
    dist = nd;
    prevEnd = end;
    out.push({ date: mt.date, dist: new Map(dist), start, end });
  }
  return out;
}

function distFromCumulative(meetings) {
  // Fallback: convolve per-meeting increments from cumulative priced steps.
  let dist = new Map([[0, 1]]);
  let prev = 0;
  const out = [];
  for (const mt of meetings) {
    const steps = mt.cumSteps - prev;
    prev = mt.cumSteps;
    const lo = Math.floor(steps);
    const frac = steps - lo;
    const nd = new Map();
    for (const [a, pa] of dist) {
      for (const [b, pb] of [[lo, 1 - frac], [lo + 1, frac]]) {
        nd.set(a + b, (nd.get(a + b) || 0) + pa * pb);
      }
    }
    dist = nd;
    out.push({ date: mt.date, dist: new Map(dist) });
  }
  return out;
}

// ---------- CME FedWatch via QuikStrike direct ----------
// cmegroup.com 403 IP-blocks datacenter IPs, but the FedWatch table itself
// is served by cmegroup-tools.quikstrike.net (the iframe CME embeds), which
// does not bot-wall: entry page returns a session (global_instanceCache),
// QuikStrikeView.aspx server-renders the tool. Verified 2026-12-12 via
// fetch: HTTP 200, "Data as of" current, Jan-27 19.6/80.4 matching CME.
// Try the official image first; fall back to self-render on any failure.

async function tryQuikStrikeFedWatch(page, targetFile) {
  const fullParams = 'viewitemid=IntegratedFedWatchTool&userId=lwolf&jobRole=&company=&companyType=';
  const bareParams = 'viewitemid=IntegratedFedWatchTool';
  const referer = 'https://www.cmegroup.com/markets/interest-rates/cme-fedwatch-tool.html';
  const ptreeSel = '#ctl00_MainContent_ucViewControl_IntegratedFedWatchTool_lbPTree';
  await page.setViewportSize({ width: 1400, height: 1500 });

  async function pageState(label, resp) {
    const s = await page.evaluate(() => ({
      title: document.title,
      cache: (document.getElementById('global_instanceCache') || {}).value || '',
      ptree: !!document.getElementById('ctl00_MainContent_ucViewControl_IntegratedFedWatchTool_lbPTree'),
      body: (document.body ? document.body.innerText || '' : '').replace(/\s+/g, ' ').slice(0, 220)
    })).catch(e => ({ title: '?', cache: '', ptree: false, body: e.message }));
    console.log(`QuikStrike ${label}: status=${resp ? resp.status() : '?'} url=${page.url()} title="${s.title}" cache=${s.cache ? 'yes' : 'no'} ptree=${s.ptree} body="${s.body}"`);
    return s;
  }

  // Attempts in order; run #171 fell back fast, consistent with the entry
  // returning the "QuikStrike Error" page (also seen on plain fetch), so
  // log each attempt's state and try parameter/cookie variants before
  // giving up to the self-render.
  const attempts = [
    { label: 'entry-full', url: `https://cmegroup-tools.quikstrike.net/User/QuikStrikeTools.aspx?${fullParams}`, params: fullParams },
    { label: 'entry-bare', url: `https://cmegroup-tools.quikstrike.net/User/QuikStrikeTools.aspx?${bareParams}`, params: bareParams },
    { label: 'view-bare', url: `https://cmegroup-tools.quikstrike.net/User/QuikStrikeView.aspx?${bareParams}`, params: bareParams },
    { label: 'entry-full-after-cme', url: `https://cmegroup-tools.quikstrike.net/User/QuikStrikeTools.aspx?${fullParams}`, params: fullParams, warmCme: true }
  ];
  let lastErr = null;
  for (const attempt of attempts) {
    try {
      if (attempt.warmCme) {
        await page.goto(referer, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(e =>
          console.log(`QuikStrike warm-cme goto failed: ${e.message.split('\n')[0]}`));
      }
      const resp = await page.goto(attempt.url, { waitUntil: 'domcontentloaded', timeout: 45000, referer });
      let state = await pageState(attempt.label, resp);
      if (/QuikStrike Error/i.test(state.title)) throw new Error(`${attempt.label}: QuikStrike Error page`);
      const ptree = page.locator(ptreeSel);
      try {
        await ptree.waitFor({ state: 'visible', timeout: 15000 });
      } catch (_) {
        state = await pageState(`${attempt.label}-after-wait`, null);
        if (!state.cache) throw new Error(`${attempt.label}: no session cache and no FedWatch view (title="${state.title}")`);
        const resp2 = await page.goto(
          `https://cmegroup-tools.quikstrike.net/User/QuikStrikeView.aspx?${attempt.params}&${state.cache}`,
          { waitUntil: 'domcontentloaded', timeout: 45000, referer: attempt.url });
        state = await pageState(`${attempt.label}-view`, resp2);
        if (/QuikStrike Error/i.test(state.title)) throw new Error(`${attempt.label}: QuikStrike Error page on view`);
        await ptree.waitFor({ state: 'visible', timeout: 20000 });
      }
      await ptree.click({ timeout: 15000 });
      await page.waitForLoadState('domcontentloaded', { timeout: 30000 }).catch(() => {});
      const table = page.locator('table').filter({
        has: page.locator('text=Conditional Meeting Probabilities')
      }).first();
      await table.waitFor({ state: 'visible', timeout: 30000 });
      await sleep(1500);
      const info = await table.evaluate(el => ({
        text: (el.innerText || '').replace(/\s+/g, ' '),
        pctCells: (el.innerText.match(/\d+\.\d%/g) || []).length
      }));
      if (!/MEETING DATE/i.test(info.text) || info.pctCells < 20) {
        throw new Error(`QuikStrike table validation failed: pctCells=${info.pctCells} text="${info.text.slice(0, 200)}"`);
      }
      const box = await table.boundingBox();
      if (!box || box.width < 500 || box.height < 200) {
        throw new Error(`QuikStrike table too small: ${JSON.stringify(box)}`);
      }
      const clipY = Math.max(0, box.y - 340);
      const clip = {
        x: Math.max(0, box.x - 20),
        y: clipY,
        width: Math.min(1400, box.width + 40),
        height: (box.y + box.height + 20) - clipY
      };
      await page.screenshot({ path: targetFile, clip });
      const asOf = await page.evaluate(() => {
        const m = (document.body.innerText || '').match(/Data as of [^\n]*/);
        return m ? m[0] : 'as-of unknown';
      }).catch(() => 'as-of unknown');
      console.log(`Saved FedWatch table (QuikStrike official via ${attempt.label}, ${Math.round(clip.width)}x${Math.round(clip.height)}, ${info.pctCells} pct cells, ${asOf})`);
      return;
    } catch (e) {
      lastErr = e;
      console.error(`QuikStrike attempt ${attempt.label} failed: ${e.message.split('\n')[0]}`);
    }
  }
  throw lastErr || new Error('QuikStrike: all attempts failed');
}


// ---------- CME FedWatch official numbers via QuikStrike HTML ----------
// Plain fetch (no browser): entry -> session cache -> view -> ASP.NET
// postback lbPTree. Key detail: exclude the ctl00$buttonDefaultSubmit
// submit field from the postback payload, otherwise the server silently
// returns the Current view unchanged. Verified 2026-12-12: official
// table Jan-27 19.6/80.4 and Fed Fund Futures strip parse exactly.
async function fetchOfficialFedWatch() {
  const params = 'viewitemid=IntegratedFedWatchTool&userId=lwolf&jobRole=&company=&companyType=';
  const base = 'https://cmegroup-tools.quikstrike.net/User/';
  const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36';
  const entryRes = await fetch(`${base}QuikStrikeTools.aspx?${params}`, {
    headers: { 'User-Agent': ua, 'Referer': 'https://www.cmegroup.com/markets/interest-rates/cme-fedwatch-tool.html' }
  });
  if (!entryRes.ok) throw new Error(`QuikStrike entry HTTP ${entryRes.status}`);
  const entry = await entryRes.text();
  const cacheM = entry.match(/insid=\d+&qsid=[a-f0-9-]+/);
  if (!cacheM) throw new Error('QuikStrike entry: no session cache');
  const viewUrl = `${base}QuikStrikeView.aspx?${params}&${cacheM[0]}`;
  const viewRes = await fetch(viewUrl, { headers: { 'User-Agent': ua, 'Referer': entryRes.url } });
  if (!viewRes.ok) throw new Error(`QuikStrike view HTTP ${viewRes.status}`);
  const view = await viewRes.text();
  const asOfM = view.match(/Data as of [^<]+/);
  const asOf = asOfM ? asOfM[0].trim() : 'as-of unknown';
  const fields = new URLSearchParams();
  for (const m of view.matchAll(/<input[^>]+name="([^"]+)"[^>]*?(?:value="([^"]*)")?[^>]*>/g)) {
    if (/buttonDefaultSubmit/.test(m[1])) continue;
    fields.set(m[1], m[2] || '');
  }
  fields.set('__EVENTTARGET', 'ctl00$MainContent$ucViewControl_IntegratedFedWatchTool$lbPTree');
  fields.set('__EVENTARGUMENT', '');
  const postRes = await fetch(viewUrl, {
    method: 'POST',
    headers: { 'User-Agent': ua, 'Referer': viewUrl, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: fields.toString()
  });
  if (!postRes.ok) throw new Error(`QuikStrike postback HTTP ${postRes.status}`);
  const html = await postRes.text();
  const text = stripTags(html);
  const stripM = text.match(/Fed Fund Futures\s+((?:ZQ[A-Z]\d\s+)+)((?:\d+\.\d{4}\s*)+)/i);
  let strip = [];
  if (stripM) {
    const syms = stripM[1].trim().split(/\s+/);
    const prices = stripM[2].trim().split(/\s+/).map(Number);
    strip = syms.slice(0, 6).map((label, i) => ({ label, price: prices[i] }));
  }
  const tblM = text.match(/Conditional Meeting Probabilities\s+Meeting Date\s+((?:\d+-\d+\s+)+)([\s\S]*?)(?:As of|Loading)/i);
  if (!tblM) throw new Error('QuikStrike: Conditional Meeting Probabilities table not found');
  const cols = tblM[1].trim().split(/\s+/);
  const rows = [];
  const rowRe = new RegExp(`(\\d{1,2})\\/(\\d{1,2})\\/(\\d{4})((?:\\s+\\d+\\.\\d%){${cols.length}})`, 'g');
  let rm;
  while ((rm = rowRe.exec(tblM[2]))) {
    const values = rm[4].trim().split(/\s+/).map(v => parseFloat(v));
    rows.push({ dateLabel: `${+rm[2]}/${+rm[1]}/${rm[3]}`, values });
  }
  if (rows.length < 5) throw new Error(`QuikStrike: only ${rows.length} meeting rows parsed`);
  for (const r of rows) {
    const sum = r.values.reduce((a, b) => a + b, 0);
    if (Math.abs(sum - 100) > 1.5) throw new Error(`QuikStrike row ${r.dateLabel} sums to ${sum.toFixed(1)}%`);
  }
  return { strip, cols, rows, asOf };
}

async function renderFedWatchTable(page, targetFile, strip, cols, rows, sourceNote) {
  const stripHtml = strip.length ? `
    <div class="strip-title">FedWatch Tool</div>
    <table class="strip"><tr><th colspan="${strip.length}">FED FUND FUTURES</th></tr>
    <tr>${strip.map(q => `<td class="sym">${q.label}</td>`).join('')}</tr>
    <tr>${strip.map(q => `<td>${q.price.toFixed(4)}</td>`).join('')}</tr></table>` : `
    <div class="strip-title">FedWatch Tool</div>`;
  const bodyRows = rows.map(r => {
    const maxV = Math.max(...r.values);
    const cells = r.values.map(v =>
      `<td class="${v === maxV ? 'max' : ''}">${v.toFixed(1)}%</td>`).join('');
    return `<tr><td class="mdate">${r.dateLabel}</td>${cells}</tr>`;
  }).join('');
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
    body{margin:0;background:#fff;font-family:Arial,Helvetica,sans-serif;color:#111}
    #card{width:1100px;padding:30px 36px;background:#fff;box-sizing:border-box}
    .strip-title{font-size:30px;margin-bottom:18px}
    table{border-collapse:collapse;margin:0 auto}
    .strip{margin-bottom:30px}
    .strip th,.strip td{border:1px solid #bbb;padding:10px 22px;font-size:21px;text-align:center}
    .strip th{letter-spacing:1px}
    .strip .sym{font-weight:700}
    .prob th,.prob td{border:1px solid #bbb;padding:12px 16px;font-size:21px;text-align:center;min-width:92px}
    .prob td{background:#fffbe6}
    .prob td.max{background:#cfe8f5}
    .prob td.mdate{background:#fff;font-weight:700;text-align:right;min-width:150px}
    .prob th.title{font-size:22px;letter-spacing:.5px;background:#fff}
    .src{color:#888;font-size:15px;margin-top:16px;text-align:center}
  </style></head><body><div id="card">
    ${stripHtml}
    <table class="prob">
      <tr><th></th><th class="title" colspan="${cols.length}">CME FEDWATCH TOOL - CONDITIONAL MEETING PROBABILITIES</th></tr>
      <tr><th>MEETING<br>DATE</th>${cols.map(c => `<th>${c}</th>`).join('')}</tr>
      ${bodyRows}
    </table>
    <div class="src">${esc(sourceNote)}</div>
  </div></body></html>`;
  return renderCard(page, html, targetFile, 1100);
}

async function handleCME(page, site, targetFile) {
  // 1) Official QuikStrike screenshot in browser.
  try {
    await tryQuikStrikeFedWatch(page, targetFile);
    site._fedwatch = { source: 'official QuikStrike screenshot' };
    return;
  } catch (e) {
    console.error(`QuikStrike screenshot failed (${e.message.split('\n')[0]}); trying official numbers via HTML`);
  }
  // 2) Official numbers parsed from QuikStrike HTML, rendered in CME layout.
  try {
    const fw = await fetchOfficialFedWatch();
    const box = await renderFedWatchTable(page, targetFile, fw.strip, fw.cols, fw.rows,
      `Official CME FedWatch data via QuikStrike, rendered · ${fw.asOf}`);
    site._fedwatch = { source: 'official QuikStrike data, rendered', asOf: fw.asOf };
    console.log(`Saved FedWatch table (official QuikStrike data, rendered, ${Math.round(box.width)}x${Math.round(box.height)}, ${fw.asOf}): ` +
      `first meeting ${fw.rows[0].dateLabel} ${fw.cols.map((c, i) => `${c}=${fw.rows[0].values[i].toFixed(1)}%`).join(' ')}`);
    return;
  } catch (e) {
    console.error(`QuikStrike HTML official data failed (${e.message.split('\n')[0]}); falling back to computed FedWatch`);
  }
  // 3) rateprobability OIS, 4) ZQ self-calculated (inside self-render).
  await handleCMESelfRender(page, site, targetFile);
}

async function handleCMESelfRender(page, site, targetFile) {
  const nowET = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }));
  const et = { year: nowET.getFullYear(), month: nowET.getMonth() };

  let rp = null;
  try { rp = await fetchRateProbability(); } catch (e) { console.error(`rateprobability failed: ${e.message}`); }
  let meetings = rp ? rp.rows.filter(r => r.date.getTime() > Date.now() - 86400000) : [];
  if (meetings.length < 7) {
    meetings = FOMC_FALLBACK.map(s => ({ date: new Date(s + 'T00:00:00Z') }))
      .filter(r => r.date.getTime() > Date.now() - 86400000);
  }
  meetings = meetings.slice(0, 7);
  if (meetings.length < 4) throw new Error('FedWatch: too few future FOMC meetings known');

  let bandLow = rp && rp.bandLow;
  let effr = rp && rp.effr;
  try {
    const f = await fetchEFFR();
    bandLow = f.bandLow; effr = f.effr;
  } catch (e) { console.error(`NY Fed EFFR failed: ${e.message}`); }
  if (bandLow == null) throw new Error('FedWatch: current target band unknown');

  let rows = null;
  let strip = [];
  let sourceNote = '';
  if (rp && rp.rows.length >= 7) {
    rows = distFromCumulative(meetings.map((m, i) => ({ date: m.date, cumSteps: rp.rows[i].cumSteps })));
    sourceNote = 'Computed from OIS pricing via rateprobability.com (CME FedWatch layout)';
    site._fedwatch = { source: 'rateprobability OIS, rendered' };
    console.log('FedWatch from rateprobability OIS distribution');
  }
  try {
    if (rows) throw new Error('OIS already computed');
    const firstKey = monthKey(et.year, et.month);
    const lastMeeting = meetings[meetings.length - 1].date;
    let lastKey = monthKey(lastMeeting.getUTCFullYear(), lastMeeting.getUTCMonth()) + 1;
    const meetingKeys = new Set(meetings.map(m => monthKey(m.date.getUTCFullYear(), m.date.getUTCMonth())));
    while (meetingKeys.has(lastKey)) lastKey++;
    const prices = new Map();
    const fetched = [];
    for (let k = firstKey; k <= lastKey; k++) {
      const { year, month } = keyToYM(k);
      const q = await fetchZQPrice(year, month);
      prices.set(k, q.price);
      fetched.push(q);
    }
    rows = computeFedWatch(meetings, prices, effr, et);
    strip = fetched.slice(0, 6);
    sourceNote = 'Calculated from CME 30-Day Fed Funds futures (Yahoo Finance) using CME FedWatch methodology';
    site._fedwatch = { source: 'ZQ futures calculated, rendered' };
    console.log(`FedWatch from ZQ futures: ${fetched.map(q => `${q.label}=${q.price}`).join(' ')}`);
  } catch (e) {
    if (!rows) {
      console.error(`FedWatch ZQ computation failed (${e.message})`);
      throw e;
    }
  }

  // Validate distributions
  for (const r of rows) {
    let sum = 0;
    for (const p of r.dist.values()) sum += p;
    if (Math.abs(sum - 1) > 0.02) throw new Error(`FedWatch row sums to ${(sum * 100).toFixed(1)}%`);
  }
  // Columns: step offsets with any meaningful probability, at least -1..+2
  let minStep = -1, maxStep = 2;
  for (const r of rows) {
    for (const [s, p] of r.dist) {
      if (p >= 0.001) { minStep = Math.min(minStep, s); maxStep = Math.max(maxStep, s); }
    }
  }
  const cols = [];
  for (let s = minStep; s <= maxStep; s++) cols.push(s);
  const rangeLabel = s => {
    const lo = Math.round((bandLow + s * 0.25) * 100);
    return `${lo}-${lo + 25}`;
  };
  const stripHtml = strip.length ? `
    <div class="strip-title">FedWatch Tool</div>
    <table class="strip"><tr><th colspan="${strip.length}">FED FUND FUTURES</th></tr>
    <tr>${strip.map(q => `<td class="sym">${q.label}</td>`).join('')}</tr>
    <tr>${strip.map(q => `<td>${q.price.toFixed(4)}</td>`).join('')}</tr></table>` : `
    <div class="strip-title">FedWatch Tool</div>`;
  const bodyRows = rows.map(r => {
    let maxP = -1, maxS = null;
    for (const s of cols) { const p = r.dist.get(s) || 0; if (p > maxP) { maxP = p; maxS = s; } }
    const d = r.date;
    const cells = cols.map(s => {
      const p = (r.dist.get(s) || 0) * 100;
      return `<td class="${s === maxS ? 'max' : ''}">${p.toFixed(1)}%</td>`;
    }).join('');
    return `<tr><td class="mdate">${d.getUTCDate()}/${d.getUTCMonth() + 1}/${d.getUTCFullYear()}</td>${cells}</tr>`;
  }).join('');
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
    body{margin:0;background:#fff;font-family:Arial,Helvetica,sans-serif;color:#111}
    #card{width:1100px;padding:30px 36px;background:#fff;box-sizing:border-box}
    .strip-title{font-size:30px;margin-bottom:18px}
    table{border-collapse:collapse;margin:0 auto}
    .strip{margin-bottom:30px}
    .strip th,.strip td{border:1px solid #bbb;padding:10px 22px;font-size:21px;text-align:center}
    .strip th{letter-spacing:1px}
    .strip .sym{font-weight:700}
    .prob th,.prob td{border:1px solid #bbb;padding:12px 16px;font-size:21px;text-align:center;min-width:92px}
    .prob td{background:#fffbe6}
    .prob td.max{background:#cfe8f5}
    .prob td.mdate{background:#fff;font-weight:700;text-align:right;min-width:150px}
    .prob th.title{font-size:22px;letter-spacing:.5px;background:#fff}
    .src{color:#888;font-size:15px;margin-top:16px;text-align:center}
  </style></head><body><div id="card">
    ${stripHtml}
    <table class="prob">
      <tr><th></th><th class="title" colspan="${cols.length}">CME FEDWATCH TOOL - CONDITIONAL MEETING PROBABILITIES</th></tr>
      <tr><th>MEETING<br>DATE</th>${cols.map(s => `<th>${rangeLabel(s)}</th>`).join('')}</tr>
      ${bodyRows}
    </table>
    <div class="src">${esc(sourceNote)} · Current target ${bandLow.toFixed(2)}–${(bandLow + 0.25).toFixed(2)}%</div>
  </div></body></html>`;
  const box = await renderCard(page, html, targetFile, 1100);
  const first = rows[0];
  console.log(`Saved FedWatch table (self-rendered, ${Math.round(box.width)}x${Math.round(box.height)}): first meeting ${first.date.toISOString().slice(0, 10)} ` +
    [...first.dist.entries()].map(([s, p]) => `${rangeLabel(s)}=${(p * 100).toFixed(1)}%`).join(' '));
}

// ---------- Yahoo Earnings Calendar ----------
// The old handler screenshotted [data-testid=event-calendar-container],
// which is a small sidebar dock widget, and on weekends there are no
// earnings anyway (Sat 2026-12-12 produced a 137x80 blank). Now navigate
// to the next US trading day via ?day=YYYY-MM-DD, advance past days with
// no earnings (weekends/holidays), and capture the main calendar table
// with non-empty validation.

async function handleYahooEarnings(page, site, targetFile) {
  await page.setViewportSize({ width: 2000, height: 1600 });
  const nowET = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }));
  let target = new Date(nowET.getFullYear(), nowET.getMonth(), nowET.getDate());
  // After 16:00 ET today's earnings are mostly out; show the next day.
  if (nowET.getHours() >= 16) target.setDate(target.getDate() + 1);
  const iso = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

  let lastError = null;
  for (let attempt = 0; attempt < 8; attempt++) {
    while (target.getDay() === 0 || target.getDay() === 6) target.setDate(target.getDate() + 1);
    const day = iso(target);
    try {
      await page.goto(`https://finance.yahoo.com/calendar/earnings?day=${day}`, { waitUntil: 'domcontentloaded', timeout: 90000 });
      await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {});
      await dismissCommonPopups(page);
      // Wait for the earnings table (EPS estimate column) to render.
      await page.waitForFunction(
        () => /EPS Estimate/i.test(document.body.innerText || ''),
        { timeout: 25000 }
      );
      const info = await page.evaluate(() => {
        const tables = Array.from(document.querySelectorAll('table'));
        let best = null;
        for (const t of tables) {
          const text = t.innerText || '';
          if (/EPS/i.test(text) && t.rows.length > 1) {
            if (!best || t.rows.length > best.rows) best = { el: t, rows: t.rows.length, text: text.slice(0, 200) };
          }
        }
        if (best) {
          best.el.setAttribute('data-capture-target', '1');
          const r = best.el.getBoundingClientRect();
          return { rows: best.rows, width: r.width, height: r.height, sample: best.text.replace(/\s+/g, ' ') };
        }
        return null;
      });
      if (!info || info.rows < 2 || info.width < 500) {
        throw new Error(`no earnings table for ${day} (info=${JSON.stringify(info)})`);
      }
      const table = page.locator('table[data-capture-target="1"]').first();
      await table.scrollIntoViewIfNeeded().catch(() => {});
      await sleep(800);
      await table.screenshot({ path: targetFile });
      console.log(`Saved Yahoo earnings table for ${day}: ${info.rows} rows, ${Math.round(info.width)}x${Math.round(info.height)}, sample="${info.sample.slice(0, 100)}"`);
      return;
    } catch (e) {
      lastError = e;
      console.error(`Yahoo earnings ${day} failed: ${e.message.slice(0, 160)}; advancing a day`);
      target.setDate(target.getDate() + 1);
    }
  }
  throw new Error(`Yahoo earnings calendar: no day with earnings found in 8 tries: ${lastError && lastError.message}`);
}

async function handleFearGreed(page, site, targetFile) {
  await sleep(2500);

  const agreeSelectors = [
    'button:has-text("Agree")',
    'text=Agree',
    '[role="button"]:has-text("Agree")'
  ];

  let clicked = false;

  for (const selector of agreeSelectors) {
    try {
      const btn = page.locator(selector).first();
      if (await btn.isVisible({ timeout: 2500 })) {
        await btn.click({ timeout: 2500 });
        await sleep(2000);
        clicked = true;
        break;
      }
    } catch (_) {}
  }

  if (!clicked) {
    try {
      await page.evaluate(() => {
        const candidates = Array.from(document.querySelectorAll('button, [role="button"], div'));
        for (const el of candidates) {
          const text = (el.textContent || '').trim();
          if (text === 'Agree') {
            el.click();
            return;
          }
        }
      });
      await sleep(2000);
    } catch (_) {}
  }

  try {
    await page.evaluate(() => {
      const nodes = Array.from(document.querySelectorAll('body *'));
      for (const el of nodes) {
        const text = (el.textContent || '').toLowerCase();
        const style = window.getComputedStyle(el);

        const looksLikeConsent =
          text.includes('legal terms and privacy') ||
          text.includes('cookies') ||
          text.includes('privacy policy') ||
          text.includes('agree');

        const isOverlay =
          style.position === 'fixed' ||
          style.position === 'sticky' ||
          Number(style.zIndex || 0) > 999;

        if (looksLikeConsent && isOverlay) {
          el.remove();
        }
      }

      document.querySelectorAll('[class*="overlay"], [class*="modal"], [class*="backdrop"]').forEach(el => {
        const style = window.getComputedStyle(el);
        if (style.position === 'fixed' || Number(style.zIndex || 0) > 999) {
          el.remove();
        }
      });

      document.body.style.overflow = 'auto';
      document.documentElement.style.overflow = 'auto';
    });
  } catch (_) {}
  await sleep(1000);

  const element = page.locator('div.market-tabbed-container').first();
  await element.waitFor({ state: 'visible', timeout: 15000 });
  // 2026-12-24 fix: gauge bottom (score number) was cropped because the
  // container is taller than the viewport / clips overflow. Grow the
  // viewport, unclip the container, scroll it into view, then shoot.
  await page.setViewportSize({ width: 1400, height: 1800 });
  await element.evaluate((el) => {
    el.style.height = 'auto';
    el.style.maxHeight = 'none';
    el.style.overflow = 'visible';
    let p = el.parentElement;
    while (p) { p.style.overflow = 'visible'; p.style.maxHeight = 'none'; p = p.parentElement; }
    el.scrollIntoView({ block: 'start' });
  });
  await sleep(1000);
  await element.screenshot({ path: targetFile });

  console.log(`Saved Fear and Greed screenshot: ${site.file}`);
}

async function handleDefault(page, site, targetFile) {
  await dismissCommonPopups(page);

  // Only run the Finviz-specific close routine for Finviz URLs.
  if (site.url.includes('finviz.com')) {
    await dismissFinvizElitePopup(page);
  }

  await sleep(500);

  if (site.scrollY) {
    await page.mouse.wheel(0, site.scrollY);
    await sleep(1500);

    // The Elite popup may be injected after scrolling.
    if (site.url.includes('finviz.com')) {
      await dismissFinvizElitePopup(page);
    }
  }

  if (site.selector) {
    const element = page.locator(site.selector).first();
    await element.waitFor({ state: 'visible', timeout: 15000 });

    if (site.expectText) {
      const text = await element.innerText().catch(() => '');
      if (!text.includes(site.expectText)) {
        throw new Error(`Expected text "${site.expectText}" not found in ${site.selector} (got: ${text.slice(0, 120).replace(/\s+/g, ' ')})`);
      }
    }

    // Final popup removal immediately before element capture.
    if (site.url.includes('finviz.com')) {
      await dismissFinvizElitePopup(page);
      await sleep(300);
    }

    await element.screenshot({ path: targetFile });
    console.log(`Saved selector screenshot: ${site.file}`);
    return;
  }

  if (site.crop) {
    await page.screenshot({
      path: targetFile,
      clip: {
        x: site.crop.x,
        y: site.crop.y,
        width: site.crop.width,
        height: site.crop.height
      }
    });
    console.log(`Saved cropped screenshot: ${site.file}`);
    return;
  }

  if (site.url.includes('finviz.com')) {
    await dismissFinvizElitePopup(page);
    await sleep(300);
  }

  await page.screenshot({
    path: targetFile,
    fullPage: false
  });

  console.log(`Saved: ${site.file}`);
}

async function runCapture(page, site, targetFile) {
  // Self-rendered handlers fetch their own data; an initial goto to a
  // bot-walled/removed page must not block them.
  const selfRender = ['AAII Sentiment Survey', 'CME FedWatch Tool', 'Dynamic Yield Curve'];
  if (!selfRender.includes(site.name)) {
  await page.goto(site.url, {
    waitUntil: 'domcontentloaded',
    timeout: 90000
  });

  await sleep(site.waitAfterLoadMs || 5000);
  await dismissCommonPopups(page);
  }

  if (site.name === 'AAII Sentiment Survey') {
    await handleAAII(page, site, targetFile);
  } else if (site.name === 'Dynamic Yield Curve') {
    await handleYieldCurve(page, site, targetFile);
  } else if (site.name === 'CME FedWatch Tool') {
    await handleCME(page, site, targetFile);
  } else if (site.name === 'Yahoo Earnings Calendar') {
    await handleYahooEarnings(page, site, targetFile);
  } else if (site.name === 'CNN Fear and Greed') {
    await sleep(2000);
    await dismissCommonPopups(page);
    await handleFearGreed(page, site, targetFile);
  } else {  
    await handleDefault(page, site, targetFile);
  }
}

async function captureSite(browser, site) {
  const context = await browser.newContext({
    viewport: { width: 1800, height: 1500 },
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36',
    ignoreHTTPSErrors: true,
    deviceScaleFactor: 1
  });

  const page = await context.newPage();
  const targetFile = path.join(screenshotDir, site.file);

  const startedAt = Date.now();
  try {
    console.log(`Opening: ${site.name}`);
    await runCapture(page, site, targetFile);
    const stat = fs.existsSync(targetFile) ? fs.statSync(targetFile) : null;
    if (!stat || stat.size === 0 || stat.mtimeMs < startedAt - 1000) {
      throw new Error('Screenshot file was not refreshed this run');
    }
    return { name: site.name, file: site.file, ok: true, ...(site._fedwatch ? { fedwatch: site._fedwatch } : {}) };
  } catch (error) {
    console.error(`First try failed: ${site.name} -> ${error.message}`);

    try {
      await runCapture(page, site, targetFile);
      const stat = fs.existsSync(targetFile) ? fs.statSync(targetFile) : null;
      if (!stat || stat.size === 0 || stat.mtimeMs < startedAt - 1000) {
        throw new Error('Screenshot file was not refreshed this run');
      }
      return { name: site.name, file: site.file, ok: true, ...(site._fedwatch ? { fedwatch: site._fedwatch } : {}) };
    } catch (retryError) {
      // Loud failure: GitHub Actions annotation + status file consumed by
      // create_pdf.py, which marks the stale image in its caption.
      console.error(`::error title=Capture failed::${site.name} (${site.file}): ${retryError.message}`);
      const diag = await collectDiagnostics(page, site);
      return { name: site.name, file: site.file, ok: false, error: retryError.message, diag };
    }
  } finally {
    await page.close();
    await context.close();
  }
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    channel: 'chrome',
    args: ['--disable-http2']
  });

  try {
    const results = [];
    for (const site of sites) {
      results.push(await captureSite(browser, site));
    }

    const stamp = new Date().toISOString();
    fs.writeFileSync(path.join(screenshotDir, 'last-updated.txt'), stamp);
    fs.writeFileSync(
      path.join(screenshotDir, 'capture-status.json'),
      JSON.stringify({ finishedAt: stamp, results }, null, 2)
    );
    const failed = results.filter(r => !r.ok);
    if (failed.length) {
      console.error(`::error title=Capture incomplete::${failed.length}/${results.length} screenshots FAILED and are STALE: ${failed.map(r => r.file).join(', ')}`);
    }
    console.log(`Finished at ${stamp} (${results.length - failed.length}/${results.length} ok)`);
  } finally {
    await browser.close();
  }
})();
