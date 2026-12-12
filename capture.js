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

async function handleAAII(page, site, targetFile) {
  // Official AAII is behind Imperva/Incapsula: datacenter IPs intermittently
  // get a JS challenge page with no survey markup (run #167 timeout).
  // Try official first (broad selectors + text validation), then fall back
  // to IdleChats' AAII chart, which renders headless (canvas#sentimentChart).
  const attempts = [
    {
      url: site.url,
      selectors: ['section#historical .ssv2-card', '.ssv2-card', 'section#historical'],
      expect: 'Recent weekly results'
    },
    {
      url: 'https://idlechats.com/en/aaii-sentiment',
      selectors: ['.chart-container:has(canvas#sentimentChart)', '.chart-container'],
      expect: null
    }
  ];
  let lastError = null;
  for (const attempt of attempts) {
    try {
      if (page.url() !== attempt.url) {
        await page.goto(attempt.url, { waitUntil: 'domcontentloaded', timeout: 90000 });
      }
      await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
      await dismissCommonPopups(page);
      await page.evaluate(() => window.scrollBy(0, 600)).catch(() => {});
      await sleep(2000);
      for (const selector of attempt.selectors) {
        const el = page.locator(selector).first();
        try {
          await el.waitFor({ state: 'visible', timeout: 12000 });
        } catch (e) { lastError = e; continue; }
        if (attempt.expect) {
          const text = await el.innerText().catch(() => '');
          if (!text.includes(attempt.expect)) {
            lastError = new Error(`AAII card missing "${attempt.expect}" (bot wall?): ${text.slice(0, 120)}`);
            continue;
          }
        }
        await el.scrollIntoViewIfNeeded().catch(() => {});
        await sleep(1000);
        await el.screenshot({ path: targetFile });
        console.log(`Saved AAII screenshot from ${attempt.url} via ${selector}`);
        return;
      }
    } catch (e) { lastError = e; }
    const diag = await collectDiagnostics(page, site);
    console.error(`AAII attempt failed for ${attempt.url}: title="${diag.title}" body="${(diag.bodyStart || '').slice(0, 200)}"`);
  }
  throw new Error(`AAII capture failed on official + fallback: ${lastError && lastError.message}`);
}

async function handleCMEOfficial(page, site, targetFile) {
  await page.evaluate((y) => window.scrollBy(0, y), site.preClickScrollY || 400);
  await sleep(1500);

  // CME sometimes serves a consent/bot interstitial to datacenter IPs.
  // Wait for the FedWatch iframe to actually attach instead of assuming it.
  const iframe = page.locator('iframe[src*="IntegratedFedWatchTool"], iframe[src*="fedwatch" i]').first();
  try {
    await iframe.waitFor({ state: 'attached', timeout: 12000 });
    await iframe.scrollIntoViewIfNeeded().catch(() => {});
  } catch (e) {
    const diag = await page.evaluate(() => ({
      title: document.title,
      iframes: Array.from(document.querySelectorAll('iframe')).map(f => f.src).slice(0, 10),
      bodyStart: (document.body.innerText || '').slice(0, 300)
    })).catch(() => ({}));
    throw new Error(`FedWatch iframe not found. title="${diag.title}" iframes=${JSON.stringify(diag.iframes)} body="${(diag.bodyStart || '').replace(/\s+/g, ' ')}"`);
  }
  await sleep(5000);

  const fedwatchFrame = page.frameLocator('iframe[src*="IntegratedFedWatchTool"], iframe[src*="fedwatch" i]').first();

  // Probabilities tab: try the legacy ASP.NET id first, then visible text.
  const tabCandidates = [
    fedwatchFrame.locator('#ctl00_MainContent_ucViewControl_IntegratedFedWatchTool_lbPTree'),
    fedwatchFrame.getByText('Probabilities', { exact: true }),
    fedwatchFrame.locator('a:has-text("Probabilities")')
  ];
  let clicked = false;
  for (const tab of tabCandidates) {
    try {
      await tab.first().waitFor({ state: 'visible', timeout: 10000 });
      await tab.first().click();
      console.log('Clicked Probabilities inside FedWatch frame');
      clicked = true;
      break;
    } catch (_) {}
  }
  if (!clicked) console.log('Probabilities tab not clicked (may already be active)');
  await sleep(4000);

  const tableCandidates = [
    fedwatchFrame.locator('table.grid-thm.grid-thm-v2').filter({
      has: fedwatchFrame.locator('text=CME FedWatch Tool - Conditional Meeting Probabilities')
    }),
    fedwatchFrame.locator('table').filter({
      has: fedwatchFrame.locator('text=Conditional Meeting Probabilities')
    }),
    fedwatchFrame.locator('table.grid-thm')
  ];
  let lastError = null;
  for (const table of tableCandidates) {
    try {
      const el = table.first();
      await el.waitFor({ state: 'visible', timeout: 15000 });
      await el.screenshot({ path: targetFile });
      console.log(`Saved probabilities table-only screenshot: ${site.file}`);
      return;
    } catch (e) { lastError = e; }
  }
  throw new Error(`FedWatch probabilities table not found: ${lastError && lastError.message}`);
}

