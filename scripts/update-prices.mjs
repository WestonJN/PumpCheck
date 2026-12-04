// Adds a new month to data/prices.json.
// Automatic mode reads the monthly price article; manual mode reads MANUAL_* environment variables.
import { readFile, writeFile, appendFile } from 'node:fs/promises';
import { MONTH_NAMES, firstWednesday, isoDate, parsePrices, stripHtml, validateEntry } from './lib.mjs';

const FILE = 'data/prices.json';
const UA = 'PumpCheckBot/1.0 (static GitHub Pages fuel price calculator)';

class NetworkError extends Error {}

// Getaway is occasionally slow, so retry a few times before giving up.
async function fetchPage(url) {
  let last;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try { return await fetchOnce(url); }
    catch (err) {
      if (!(err instanceof NetworkError)) throw err;
      last = err;
      console.log(`Attempt ${attempt} failed (${err.message})`);
      if (attempt < 4) await new Promise((r) => setTimeout(r, attempt * 5000));
    }
  }
  throw last;
}

async function fetchOnce(url) {
  let res;
  try {
    res = await fetch(url, { headers: { 'user-agent': UA, accept: 'text/html' }, signal: AbortSignal.timeout(30000), redirect: 'follow' });
  } catch (err) { throw new NetworkError(err.message); }
  if (res.status === 404) return null;
  if (res.status >= 500 || res.status === 429) throw new NetworkError(`${url} returned ${res.status}`);
  if (!res.ok) throw new Error(`${url} returned ${res.status}`);
  if (!new URL(res.url).hostname.endsWith('getaway.co.za')) throw new Error('Redirected to an unexpected host');
  let html;
  try { html = await res.text(); } catch (err) { throw new NetworkError(err.message); }
  if (html.length > 3_000_000) throw new Error('Page is unexpectedly large');
  return html;
}

function manualEntry() {
  const e = process.env;
  const n = (k) => (e[k] === undefined || e[k] === '' ? null : Number(e[k]));
  return {
    effective: e.MANUAL_EFFECTIVE,
    prices: {
      p93: { inland: n('P93_IN'), coast: null },
      p95: { inland: n('P95_IN'), coast: n('P95_CO') },
      d500: { inland: n('D500_IN'), coast: n('D500_CO') },
      d50: { inland: n('D50_IN'), coast: n('D50_CO') }
    }
  };
}

async function automaticEntries(history) {
  const now = new Date();
  const found = [];
  for (const offset of [0, 1]) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1));
    const effective = firstWednesday(d.getUTCFullYear(), d.getUTCMonth());
    if (history.some((h) => h.effective === effective)) continue;
    const month = MONTH_NAMES[d.getUTCMonth()];
    const url = `https://www.getaway.co.za/news/south-africa-fuel-prices-${month.toLowerCase()}-${d.getUTCFullYear()}/`;
    const html = await fetchPage(url);
    if (!html) { console.log(`Not published yet: ${url}`); continue; }
    const text = stripHtml(html);
    if (!text.includes(`${month} ${d.getUTCFullYear()}`)) throw new Error(`Page does not mention ${month} ${d.getUTCFullYear()}`);
    found.push({ effective, prices: parsePrices(text) });
  }
  return found;
}

async function main() {
  const data = JSON.parse(await readFile(FILE, 'utf8'));
  let entries;
  if (process.env.MANUAL_EFFECTIVE) entries = [manualEntry()];
  else {
    try { entries = await automaticEntries(data.history); }
    catch (err) {
      // A source outage should not stop the site deploying with the prices it already has.
      if (!(err instanceof NetworkError)) throw err;
      console.log(`::warning::Could not reach the price source, keeping existing prices: ${err.message}`);
      entries = [];
    }
  }
  let changed = false;
  for (const entry of entries) {
    const older = data.history.filter((h) => h.effective < entry.effective).sort((a, b) => b.effective.localeCompare(a.effective))[0];
    validateEntry(entry, older);
    const i = data.history.findIndex((h) => h.effective === entry.effective);
    if (i >= 0) data.history[i] = entry; else data.history.push(entry);
    changed = true;
    console.log(`Recorded prices effective ${entry.effective}`);
  }
  if (changed) {
    data.history.sort((a, b) => b.effective.localeCompare(a.effective));
    data.history = data.history.slice(0, 36);
    data.updated = isoDate(new Date());
    await writeFile(FILE, JSON.stringify(data, null, 2) + '\n');
  } else {
    console.log('No new prices.');
  }
  // Raise the alarm if the newest prices are older than the last monthly adjustment.
  const today = isoDate(new Date());
  const t = new Date();
  const dues = [firstWednesday(t.getUTCFullYear(), t.getUTCMonth()), firstWednesday(t.getUTCFullYear(), t.getUTCMonth() - 1)].filter((d) => d <= today);
  const due = dues.sort().pop();
  const latest = data.history.map((h) => h.effective).sort().pop();
  const stale = !!due && latest < due && (Date.parse(today) - Date.parse(due)) / 86400000 >= 2;
  if (stale) console.log(`::error::Fuel prices are out of date. The adjustment of ${due} has not been recorded. Run this workflow manually and type the new prices in.`);
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `changed=${changed}\nstale=${stale}\n`);
}

main().catch((err) => { console.error('Update failed:', err.message); process.exitCode = 1; });
