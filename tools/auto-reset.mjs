// Badoc Hub — GitHub-only cloud refresh, Daily History capture, and guarded 12 AM reset.
// GitHub Actions has no authenticated SPX tab or local Chrome extension, so it cannot run SPX Sync All.
// It refreshes only parcel/linehaul files that have already been uploaded to the shared cloud.
import { chromium } from 'playwright';

const APP_URL = process.env.APP_URL;
const EVENT = process.env.GITHUB_EVENT_NAME || 'workflow_dispatch';
const IS_SCHEDULED = EVENT === 'schedule';
const POLL_MS = Number(process.env.POLL_MS || 5000);
const WAIT_TIMEOUT_MS = Number(process.env.WAIT_TIMEOUT_MS || 45 * 60 * 1000);

if (!APP_URL) throw new Error('APP_URL is missing. Set it under Settings → Secrets and variables → Actions → Variables.');

const dateFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit', day: '2-digit'
});
const timeFmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Manila', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
});
function manilaNow() {
  const now = new Date();
  const p = {};
  timeFmt.formatToParts(now).forEach(x => { if (x.type !== 'literal') p[x.type] = Number(x.value); });
  return { date: dateFmt.format(now), hour: p.hour, minute: p.minute, second: p.second };
}
function addDays(key, amount) {
  const a = key.split('-').map(Number);
  const d = new Date(Date.UTC(a[0], a[1] - 1, a[2] + amount));
  return [d.getUTCFullYear(), String(d.getUTCMonth() + 1).padStart(2, '0'), String(d.getUTCDate()).padStart(2, '0')].join('-');
}
function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

const startedAt = manilaNow();
// Manual preflight checks today's data; scheduled recovery after midnight captures yesterday's operations.
const operationalDate = (!IS_SCHEDULED || startedAt.hour === 23) ? startedAt.date : addDays(startedAt.date, -1);
const resetDate = addDays(operationalDate, 1);
function inResetWindow(t) {
  // One daily reset only. A scheduled job may start at 11 PM on the
  // operational date or recover after midnight, but the reset must finish
  // before 2:00 AM Manila. No later-morning catch-up is permitted.
  return (t.date === operationalDate && t.hour === 23) ||
    (t.date === resetDate && t.hour < 2);
}
console.log('Manila time: ' + startedAt.date + ' ' + startedAt.hour + ':' + startedAt.minute + ':' + startedAt.second);
if (IS_SCHEDULED && !inResetWindow(startedAt)) {
  throw new Error(
    'SAFE SKIP: scheduled run started outside the allowed recovery window. ' +
    'Allowed: 11:00 PM on the operational date through 1:59 AM on the reset date; reset must complete before 2:00 AM Manila. ' +
    'Nothing was changed; this run must be investigated rather than reported as success.'
  );
}

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ timezoneId: 'Asia/Manila', viewport: { width: 1440, height: 1000 } });
const page = await context.newPage();

// Use CSP-compatible polling instead of Playwright's page.waitForFunction.
async function waitForPageCondition(predicate, timeout, description, arg) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await page.evaluate(predicate, arg)) return true;
    await sleep(POLL_MS);
  }
  throw new Error('Timed out waiting for ' + description + '.');
}

page.on('console', msg => {
  if (msg.type() === 'warning' || msg.type() === 'error') console.log('[app]', msg.text().slice(0, 300));
});
page.on('pageerror', error => console.log('[pageerror]', error.message));