async function handleCME(page, site, targetFile) {
  // CME serves datacenter IPs an explicit IP-block message (verified
  // 2026-12-12: HTTP 403 "This IP address is blocked due to suspected web
  // scraping"), so the FedWatch iframe never loads on GitHub runners.
  // Try official briefly, then capture MacroFinance's FOMC probability
  // matrix (same futures-implied conditional probabilities, table.mx).
  try {
    await handleCMEOfficial(page, site, targetFile);
    return;
  } catch (e) {
    const diag = await collectDiagnostics(page, site);
    console.error(`CME official failed (${e.message.slice(0, 160)}); title="${diag.title}" body="${(diag.bodyStart || '').slice(0, 200)}". Falling back to MacroFinance.`);
  }
  await page.goto('https://macrofinance.ai/fed-watch/', { waitUntil: 'domcontentloaded', timeout: 90000 });
  await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
  await dismissCommonPopups(page);
  const table = page.locator('table.mx').first();
  await table.waitFor({ state: 'visible', timeout: 20000 });
  const text = await table.innerText().catch(() => '');
  if (!/Target range/i.test(text)) {
    throw new Error(`MacroFinance matrix missing Target range header: ${text.slice(0, 120)}`);
  }
  await table.scrollIntoViewIfNeeded().catch(() => {});
  await sleep(1000);
  await table.screenshot({ path: targetFile });
  console.log('Saved FedWatch probabilities matrix from MacroFinance fallback');
}

async function handleYahooEarnings(page, site, targetFile) {
  await page.setViewportSize({ width: 2000, height: 1600 });
  await sleep(1000);

  await page.evaluate(() => window.scrollTo(0, 0));
  await sleep(1000);

  // Yahoo renamed the container: calendar-event-table is gone from the
  // served HTML (2026-12-12); event-calendar-container is the new testid.
  let section = null;
  for (const selector of [
    '[data-testid="event-calendar-container"]',
    'section[data-testid="calendar-event-table"]',
    '[data-testid="calendar-event-pill"]'
  ]) {
    const candidate = page.locator(selector).first();
    try {
      await candidate.waitFor({ state: 'visible', timeout: 12000 });
      section = candidate;
      console.log(`Yahoo earnings container: ${selector}`);
      break;
    } catch (_) {}
  }
  if (!section) throw new Error('Yahoo earnings calendar container not found (all selectors timed out)');

  await section.evaluate(el => {
    el.scrollTop = 0;
    el.scrollLeft = 0;
    el.querySelectorAll('*').forEach(node => {
      try {
        node.scrollTop = 0;
        node.scrollLeft = 0;
      } catch (_) {}
    });
  });

  await sleep(1000);

  await section.screenshot({ path: targetFile });
  console.log(`Saved Yahoo earnings section screenshot: ${site.file}`);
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
  await page.goto(site.url, {
    waitUntil: 'domcontentloaded',
    timeout: 90000
  });

  await sleep(site.waitAfterLoadMs || 5000);
  await dismissCommonPopups(page);

  if (site.name === 'AAII Sentiment Survey') {
    await handleAAII(page, site, targetFile);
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
    return { name: site.name, file: site.file, ok: true };
  } catch (error) {
    console.error(`First try failed: ${site.name} -> ${error.message}`);

    try {
      await runCapture(page, site, targetFile);
      const stat = fs.existsSync(targetFile) ? fs.statSync(targetFile) : null;
      if (!stat || stat.size === 0 || stat.mtimeMs < startedAt - 1000) {
        throw new Error('Screenshot file was not refreshed this run');
      }
      return { name: site.name, file: site.file, ok: true };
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
