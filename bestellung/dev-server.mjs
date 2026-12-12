// Lokaler Testserver: Website + Bestell-Datenbank auf dem eigenen Rechner, ohne Konto und ohne Internet.
// Er lädt dieselbe schema.sql wie später Supabase in eine eingebaute PostgreSQL (PGlite)
// und beantwortet /rest/v1/rpc/<funktion> genauso wie Supabase.
// Start: npm start   ->  http://localhost:8787
import { createServer } from 'node:http';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { karteSql } from './karte.mjs';
import { onRequestPost as passwortVergessen } from '../functions/api/passwort-vergessen.js';
import { onRequestPost as zahlungStart } from '../functions/api/zahlung/start.js';
import { onRequestPost as zahlungStand } from '../functions/api/zahlung/stand.js';
import { onRequestPost as zahlungMeldung } from '../functions/api/zahlung/meldung.js';
import { onRequestPost as zahlungErstatten } from '../functions/api/zahlung/erstatten.js';

const HIER = fileURLToPath(new URL('.', import.meta.url));
const ROOT = join(HIER, '..');
const TYPEN = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.png': 'image/png',
  '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.mp4': 'video/mp4', '.mp3': 'audio/mpeg' };
// Nur diese Funktionen sind von außen erreichbar (wie die "grant"-Liste am Ende von schema.sql)
const ERLAUBT = new Set(['tisch_info', 'bestellung_aufgeben', 'bestellung_status', 'zahlen_wuenschen', 'tisch_rechnung', 'theke_bezahlt', 'theke_tisch_frei', 'zahlung_stand', 'kellner_rufen', 'theke_ruf_erledigt', 'bestellung_zurueckziehen', 'theke_serviert', 'kueche_fertig', 'schluessel_neu', 'schluessel_setzen', 'karte_stand', 'chef_karte', 'chef_artikel_speichern',
  'chef_artikel_loeschen', 'chef_extra_speichern', 'chef_extra_loeschen', 'theke_artikel', 'theke_ausverkauft',
  'theke_einstellungen', 'theke_trinkgeld', 'theke_zahlungen', 'theke_zeiten_setzen', 'theke_ruhetag', 'theke_bewertung', 'theke_tag', 'theke_bestellungen', 'theke_status', 'theke_aktiv',
  'theke_tische', 'theke_tisch_anlegen', 'theke_tisch_loeschen', 'theke_tisch_neuer_code', 'theke_laden_code_neu',
  'chef_email_setzen', 'passwort_zuruecksetzen']);
// Nur mit dem geheimen Schlüssel erreichbar (wie die Rolle service_role bei Supabase)
const GEHEIM_ERLAUBT = new Set(['reset_anfordern', 'zahlung_start', 'zahlung_ansehen', 'zahlung_checkout', 'zahlung_erstatten_pruefen', 'zahlung_erstattet', 'zahlung_bestaetigt', 'zahlung_fehlgeschlagen']);