try {
  // Hold the dashboard's own reset timer until this job explicitly releases it.
  await page.addInitScript(() => { window.__BADOC_GITHUB_AUTOMATION_HOLD_RESET = true; });
  await page.goto(APP_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });

  await waitForPageCondition(() =>
    typeof window.__badocSharedPullNow === 'function' &&
    typeof window.__badocCaptureDailyHistory === 'function' &&
    typeof window.__badocPreviewDailyCapture === 'function' &&
    typeof window.__badocCaptureCfrSummary === 'function' &&
    typeof window.__badocRunDailyReset === 'function' &&
    !!window.BadocCloud,
    60000, 'Badoc Hub automation functions'
  );

  const markerDate = await page.evaluate(async () => {
    const cfg = window.BADOC_SHARED_CONFIG || {};
    if (!cfg.url || !cfg.key) throw new Error('Shared cloud configuration is incomplete.');
    const client = window.BadocCloud.createClient(cfg.url, cfg.key, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
    });
    const result = await client.storage.from('exported-files').download('current/.badoc-daily-reset.json');
    if (result.error) {
      if (/not found|404|object not found/i.test(result.error.message || '')) return null;
      throw new Error('Could not read shared reset marker: ' + (result.error.message || 'unknown cloud error'));
    }
    const saved = JSON.parse(await result.data.text());
    return String(saved && saved.date || '') || null;
  });

  if (IS_SCHEDULED && markerDate === resetDate) {
    console.log('Already reset for ' + resetDate + '; leaving data untouched.');
    process.exit(0);
  }

  // An empty but successfully loaded Parcel Count dataset is valid. Wait for
  // the import state itself, not for at least one parcel row; otherwise a
  // legitimate empty day prevents the guarded reset forever.
  const waitForParcelData = async timeout => waitForPageCondition(() => {
    try {
      return !!current && Array.isArray(current.valid) && Array.isArray(current.mis) &&
        Array.isArray(current.rows);
    } catch (_) { return false; }
  }, timeout, 'parcel count data to load');

  console.log('Refreshing data already saved in the shared cloud. This does not import fresh SPX data.');
  await page.evaluate(async () => { await window.__badocSharedPullNow(); });
  await waitForParcelData(90000);
  await waitForPageCondition(() => !!window.__badocCfr1Details, 60000, 'CFR1 details');

  // Current Badoc Hub EOD data is built from the Daily History preview/capture APIs.
  const firstPreview = await page.evaluate(async date => {
    const preview = await window.__badocPreviewDailyCapture(date);
    if (!preview || preview.date !== date) throw new Error('Daily History preview returned an invalid date.');
    return {
      date: preview.date,
      totalVolume: Number(preview.totalVolume) || 0,
      delivered: Number(preview.delivered) || 0,
      onHold: Number(preview.onHold) || 0,
      cfr1Total: Number(preview.cfr1Total) || 0,
      cfr1Scanned: Number(preview.cfr1Scanned) || 0,
      cfr1Unscanned: Number(preview.cfr1Unscanned) || 0
    };
  }, operationalDate);
  const firstStats = await page.evaluate(() => ({
    valid: Array.isArray(current && current.valid) ? current.valid.length : 0,
    misrouted: Array.isArray(current && current.mis) ? current.mis.length : 0,
    batches: Array.isArray(batches) ? batches.length : 0
  }));
  console.log('Initial shared-cloud preflight passed: ' + JSON.stringify(firstStats));
  console.log('Initial Daily History preview passed: ' + JSON.stringify(firstPreview));

  if (!IS_SCHEDULED) {
    console.log('MANUAL PREFLIGHT ONLY: shared-cloud data and Daily History preview are available. No snapshot, export, or reset was performed.');
    process.exit(0);
  }

  if (!inResetWindow(manilaNow())) throw new Error('SAFE STOP: cloud preflight finished outside the midnight reset window.');

  // Refresh and capture close to midnight. When a scheduled run starts before
  // midnight, wait until 11:58 PM; if GitHub starts it just after midnight,
  // recover the previous calendar day's still-uncleared data immediately.
  console.log('Holding reset until 11:58 PM Manila for final cloud and EOD refresh.');
  const waitStarted = Date.now();
  while (true) {
    const t = manilaNow();
    if (t.date !== operationalDate || (t.hour === 23 && t.minute >= 58)) break;
    if (!inResetWindow(t)) throw new Error('SAFE STOP: outside the midnight refresh window.');
    if (Date.now() - waitStarted > WAIT_TIMEOUT_MS) throw new Error('Timed out before final refresh. Reset was not released.');
    await sleep(POLL_MS);
  }
  if (!inResetWindow(manilaNow())) throw new Error('SAFE STOP: missed the midnight refresh window.');

  await page.evaluate(async () => { await window.__badocSharedPullNow(); });
  await waitForParcelData(60000);

  await waitForPageCondition(() => !!window.__badocCfr1Details, 30000, 'refreshed CFR1 details');

  // Rebuild the current EOD preview from live dashboard data before saving.
  const finalPreview = await page.evaluate(async date => {
    const preview = await window.__badocPreviewDailyCapture(date);
    if (!preview || preview.date !== date) throw new Error('Final Daily History preview returned an invalid date.');
    return {
      date: preview.date,
      totalVolume: Number(preview.totalVolume) || 0,
      delivered: Number(preview.delivered) || 0,
      onHold: Number(preview.onHold) || 0,
      cfr1Total: Number(preview.cfr1Total) || 0,
      cfr1Scanned: Number(preview.cfr1Scanned) || 0,
      cfr1Unscanned: Number(preview.cfr1Unscanned) || 0
    };
  }, operationalDate);
  const finalStats = await page.evaluate(() => ({
    valid: Array.isArray(current && current.valid) ? current.valid.length : 0,
    misrouted: Array.isArray(current && current.mis) ? current.mis.length : 0,
    cfr1: Number(window.__badocCfr1Details && window.__badocCfr1Details.totalCount || 0)
  }));
  console.log('Final pre-capture refresh passed: ' + JSON.stringify(finalStats));
  console.log('Final Daily History preview passed: ' + JSON.stringify(finalPreview));
  if (!inResetWindow(manilaNow())) throw new Error('SAFE STOP: final refresh completed outside the midnight reset window.');

  console.log('Saving Daily History for ' + operationalDate + '.');
  const snapshot = await page.evaluate(async date => {
    const saved = await window.__badocCaptureDailyHistory('github-cloud-automation', date);
    const verify = await window.__badocLoadDailyHistorySnapshot(date);
    if (!verify || verify.date !== date) throw new Error('Daily History verification failed.');
    return { date: saved.date, verified: true };
  }, operationalDate);
  console.log('Daily History verified: ' + JSON.stringify(snapshot));

  const cfr = await page.evaluate(async date => {
    if (typeof window.__badocCaptureCfrSummary !== 'function') throw new Error('CFR summary function is unavailable.');
    const saved = await window.__badocCaptureCfrSummary(date);
    if (!saved || saved.date !== date) throw new Error('CFR summary verification failed.');
    return { date: saved.date, saved: true };
  }, operationalDate);
  console.log('CFR summary saved: ' + JSON.stringify(cfr));

  // CFR1 is included in the verified cloud Daily History and CFR summary.
  // The current workflow does not require a separate Google Sheets export.

  console.log('Captures succeeded. Waiting until 12:00 AM Manila before releasing reset.');
  const captureWaitStarted = Date.now();
  while (manilaNow().date === operationalDate) {
    if (Date.now() - captureWaitStarted > 5 * 60 * 1000) throw new Error('Timed out at the midnight boundary. Reset was not released.');
    await sleep(POLL_MS);
  }
  if (manilaNow().date !== resetDate) throw new Error('SAFE STOP: current Manila date does not match the expected reset date ' + resetDate + '.');

  const beforeReset = manilaNow();
  if (beforeReset.date !== resetDate || beforeReset.hour >= 2) {
    throw new Error('SAFE STOP: reset cannot start because the 2:00 AM Manila completion deadline has passed.');
  }
  const secondsUntilTwoAM = (2 - beforeReset.hour) * 3600 - beforeReset.minute * 60 - beforeReset.second;
  const resetDeadlineMs = Math.max(1000, secondsUntilTwoAM * 1000);
  await page.evaluate(() => {
    window.__BADOC_GITHUB_AUTOMATION_HOLD_RESET = false;
    if (typeof window.__badocRunDailyReset !== 'function') throw new Error('Guarded reset entry point is unavailable.');
    window.__badocRunDailyReset();
  });

  await waitForPageCondition(date => {
    try {
      const status = JSON.parse(localStorage.getItem('badoc_reset_status') || 'null');
      return status && status.date === date && (status.state === 'done' || status.state === 'already-done');
    } catch (_) { return false; }
  }, resetDeadlineMs, 'daily reset completion before 2:00 AM Manila', resetDate);
  console.log('Daily History, CFR summary, and guarded 12:00 AM reset completed for ' + resetDate + '.');
} catch (error) {
  console.error('GitHub-only automation stopped safely: ' + (error && (error.stack || error)));
  process.exitCode = 1;
} finally {
  await browser.close().catch(() => {});
}
