// Every 30 minutes: work out the published Online Ladder builds on the live site, and store the numbers (POST /api/ladcalc),
// so visitors get them in one request instead of working out up to 2000 builds each in their browser.
// Needs ADMIN_KEY (GitHub secret). SITE defaults to the live address.
// Cloudflare's free plan allows 100,000 function calls a day, so this job keeps its own calls to the site to a handful per pass:
//  - the game's API files are read straight from the API (this job is the server-side cache the API asks for), not through /api/bo
//  - a hero whose build has not changed since the last pass keeps the numbers already stored, so only changed builds are downloaded
import { chromium } from 'playwright-core';
const SITE = process.env.SITE || 'https://broked-db.pages.dev', KEY = process.env.ADMIN_KEY;
const BASE = 'https://api.playbrokenoath.com/v1/', UA = { accept: 'application/json', 'user-agent': 'broked-db (fan tools site)' };
const FILE = /^(version|leagues|ladder\/[a-z0-9-]{2,40}|meta\/[a-z0-9-]{2,40}|builds\/[a-z0-9-]{2,40}\/[A-Za-z]{3,20}(\/[a-f0-9]{16})?)\.json$/;
const DRY = !!process.env.DRY; // DRY=1: work everything out, store nothing
if (!KEY && !DRY) { console.error('ADMIN_KEY is not set'); process.exit(1); }
const up = async p => { const r = await fetch(BASE + p, { headers: UA }); if (!r.ok) throw new Error(p + ' ' + r.status); return r.json(); };
const ch = process.env.PW_CHANNEL ?? 'chrome', browser = await chromium.launch(ch ? { channel: ch } : {});
const page = await browser.newPage();
page.on('pageerror', e => console.log('page error:', e.message));
// the page's own /api/bo calls are answered from the game's API directly, so they cost no function calls on the site
await page.route(u => u.pathname === '/api/bo', async route => {
  const p = new URL(route.request().url()).searchParams.get('p') || '';
  if (!FILE.test(p)) return route.fulfill({ status: 400, contentType: 'application/json', body: '{"error":"Unknown file."}' });
  try { const r = await fetch(BASE + p, { headers: UA }); route.fulfill({ status: r.status, contentType: 'application/json', body: await r.text() }); }
  catch (e) { route.fulfill({ status: 502, contentType: 'application/json', body: '{"error":"upstream"}' }); }
});
// nothing on the page needs working out by the page itself while this job runs
await page.route(u => u.pathname === '/api/ladcalc', route => route.fulfill({ status: 200, contentType: 'application/json', body: '{"heroes":{}}' }));
await page.goto(SITE + '/live', { waitUntil: 'load' });
await page.waitForFunction(() => typeof api === 'function' && typeof planner === 'function', null, { timeout: 60000 });
const CV = await page.evaluate(() => CV);
const leagues = (await up('leagues.json')).leagues.map(l => l.id);
let total = 0, calls = 0;
for (const l of leagues) {
  const t0 = Date.now();
  let lad; try { lad = await up(`ladder/${l}.json`); } catch (e) { continue; }
  const hs = (lad.heroes || []).filter(h => h.has_build && h.build); if (!hs.length) continue;
  // what was stored last pass (a site call); anything that is not JSON counts as nothing stored
  let prev = {}; calls++;
  try { const r = await fetch(SITE + '/api/ladcalc?l=' + encodeURIComponent(l)); const j = await r.json(); if (j && j.cv === CV && j.heroes) prev = j.heroes; } catch (e) {}
  const keep = {}, todo = [];
  for (const h of hs) { const p = prev[h.hero]; if (p && p.u === h.updated_at) keep[h.hero] = p; else todo.push(h); }
  if (!todo.length) { console.log(`${l}: all ${hs.length} builds unchanged`); total++; continue; }
  const out = await page.evaluate(async (todo) => {
    const L = await planner(), heroes = {};
    // download a few build files ahead while the planner works
    const files = new Map(); let next = 0; const pull = async () => { while (next < todo.length) { const h = todo[next++]; const p = api(h.build).catch(() => null); files.set(h.hero, p); await p; } };
    for (let i = 0; i < 6; i++) pull();
    for (const h of todo) {
      while (!files.has(h.hero)) await new Promise(r => setTimeout(r, 20));
      const o = await files.get(h.hero); if (!o || !o.build) continue;
      // an empty build file (no items, skills or passives) is stored as such, so the page shows that hero without a build
      if (!(o.build.items || []).length && !(o.build.skills || []).length && !(o.build.passive_nodes || []).length) { heroes[h.hero] = { u: h.updated_at, e: 1, dps: 0, life: 0, es: 0, ehp: 0, ks: [], uq: [], m: '', s: [] }; continue; }
      try {
        const r = await L.fromApi(o, h.main_skill), uq = [...new Set((o.build.items || []).map(x => x.unique).filter(Boolean))];
        heroes[h.hero] = { u: h.updated_at, dps: r.dps || 0, life: r.life || 0, es: r.es || 0, ehp: r.ehp || 0, ks: r.ks || [], uq, m: r.dps > 0 ? r.main : '', s: r.dps > 0 ? (r.sup || []) : [] };
      } catch (e) {}
    }
    return heroes;
  }, todo.map(h => ({ hero: h.hero, build: h.build, main_skill: h.main_skill, updated_at: h.updated_at })));
  const heroes = { ...keep, ...out }, msg = `${l}: ${Object.keys(out).length} of ${todo.length} changed builds worked out, ${Object.keys(keep).length} kept, in ${((Date.now() - t0) / 1000).toFixed(1)} s`;
  if (DRY) { console.log(msg + ' (dry run)'); total++; continue; }
  calls++;
  const res = await fetch(SITE + '/api/ladcalc', { method: 'POST', headers: { 'content-type': 'application/json', 'x-admin-key': KEY }, body: JSON.stringify({ l, cv: CV, heroes }) });
  const j = await res.json().catch(() => ({}));
  console.log(`${msg} -> ${res.status} ${JSON.stringify(j)}`);
  if (res.ok) total++;
}
await browser.close();
console.log(`site function calls this pass: about ${calls + 1}`);
if (!total) { console.error('nothing stored'); process.exit(1); }