// memory: true = frische Datenbank nur im Arbeitsspeicher (für Tests)
export async function start({ port = 8787, memory = false } = {}) {
  const ordner = join(HIER, 'daten.local');
  if (!memory) await mkdir(ordner, { recursive: true });
  const db = new PGlite(memory ? undefined : join(ordner, 'db'));
  await db.exec(readFileSync(join(HIER, 'schema.sql'), 'utf8'));
  await db.exec(karteSql());
  // Auf dem eigenen Rechner soll man zu jeder Uhrzeit testen können
  if (!memory) await db.exec('update einstellungen set immer_offen = true');

  // Zum Ausprobieren ein paar Tische anlegen, solange es noch keine gibt
  if (!memory) await db.exec(`insert into tische (name, bereich, code)
    select n::text, b, _code(10) from (values ('Drinnen', 6), ('Draußen', 4)) v(b, anz), generate_series(1, anz) n
    where not exists (select 1 from tische)`);

  // Theken-Schlüssel: beim ersten Start erzeugen und lokal merken
  const keyDatei = join(ordner, 'theke-key.txt');
  let thekeKey = !memory && existsSync(keyDatei) ? readFileSync(keyDatei, 'utf8').trim() : null;
  if (!thekeKey) {
    thekeKey = (await db.query('select theke_schluessel_neu() as k')).rows[0].k;
    if (!memory) await writeFile(keyDatei, thekeKey);
  }

  // Namen und Typen der Parameter aus der Datenbank lesen, damit JSON sauber umgewandelt wird
  const sig = {};
  const procs = await db.query(`select p.proname, coalesce(p.proargnames, '{}') as namen,
      array(select format_type(t, null) from unnest(p.proargtypes) t) as typen
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public'`);
  for (const p of procs.rows) sig[p.proname] = p.namen.map((name, i) => ({ name, typ: p.typen[i] }));

  // Geheimer Schlüssel des Testservers (bei Supabase: der "sb_secret_…"-Schlüssel)
  const geheim = 'lokal-' + crypto.randomUUID();
  // Links aus "Passwort vergessen": statt einer E-Mail hier gesammelt und im Testserver angezeigt
  const mails = [];

  async function rpc(fn, args, mitGeheimnis = false) {
    if (!(ERLAUBT.has(fn) || (mitGeheimnis && GEHEIM_ERLAUBT.has(fn))) || !sig[fn]) return { status: 404, body: { message: 'Funktion nicht gefunden' } };
    const teile = [], werte = [];
    for (const [name, wert] of Object.entries(args)) {
      const p = sig[fn].find(x => x.name === name);
      if (!p) return { status: 404, body: { message: 'Unbekannter Parameter ' + name } };
      werte.push(JSON.stringify(wert ?? null));
      const n = '$' + werte.length + '::jsonb';
      teile.push(`${name} => ` + (p.typ === 'jsonb' ? n
        : p.typ.endsWith('[]') ? `array(select jsonb_array_elements_text(${n}))::${p.typ}`
        : `(${n} #>> '{}')::${p.typ}`));
    }
    try {
      const res = await db.query(`select ${fn}(${teile.join(', ')}) as r`, werte);
      return { status: 200, body: res.rows[0].r };
    } catch (err) {
      return { status: 400, body: { message: err.message } };
    }
  }

  let basis = '';
  // Einstellungen, die bei Cloudflare als Variablen und Secrets hinterlegt sind
  const zahlEnv = () => ({ SUPABASE_URL: basis, SUPABASE_SECRET_KEY: geheim,
    SUMUP_API_KEY: 'test-schluessel', SUMUP_MERCHANT_CODE: 'MTEST', SUMUP_URL: basis + '/test-sumup' });

  // Nachgestelltes SumUp: genug, um den ganzen Weg auf dem eigenen Rechner durchzuspielen.
  // Es kennt dieselben Adressen wie das echte und meldet sich auch wie das echte zurück.
  const checkouts = new Map();
  async function testSumUp(url, req) {
    const json = (daten, status = 200) => ({ status, kopf: { 'content-type': 'application/json' }, koerper: JSON.stringify(daten) });
    const lesen = async () => { let roh = ''; for await (const c of req) roh += c; try { return JSON.parse(roh || '{}'); } catch { return {}; } };
    const pfad = url.pathname.replace('/test-sumup', '');

    if (pfad === '/v0.1/checkouts' && req.method === 'POST') {
      const b = await lesen();
      const id = crypto.randomUUID();
      checkouts.set(id, { id, status: 'PENDING', transactions: [], checkout_reference: b.checkout_reference,
        amount: b.amount, currency: b.currency, redirect_url: b.redirect_url, return_url: b.return_url,
        hosted_checkout_url: basis + '/test-sumup/bezahlen?id=' + id });
      return json(checkouts.get(id), 201);
    }
    const einzeln = pfad.match(/^\/v0\.1\/checkouts\/([0-9a-f-]+)$/i);
    if (einzeln && req.method === 'GET') {
      const c = checkouts.get(einzeln[1]);
      return c ? json(c) : json({ message: 'not found' }, 404);
    }
    // Die Bezahlseite: im echten Leben Apple Pay, Google Pay, Karte oder PayPal
    if (pfad === '/bezahlen' && req.method === 'GET') {
      const c = checkouts.get(url.searchParams.get('id'));
      if (!c) return { status: 404, kopf: { 'content-type': 'text/plain; charset=utf-8' }, koerper: 'Kein Checkout' };
      return { status: 200, kopf: { 'content-type': 'text/html; charset=utf-8' }, koerper: `<!doctype html><meta charset="utf-8">
<title>Nachgestelltes SumUp</title><meta name="viewport" content="width=device-width, initial-scale=1">
<body style="font:17px/1.5 system-ui;margin:0;display:grid;place-items:center;min-height:100vh;background:#1b1b1f;color:#fff">
<div style="width:min(22em,90vw);text-align:center">
<p style="opacity:.6;font-size:.85rem">Nachgestellte Bezahlseite (nur auf dem eigenen Rechner)</p>
<p style="font-size:2.4rem;margin:.2em 0">${(c.amount).toFixed(2).replace('.', ',')} &euro;</p>
<p style="opacity:.7">Hier stünden Apple&nbsp;Pay, Google&nbsp;Pay, Karte und PayPal.</p>
<button onclick="entscheiden('bezahlt')" style="width:100%;min-height:54px;margin:8px 0;border:0;border-radius:999px;background:#4f6249;color:#fff;font:inherit">Bezahlen</button>
<button onclick="entscheiden('abbruch')" style="width:100%;min-height:54px;border:1px solid #666;border-radius:999px;background:none;color:#fff;font:inherit">Abbrechen</button>
</div>
<script>
async function entscheiden(wie) {
  const r = await fetch('/test-sumup/entscheiden', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: ${JSON.stringify(c.id)}, wie }) });
  const d = await r.json();
  location.href = d.weiter;
}
</script>` };
    }
    const zurueck = pfad.match(/^\/v0\.1\/me\/refund\/(.+)$/);
    if (zurueck && req.method === 'POST') {
      const b = await lesen();
      const c = [...checkouts.values()].find(x => (x.transactions[0] || {}).id === decodeURIComponent(zurueck[1]));
      if (!c) return json({ message: 'not found' }, 404);
      c.erstattet = (c.erstattet || 0) + (b.amount ?? c.amount);
      return { status: 204, kopf: {}, koerper: '' };
    }
    if (pfad === '/entscheiden' && req.method === 'POST') {
      const b = await lesen();
      const c = checkouts.get(b.id);
      if (!c) return json({ message: 'not found' }, 404);
      c.status = b.wie === 'bezahlt' ? 'PAID' : 'FAILED';
      if (c.status === 'PAID') c.transactions = [{ id: 'TX-' + c.id.slice(0, 8), status: 'SUCCESSFUL' }];
      // So wie SumUp: eine Meldung an die hinterlegte Adresse, ohne Unterschrift, nur mit der Kennung
      if (c.return_url) {
        try {
          await fetch(c.return_url, { method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ event_type: 'CHECKOUT_STATUS_CHANGED', id: c.id }) });
        } catch { /* im Test egal */ }
      }
      return json({ weiter: c.redirect_url || basis });
    }
    return null;
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const m = url.pathname.match(/^\/rest\/v1\/rpc\/([a-z_]+)$/);
    if (m && req.method === 'POST') {
      let roh = '';
      for await (const chunk of req) roh += chunk;
      let args = {};
      try { args = roh ? JSON.parse(roh) : {}; } catch { /* leeres Objekt */ }
      const out = await rpc(m[1], args, req.headers.apikey === geheim);
      res.writeHead(out.status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      return res.end(JSON.stringify(out.body));
    }
    // Bezahlen am Tisch: dieselben Funktionen wie bei Cloudflare, nur gegen das nachgestellte SumUp
    if (url.pathname.startsWith('/api/zahlung/') && req.method === 'POST') {
      const fn = { '/api/zahlung/start': zahlungStart, '/api/zahlung/stand': zahlungStand, '/api/zahlung/meldung': zahlungMeldung, '/api/zahlung/erstatten': zahlungErstatten }[url.pathname];
      if (!fn) { res.writeHead(404); return res.end(); }
      let roh = '';
      for await (const chunk of req) roh += chunk;
      const antwort = await fn({ request: new Request(basis + url.pathname, { method: 'POST', body: roh || '{}' }), env: zahlEnv() });
      res.writeHead(antwort.status, Object.fromEntries(antwort.headers));
      return res.end(await antwort.text());
    }
    // Nachgestelltes SumUp (nur auf dem eigenen Rechner): legt Checkouts an und zeigt eine einfache Bezahlseite
    if (url.pathname.startsWith('/test-sumup/')) {
      const out = await testSumUp(url, req);
      if (out) { res.writeHead(out.status, out.kopf); return res.end(out.koerper); }
    }
    // Passwort vergessen: dieselbe Funktion wie bei Cloudflare, nur ohne E-Mail-Versand
    if (url.pathname === '/api/passwort-vergessen' && req.method === 'POST') {
      const antwort = await passwortVergessen({
        request: new Request(basis + url.pathname, { method: 'POST' }),
        env: { SUPABASE_URL: basis, SUPABASE_SECRET_KEY: geheim, PROTOKOLL: (link, an) => {
          mails.push({ link, an });
          console.log(`
[Passwort vergessen] E-Mail an ${an} würde diesen Link enthalten:
  ${link}
`);
        } }
      });
      res.writeHead(antwort.status, Object.fromEntries(antwort.headers));
      return res.end(await antwort.text());
    }
    // Statische Dateien der Website; lokale Daten und node_modules bleiben gesperrt
    let pfad = normalize(decodeURIComponent(url.pathname)).replace(/^[\\/]+/, '');
    if (pfad === '' || pfad.endsWith('/') || pfad.endsWith('\\')) pfad += 'index.html';
    const datei = join(ROOT, pfad);
    if (!datei.startsWith(ROOT) || /node_modules|\.local|^\.git/.test(pfad)) { res.writeHead(403); return res.end(); }
    try {
      const inhalt = await readFile(datei);
      res.writeHead(200, { 'content-type': TYPEN[extname(datei)] || 'application/octet-stream', 'cache-control': 'no-store' });
      res.end(inhalt);
    } catch { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); res.end('Nicht gefunden'); }
  });
  await new Promise(ok => server.listen(port, ok));
  basis = 'http://localhost:' + server.address().port;
  return { basis, thekeKey, geheim, db, mails, checkouts, rpc: async (fn, args = {}) => (await rpc(fn, args)).body,
    stop: async () => { await new Promise(ok => server.close(ok)); await db.close(); } };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const s = await start({ port: +process.env.PORT || 8787 });
  const laden = (await s.db.query('select laden_code from einstellungen')).rows[0].laden_code;
  const t1 = (await s.db.query('select name, bereich, code from tische order by id limit 1')).rows[0];
  console.log(`
NANNI Testserver läuft.

  Website:        ${s.basis}/
  Karte (lesen):  ${s.basis}/karte.html
  Bestellen, Gast wählt den Tisch (gemeinsamer QR-Link):
                  ${s.basis}/karte.html?t=${laden}
  Bestellen an Tisch ${t1.name} ${t1.bereich} (eigener Link des Tisches):
                  ${s.basis}/karte.html?t=${t1.code}
  Theke:
                  ${s.basis}/theke.html#k=${s.thekeKey}

Beenden mit Strg+C. Die Testdaten liegen in bestellung/daten.local/.
`);
}
