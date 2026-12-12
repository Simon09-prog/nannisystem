// Spielt den ganzen Ablauf einmal durch: Tisch anlegen, bestellen, annehmen, servieren.
// Aufruf: npm test
import test from 'node:test';
import assert from 'node:assert/strict';
import { start } from './dev-server.mjs';

const s = await start({ port: 0, memory: true });
const K = s.thekeKey;
// wie der Browser: echter HTTP-Aufruf an /rest/v1/rpc/...
const roh = async (fn, args = {}) => (await fetch(`${s.basis}/rest/v1/rpc/${fn}`, { method: 'POST', body: JSON.stringify(args) })).json();
// Die Tests schicken absichtlich viele falsche Schlüssel. Damit dabei nicht die Sperre nach Fehlversuchen zuschlägt,
// werden die gezählten Fehlversuche vor jedem Aufruf gelöscht. Die Sperre selbst prüft ein eigener Test mit "roh".
const rpc = async (fn, args = {}) => { await s.db.exec("delete from zugriffe where was like 'login%'"); return roh(fn, args); };
test.after(() => s.stop());
// Die Tests laufen zu jeder Uhrzeit; die Öffnungszeiten prüft ein eigener Test weiter unten
await s.db.exec('update einstellungen set immer_offen = true');

let tischCode, tischId, ladenCode, bestellId;

test('Theke: ohne gültigen Schlüssel geht nichts', async () => {
  for (const fn of ['theke_bestellungen', 'theke_tische', 'theke_laden_code_neu'])
    assert.deepEqual(await rpc(fn, { p_key: 'falsch' }), { ok: false, fehler: 'key' });
  assert.equal((await rpc('theke_tisch_anlegen', { p_key: 'falsch', p_name: '1' })).fehler, 'key');
});

test('Interne Funktionen sind von außen nicht erreichbar', async () => {
  const res = await fetch(`${s.basis}/rest/v1/rpc/theke_schluessel_neu`, { method: 'POST', body: '{}' });
  assert.equal(res.status, 404);
});

test('Theke: Tische anlegen, doppelte werden abgelehnt', async () => {
  assert.equal((await rpc('theke_tisch_anlegen', { p_key: K, p_name: '1', p_bereich: 'Drinnen' })).ok, true);
  assert.equal((await rpc('theke_tisch_anlegen', { p_key: K, p_name: '2', p_bereich: 'Drinnen' })).ok, true);
  assert.equal((await rpc('theke_tisch_anlegen', { p_key: K, p_name: '1', p_bereich: 'Drinnen' })).fehler, 'doppelt');
  const t = await rpc('theke_tische', { p_key: K });
  assert.equal(t.tische.length, 2);
  ({ code: tischCode, id: tischId } = t.tische[0]);
  ladenCode = t.laden_code;
});

test('Gast: Link-Arten', async () => {
  assert.deepEqual(await rpc('tisch_info', { p_code: 'gibtsnicht' }), { ok: false });
  const fest = await rpc('tisch_info', { p_code: tischCode });
  assert.deepEqual(fest, { ok: true, wahl: false, aktiv: true, offen: true, lunch: true, kuchen: true, ausverkauft: [], bewertung_url: '',
    trinkgeld: { an: true, saetze: [5, 10, 15] }, tisch: '1', bereich: 'Drinnen' });
  const laden = await rpc('tisch_info', { p_code: ladenCode });
  assert.equal(laden.wahl, true);
  assert.equal(laden.tische.length, 2);
  assert.equal(laden.tische[0].code, undefined, 'Tisch-Codes dürfen beim Gast nicht ankommen');
  assert.deepEqual(laden.ausverkauft, []);
});

test('Gast: bestellen, der Server rechnet mit seinen eigenen Preisen', async () => {
  const res = await rpc('bestellung_aufgeben', { p_code: tischCode, p_positionen: [
    { name: 'Cappuccino', menge: 2, preis_cent: 1, notiz: ' Hafermilch ', extras: [{ name: 'Extra Espresso Shot', preis_cent: 0 }] },
    { name: 'Espresso', menge: 1, extras: [] }] });
  assert.equal(res.ok, true);
  assert.equal(res.nr, 1);
  assert.equal(res.summe_cent, (390 + 150) * 2 + 290);
  bestellId = res.id;
});

test('Gast: Unsinn wird abgelehnt', async () => {
  const b = pos => rpc('bestellung_aufgeben', { p_code: tischCode, p_positionen: pos });
  assert.equal((await b([{ name: 'Gratis-Champagner', menge: 1 }])).fehler, 'artikel');
  assert.equal((await b([{ name: 'Espresso', menge: 1, extras: [{ name: 'Burrata' }] }])).fehler, 'artikel', 'Extra passt nicht zur Kategorie');
  assert.equal((await b([{ name: 'Espresso', menge: 0 }])).fehler, 'ungueltig');
  assert.equal((await b([{ name: 'Espresso', menge: -5 }])).fehler, 'ungueltig');
  assert.equal((await b([{ name: 'Espresso', menge: 'viele' }])).fehler, 'ungueltig');
  assert.equal((await b([])).fehler, 'ungueltig');
  assert.equal((await b('x')).fehler, 'ungueltig');
  assert.equal((await rpc('bestellung_aufgeben', { p_code: 'falsch', p_positionen: [{ name: 'Espresso', menge: 1 }] })).fehler, 'tisch');
  assert.equal((await rpc('bestellung_aufgeben', { p_code: ladenCode, p_positionen: [{ name: 'Espresso', menge: 1 }] })).fehler, 'tisch', 'Laden-Code ohne Tischwahl');
});

test('Theke: sieht die Bestellung, nimmt an, serviert; der Gast sieht den Stand', async () => {
  let t = await rpc('theke_bestellungen', { p_key: K });
  assert.equal(t.bestellungen.length, 1);
  const o = t.bestellungen[0];
  assert.equal(o.tisch, '1'); assert.equal(o.status, 'neu');
  assert.equal(o.positionen[0].notiz, 'Hafermilch');
  assert.deepEqual(o.positionen[0].extras, [{ name: 'Extra Espresso Shot', preis_cent: 150 }]);
  assert.equal(o.positionen[0].getraenk, true);
  assert.deepEqual(await rpc('bestellung_status', { p_ids: [bestellId] }), [{ id: bestellId, status: 'neu', bezahlt: false }]);
  assert.equal((await rpc('theke_status', { p_key: K, p_id: bestellId, p_status: 'angenommen' })).ok, true);
  assert.deepEqual(await rpc('bestellung_status', { p_ids: [bestellId] }), [{ id: bestellId, status: 'angenommen', bezahlt: false }]);
  assert.equal((await rpc('theke_status', { p_key: K, p_id: bestellId, p_status: 'kaputt' })).fehler, 'status');
  assert.equal((await rpc('theke_status', { p_key: 'falsch', p_id: bestellId, p_status: 'serviert' })).fehler, 'key');
  assert.equal((await rpc('theke_status', { p_key: K, p_id: bestellId, p_status: 'serviert' })).ok, true);
  assert.deepEqual(await rpc('bestellung_status', { p_ids: [] }), []);
});

test('Bremse: höchstens 3 offene Bestellungen je Tisch, über den Laden-Code mit Tischwahl', async () => {
  const b = () => rpc('bestellung_aufgeben', { p_code: ladenCode, p_tisch: tischId, p_positionen: [{ name: 'Espresso', menge: 1 }] });
  for (let i = 0; i < 3; i++) assert.equal((await b()).ok, true);
  assert.equal((await b()).fehler, 'zuviele');
});

test('Bezahlen: Gast meldet sich, Theke rechnet den Tisch ab', async () => {
  // Tisch 2 hat noch nichts bestellt: kein Zahlwunsch möglich
  const t2 = (await rpc('theke_tische', { p_key: K })).tische[1];
  assert.equal((await rpc('zahlen_wuenschen', { p_code: t2.code })).fehler, 'nichts');
  assert.equal((await rpc('zahlen_wuenschen', { p_code: 'falsch' })).fehler, 'tisch');
  // Tisch 1 hat 4 offene Bestellungen: 1370 + 3 x 290
  assert.equal((await rpc('zahlen_wuenschen', { p_code: tischCode })).ok, true);
  let t = await rpc('theke_bestellungen', { p_key: K });
  assert.equal(t.zahlen.length, 1);
  assert.equal(t.zahlen[0].tisch_id, tischId);
  assert.equal(t.bestellungen.filter(b => b.tisch_id === tischId && !b.bezahlt_at).length, 4);
  assert.equal((await rpc('theke_bezahlt', { p_key: 'falsch', p_tisch: tischId })).fehler, 'key');
  const r = await rpc('theke_bezahlt', { p_key: K, p_tisch: tischId });
  assert.equal(r.ok, true); assert.equal(r.rest, false); assert.equal(r.summe_cent, 1370 + 3 * 290);
  t = await rpc('theke_bestellungen', { p_key: K });
  assert.equal(t.zahlen.length, 0);
  assert.equal(t.bestellungen.filter(b => !b.bezahlt_at).length, 0);
  assert.deepEqual(await rpc('bestellung_status', { p_ids: [bestellId] }), [{ id: bestellId, status: 'serviert', bezahlt: true }]);
  // zweites Abrechnen findet nichts mehr
  assert.equal((await rpc('theke_bezahlt', { p_key: K, p_tisch: tischId })).summe_cent, 0);
});

test('Aufräumen: alte bezahlte Bestellungen werden gelöscht', async () => {
  await s.db.exec("update bestellungen set created_at = now() - interval '4 days' where nr = 1");
  await s.db.exec('select _aufraeumen()');
  assert.equal((await s.db.query('select count(*)::int as n from bestellungen')).rows[0].n, 3);
});

test('Getrennt zahlen: erst ein Teil, dann der Rest', async () => {
  const t2 = (await rpc('theke_tische', { p_key: K })).tische[1];
  const b = await rpc('bestellung_aufgeben', { p_code: t2.code, p_positionen: [
    { name: 'Cappuccino', menge: 3, extras: [{ name: 'Sahne' }] }, { name: 'Espresso', menge: 1 }] });
  assert.equal(b.summe_cent, 3 * (390 + 80) + 290);
  // zwei der drei Cappuccino zahlen; mehr als vorhanden wird gekappt
  let r = await rpc('theke_bezahlt', { p_key: K, p_tisch: t2.id, p_auswahl: [{ id: b.id, pos: 0, menge: 2 }] });
  assert.equal(r.summe_cent, 2 * 470); assert.equal(r.rest, true);
  assert.deepEqual(await rpc('bestellung_status', { p_ids: [b.id] }), [{ id: b.id, status: 'neu', bezahlt: false }]);
  r = await rpc('theke_bezahlt', { p_key: K, p_tisch: t2.id, p_auswahl: [{ id: b.id, pos: 0, menge: 9 }] });
  assert.equal(r.summe_cent, 470); assert.equal(r.rest, true);
  // der Rest in einem Rutsch
  r = await rpc('theke_bezahlt', { p_key: K, p_tisch: t2.id });
  assert.equal(r.summe_cent, 290); assert.equal(r.rest, false);
  assert.deepEqual(await rpc('bestellung_status', { p_ids: [b.id] }), [{ id: b.id, status: 'serviert', bezahlt: true }]);
  assert.equal((await rpc('theke_bezahlt', { p_key: K, p_tisch: t2.id, p_auswahl: 'x' })).fehler, 'ungueltig');
});

test('Getränke zuerst servieren, dann das Essen', async () => {
  const t2 = (await rpc('theke_tische', { p_key: K })).tische[1];
  const b = await rpc('bestellung_aufgeben', { p_code: t2.code, p_positionen: [{ name: 'Cappuccino', menge: 1 }, { name: 'Omelett-Bar', menge: 1 }] });
  const lesen = async () => (await rpc('theke_bestellungen', { p_key: K })).bestellungen.find(x => x.id === b.id);
  assert.equal((await rpc('theke_serviert', { p_key: 'falsch', p_ids: [b.id] })).fehler, 'key');
  assert.equal((await rpc('theke_serviert', { p_key: K, p_ids: [b.id], p_nur_getraenke: true })).ok, true);
  let o = await lesen();
  assert.equal(o.status, 'angenommen');
  assert.deepEqual(o.positionen.map(p => [p.name, !!p.serviert]), [['Cappuccino', true], ['Omelett-Bar', false]]);
  // zurück auf "in Arbeit" setzt die Häkchen zurück
  await rpc('theke_status', { p_key: K, p_id: b.id, p_status: 'angenommen' });
  assert.deepEqual((await lesen()).positionen.map(p => !!p.serviert), [false, false]);
  await rpc('theke_serviert', { p_key: K, p_ids: [b.id], p_nur_getraenke: true });
  await rpc('theke_serviert', { p_key: K, p_ids: [b.id] });
  o = await lesen();
  assert.equal(o.status, 'serviert');
  assert.deepEqual(o.positionen.map(p => !!p.serviert), [true, true]);
  await rpc('theke_bezahlt', { p_key: K, p_tisch: t2.id });
});

test('Küche meldet das Essen fertig, die Theke sieht es', async () => {
  const t2 = (await rpc('theke_tische', { p_key: K })).tische[1];
  const b = await rpc('bestellung_aufgeben', { p_code: t2.code, p_positionen: [{ name: 'Cappuccino', menge: 1 }, { name: 'Omelett-Bar', menge: 1 }] });
  const lesen = async () => (await rpc('theke_bestellungen', { p_key: K })).bestellungen.find(x => x.id === b.id);
  assert.equal((await rpc('kueche_fertig', { p_key: 'falsch', p_id: b.id })).fehler, 'key');
  // erst wenn die Theke angenommen hat, kann die Küche fertig melden
  assert.equal((await rpc('kueche_fertig', { p_key: K, p_id: b.id })).ok, false);
  assert.equal((await lesen()).kueche_fertig_at, null);
  await rpc('theke_status', { p_key: K, p_id: b.id, p_status: 'angenommen' });
  assert.equal((await rpc('kueche_fertig', { p_key: K, p_id: b.id })).ok, true);
  assert.ok((await lesen()).kueche_fertig_at);
  // "Doch nicht fertig"
  await rpc('kueche_fertig', { p_key: K, p_id: b.id, p_fertig: false });
  assert.equal((await lesen()).kueche_fertig_at, null);
  await rpc('kueche_fertig', { p_key: K, p_id: b.id });
  // Zurück auf "neu" an der Theke: dann ist auch das Essen wieder offen
  await rpc('theke_status', { p_key: K, p_id: b.id, p_status: 'neu' });
  assert.equal((await lesen()).kueche_fertig_at, null);
  await rpc('theke_status', { p_key: K, p_id: b.id, p_status: 'angenommen' });
  await rpc('kueche_fertig', { p_key: K, p_id: b.id });
  await rpc('theke_serviert', { p_key: K, p_ids: [b.id] });
  const o = await lesen();
  assert.equal(o.status, 'serviert'); assert.ok(o.kueche_fertig_at);
  await rpc('theke_bezahlt', { p_key: K, p_tisch: t2.id });
});

test('Bestellung zurückziehen: nur solange sie nicht angenommen ist', async () => {
  const t2 = (await rpc('theke_tische', { p_key: K })).tische[1];
  const a = await rpc('bestellung_aufgeben', { p_code: t2.code, p_positionen: [{ name: 'Americano', menge: 1 }] });
  const b = await rpc('bestellung_aufgeben', { p_code: t2.code, p_positionen: [{ name: 'Americano', menge: 2 }] });
  assert.equal((await rpc('bestellung_zurueckziehen', { p_id: a.id })).ok, true);
  assert.equal((await rpc('bestellung_zurueckziehen', { p_id: a.id })).fehler, 'weg');
  // die nächste Bestellung bekommt keine Nummer doppelt
  const c = await rpc('bestellung_aufgeben', { p_code: t2.code, p_positionen: [{ name: 'Americano', menge: 1 }] });
  assert.ok(c.nr > b.nr);
  await rpc('theke_status', { p_key: K, p_id: b.id, p_status: 'angenommen' });
  assert.equal((await rpc('bestellung_zurueckziehen', { p_id: b.id })).fehler, 'zu_spaet');
  await rpc('theke_bezahlt', { p_key: K, p_tisch: t2.id });
});

test('Tische öffnen: Annehmen öffnet, Bezahlen schließt, ein Nein sperrt nicht', async () => {
  await rpc('theke_tisch_anlegen', { p_key: K, p_name: '9', p_bereich: 'Drinnen' });
  const t9 = (await rpc('theke_tische', { p_key: K })).tische.find(t => t.name === '9');
  const offen = async () => (await rpc('theke_bestellungen', { p_key: K })).tische_offen.includes(t9.id);
  const b = () => rpc('bestellung_aufgeben', { p_code: t9.code, p_positionen: [{ name: 'Americano', menge: 1 }] });
  // geschlossener Tisch, Theke sagt Nein: der Tisch bleibt zu, es gibt aber keine Zeitsperre
  const a = await b();
  assert.equal(await offen(), false);
  await rpc('theke_status', { p_key: K, p_id: a.id, p_status: 'abgelehnt' });
  assert.equal(await offen(), false);
  assert.equal((await rpc('kellner_rufen', { p_code: t9.code })).ok, true);
  const a2 = await b();
  assert.equal(a2.ok, true);
  // Annehmen öffnet den Tisch
  await rpc('theke_status', { p_key: K, p_id: a2.id, p_status: 'angenommen' });
  assert.equal(await offen(), true);
  // am offenen Tisch sperrt eine Ablehnung nicht
  const c = await b();
  await rpc('theke_status', { p_key: K, p_id: c.id, p_status: 'abgelehnt' });
  assert.equal((await b()).ok, true);
  // nach dem Bezahlen ist der Tisch wieder geschlossen
  await rpc('theke_bezahlt', { p_key: K, p_tisch: t9.id });
  assert.equal(await offen(), false);
  await rpc('theke_tisch_loeschen', { p_key: K, p_id: t9.id });
});

test('Kellner rufen', async () => {
  const t2 = (await rpc('theke_tische', { p_key: K })).tische[1];
  assert.equal((await rpc('kellner_rufen', { p_code: 'falsch' })).fehler, 'tisch');
  assert.equal((await rpc('kellner_rufen', { p_code: ladenCode })).fehler, 'tisch', 'Laden-Code ohne Tisch');
  assert.equal((await rpc('kellner_rufen', { p_code: ladenCode, p_tisch: t2.id })).ok, true);
  let t = await rpc('theke_bestellungen', { p_key: K });
  assert.deepEqual(t.rufe.map(r => [r.tisch_id, r.tisch, r.bereich]), [[t2.id, '2', 'Drinnen']]);
  assert.equal((await rpc('theke_ruf_erledigt', { p_key: 'falsch', p_tisch: t2.id })).fehler, 'key');
  assert.equal((await rpc('theke_ruf_erledigt', { p_key: K, p_tisch: t2.id })).ok, true);
  t = await rpc('theke_bestellungen', { p_key: K });
  assert.equal(t.rufe.length, 0);
});

test('Ausverkauft: Artikel ist für heute gesperrt', async () => {
  const t2 = (await rpc('theke_tische', { p_key: K })).tische[1];
  assert.equal((await rpc('theke_ausverkauft', { p_key: 'falsch', p_name: 'Espresso', p_aus: true })).fehler, 'key');
  assert.equal((await rpc('theke_ausverkauft', { p_key: K, p_name: 'Espresso', p_aus: true })).ok, true);
  assert.deepEqual((await rpc('tisch_info', { p_code: t2.code })).ausverkauft, ['Espresso']);
  assert.equal((await rpc('theke_artikel', { p_key: K })).artikel.find(a => a.name === 'Espresso').aus, true);
  const r = await rpc('bestellung_aufgeben', { p_code: t2.code, p_positionen: [{ name: 'Espresso', menge: 1 }] });
  assert.equal(r.fehler, 'ausverkauft'); assert.equal(r.artikel, 'Espresso');
  // gestern ausverkauft zählt heute nicht mehr
  await s.db.exec("update artikel set ausverkauft_am = current_date - 1 where name = 'Espresso'");
  assert.deepEqual((await rpc('tisch_info', { p_code: t2.code })).ausverkauft, []);
  assert.equal((await rpc('theke_ausverkauft', { p_key: K, p_name: 'Espresso', p_aus: false })).ok, true);
});

test('Einstellungen: Zeiten, Ruhetage, Bewertungslink, Tagesübersicht', async () => {
  let e = await rpc('theke_einstellungen', { p_key: K });
  assert.equal(e.zeiten.length, 6); assert.equal(e.zeiten[0].von, '09:00');   // Donnerstag ist Ruhetag
  assert.equal((await rpc('theke_zeiten_setzen', { p_key: K, p_zeiten: [{ tag: 1, von: '08:00', bis: '20:00' }] })).ok, true);
  assert.deepEqual((await rpc('theke_einstellungen', { p_key: K })).zeiten, [{ tag: 1, von: '08:00', bis: '20:00' }]);
  assert.equal((await rpc('theke_zeiten_setzen', { p_key: K, p_zeiten: [{ tag: 9, von: 'x', bis: 'y' }] })).fehler, 'ungueltig');
  assert.equal((await rpc('theke_einstellungen', { p_key: K })).zeiten.length, 1, 'ungültige Eingabe ändert nichts');
  await s.db.exec("delete from oeffnungszeiten; insert into oeffnungszeiten select g, '10:00', '18:00' from generate_series(1, 7) g");
  // Ruhetag heute: trotz Zeiten geschlossen
  const heute = (await s.db.query("select to_char((now() at time zone 'Europe/Berlin')::date, 'YYYY-MM-DD') as d")).rows[0].d;
  await s.db.exec("update einstellungen set immer_offen = false; update oeffnungszeiten set von = '00:00', bis = '23:59:59'");
  assert.equal((await rpc('theke_einstellungen', { p_key: K })).offen, true);
  assert.equal((await rpc('theke_ruhetag', { p_key: K, p_datum: heute, p_an: true })).ok, true);
  e = await rpc('theke_einstellungen', { p_key: K });
  assert.equal(e.offen, false); assert.deepEqual(e.ruhetage, [heute]);
  await rpc('theke_ruhetag', { p_key: K, p_datum: heute, p_an: false });
  await s.db.exec('update einstellungen set immer_offen = true');
  // Bewertungslink
  assert.equal((await rpc('theke_bewertung', { p_key: K, p_url: 'javascript:alert(1)' })).fehler, 'ungueltig');
  assert.equal((await rpc('theke_bewertung', { p_key: K, p_url: 'https://g.page/r/abc/review' })).ok, true);
  assert.equal((await rpc('tisch_info', { p_code: ladenCode })).bewertung_url, 'https://g.page/r/abc/review');
  // Tagesübersicht
  const tag = await rpc('theke_tag', { p_key: K });
  assert.equal(tag.ok, true); assert.ok(tag.anzahl >= 2); assert.ok(tag.umsatz_cent > 0);
  assert.ok(tag.top.some(x => x.name === 'Cappuccino'));
});

test('Öffnungszeiten: außerhalb wird nicht bestellt', async () => {
  const b = () => rpc('bestellung_aufgeben', { p_code: t2Code, p_positionen: [{ name: 'Espresso', menge: 1 }] });
  const t2Code = (await rpc('theke_tische', { p_key: K })).tische[1].code;
  // heute geschlossen
  await s.db.exec("update einstellungen set immer_offen = false; update oeffnungszeiten set von = '00:00', bis = '00:00'");
  assert.equal((await rpc('tisch_info', { p_code: t2Code })).offen, false);
  assert.equal((await b()).fehler, 'geschlossen');
  // heute den ganzen Tag geöffnet
  await s.db.exec("update oeffnungszeiten set von = '00:00', bis = '23:59:59'");
  assert.equal((await rpc('tisch_info', { p_code: t2Code })).offen, true);
  assert.equal((await b()).ok, true);
  await s.db.exec('update einstellungen set immer_offen = true');
});

test('Bremse bei übermäßiger Nutzung', async () => {
  const b = async () => (await s.db.query("select _bremse('test', 2, 10) as ok")).rows[0].ok;
  assert.equal(await b(), true); assert.equal(await b(), true); assert.equal(await b(), false);
  // nach einem erledigten Ruf ist der Tisch eine Minute still
  const t2 = (await rpc('theke_tische', { p_key: K })).tische[1];
  await s.db.exec('update tische set ruf_erledigt_at = null');   // ein früherer Test hat an diesem Tisch schon gerufen
  assert.equal((await rpc('kellner_rufen', { p_code: t2.code })).ok, true);
  await rpc('theke_ruf_erledigt', { p_key: K, p_tisch: t2.id });
  assert.equal((await rpc('kellner_rufen', { p_code: t2.code })).fehler, 'bremse');
  await s.db.exec('update tische set ruf_erledigt_at = null; delete from zugriffe');
});

test('Getrennte Zugänge: Theken-Schlüssel reicht nicht für die Einstellungen', async () => {
  assert.equal((await rpc('theke_einstellungen', { p_key: K })).chef_gesetzt, false);
  assert.equal((await rpc('schluessel_neu', { p_key: 'falsch', p_art: 'chef' })).fehler, 'key');
  const chef = (await rpc('schluessel_neu', { p_key: K, p_art: 'chef' })).schluessel;
  assert.equal(chef.length, 40);
  // Theke darf weiter Bestellungen sehen und Artikel sperren, aber keine Einstellungen mehr
  assert.equal((await rpc('theke_bestellungen', { p_key: K })).ok, true);
  assert.equal((await rpc('theke_artikel', { p_key: K })).ok, true);
  for (const fn of ['theke_einstellungen', 'theke_tag', 'theke_tische', 'theke_laden_code_neu'])
    assert.equal((await rpc(fn, { p_key: K })).fehler, 'key', fn);
  assert.equal((await rpc('schluessel_neu', { p_key: K, p_art: 'theke' })).fehler, 'key');
  // Chefin darf alles, auch die Theke
  assert.equal((await rpc('theke_einstellungen', { p_key: chef })).chef_gesetzt, true);
  assert.equal((await rpc('theke_bestellungen', { p_key: chef })).ok, true);
  // Theken-Schlüssel wechseln: der alte gilt nicht mehr
  const neu = (await rpc('schluessel_neu', { p_key: chef, p_art: 'theke' })).schluessel;
  assert.equal((await rpc('theke_bestellungen', { p_key: K })).fehler, 'key');
  assert.equal((await rpc('theke_bestellungen', { p_key: neu })).ok, true);
  // eigenes Passwort festlegen
  assert.equal((await rpc('schluessel_setzen', { p_key: neu, p_art: 'chef', p_neu: 'geheim123' })).fehler, 'key', 'Theke darf das nicht');
  assert.equal((await rpc('schluessel_setzen', { p_key: chef, p_art: 'chef', p_neu: 'kurz' })).fehler, 'kurz');
  assert.equal((await rpc('schluessel_setzen', { p_key: chef, p_art: 'chef', p_neu: 'Mein eigenes Passwort' })).ok, true);
  assert.equal((await rpc('theke_einstellungen', { p_key: chef })).fehler, 'key');
  assert.equal((await rpc('theke_einstellungen', { p_key: 'Mein eigenes Passwort' })).ok, true);
  // Notfall-Weg: keine Funktion mehr (von außen nicht aufrufbar), nur ein direkter Eintrag im SQL-Editor
  assert.equal((await fetch(`${s.basis}/rest/v1/rpc/chef_passwort_setzen`, { method: 'POST', body: '{"p_neu":"hackerhacker"}' })).status, 404);
  assert.equal((await s.db.query("select count(*)::int as n from pg_proc where proname in ('chef_passwort_setzen', 'theke_passwort_setzen')")).rows[0].n, 0);
  await s.db.query("update einstellungen set chef_hash = sha256(convert_to('Notfall-Passwort 1', 'UTF8')) where id = 1");
  assert.equal((await rpc('theke_einstellungen', { p_key: 'Notfall-Passwort 1' })).ok, true);
  // für die übrigen Tests: alter Theken-Schlüssel wieder gültig, kein Chef-Schlüssel
  await s.db.query("update einstellungen set chef_hash = null, theke_hash = sha256(convert_to($1, 'UTF8'))", [K]);
});

test('Karte pflegen: Preis, Texte, ausblenden, neuer Artikel, Extras', async () => {
  const t2 = (await rpc('theke_tische', { p_key: K })).tische[1];
  const stand = async () => rpc('karte_stand');
  const b = pos => rpc('bestellung_aufgeben', { p_code: t2.code, p_positionen: pos });
  let s0 = await stand();
  assert.equal(s0.artikel.find(a => a.name === 'Espresso').preis_cent, 290);
  assert.ok(s0.artikel.find(a => a.name === 'Nannis Brunch-Favourite').beschreibung.includes('Rührei'));
  assert.equal((await rpc('chef_artikel_speichern', { p_key: 'falsch', p_name: 'Espresso', p_daten: { preis_cent: 1 } })).fehler, 'key');
  assert.equal((await rpc('chef_artikel_speichern', { p_key: K, p_name: 'Espresso', p_daten: { preis_cent: -5 } })).fehler, 'preis');
  assert.equal((await rpc('chef_artikel_speichern', { p_key: K, p_name: 'Espresso', p_daten: { preis_cent: 'abc' } })).fehler, 'ungueltig');
  // Preis und Anzeigename ändern: Die Bestellung rechnet sofort mit dem neuen Preis und trägt den neuen Namen
  assert.equal((await rpc('chef_artikel_speichern', { p_key: K, p_name: 'Espresso', p_daten: { preis_cent: 310, titel: 'Espresso Classico', name_en: 'Classic espresso' } })).ok, true);
  const o = await b([{ name: 'Espresso', menge: 2 }]);
  assert.equal(o.summe_cent, 620);
  const an = (await rpc('theke_bestellungen', { p_key: K })).bestellungen.find(x => x.id === o.id);
  assert.equal(an.positionen[0].name, 'Espresso Classico');
  // ausblenden: verschwindet aus der Karte und ist nicht bestellbar
  await rpc('chef_artikel_speichern', { p_key: K, p_name: 'Americano', p_daten: { preis_cent: 350, versteckt: true } });
  assert.equal((await stand()).artikel.some(a => a.name === 'Americano'), false);
  assert.equal((await b([{ name: 'Americano', menge: 1 }])).fehler, 'artikel');
  assert.equal((await rpc('theke_artikel', { p_key: K })).artikel.some(a => a.name === 'Americano'), false);
  await rpc('chef_artikel_speichern', { p_key: K, p_name: 'Americano', p_daten: { preis_cent: 350, versteckt: false } });
  // neuer Artikel
  assert.equal((await rpc('chef_artikel_speichern', { p_key: K, p_name: 'Zimtschnecke', p_daten: { preis_cent: 420, kategorie: 'gibtsnicht' } })).fehler, 'kategorie');
  const neu = await rpc('chef_artikel_speichern', { p_key: K, p_name: 'Zimtschnecke', p_daten: { preis_cent: 420, kategorie: 'sweets', beschreibung: 'Frisch gebacken.' } });
  assert.equal(neu.ok, true); assert.equal(neu.neu, true);
  const z = (await stand()).artikel.find(a => a.name === 'Zimtschnecke');
  assert.equal(z.eigen, true); assert.equal(z.kategorie, 'sweets');
  assert.equal((await b([{ name: 'Zimtschnecke', menge: 1 }])).summe_cent, 420);
  // Löschen nur bei eigenen Artikeln
  assert.equal((await rpc('chef_artikel_loeschen', { p_key: K, p_name: 'Cappuccino' })).fehler, 'fest');
  assert.equal((await rpc('chef_artikel_loeschen', { p_key: K, p_name: 'Zimtschnecke' })).ok, true);
  await s.db.exec("update bestellungen set status = 'abgelehnt' where status = 'neu'");   // sonst greift die Grenze von 3 offenen Bestellungen je Tisch
  // Extras
  assert.equal((await rpc('chef_extra_speichern', { p_key: K, p_kategorie: 'kaffee', p_name: 'Hafermilch Barista', p_preis_cent: 50 })).ok, true);
  assert.equal((await b([{ name: 'Cappuccino', menge: 1, extras: [{ name: 'Hafermilch Barista' }] }])).summe_cent, 440);
  assert.equal((await rpc('chef_extra_loeschen', { p_key: K, p_kategorie: 'kaffee', p_name: 'Hafermilch Barista' })).ok, true);
  // aufräumen für die übrigen Tests
  await rpc('chef_artikel_speichern', { p_key: K, p_name: 'Espresso', p_daten: { preis_cent: 290, titel: '', name_en: '' } });
  await s.db.exec("update bestellungen set status = 'abgelehnt' where status = 'neu'");
});

test('Sperre nach 10 falschen Passwörtern', async () => {
  await s.db.exec("delete from zugriffe where was like 'login%'; delete from geraete");
  const mit = (key, geraet) => key + String.fromCharCode(31) + geraet;
  // Das Theken-Tablet meldet sich einmal richtig an und ist damit ein bekanntes Gerät
  assert.equal((await roh('theke_bestellungen', { p_key: mit(K, 'tablet') })).ok, true);
  // Ein Fremder probiert 10 falsche Passwörter
  for (let i = 0; i < 10; i++) assert.equal((await roh('theke_bestellungen', { p_key: mit('falsch' + i, 'fremd') })).fehler, 'key');
  // Jetzt ist gesperrt, selbst mit dem richtigen Passwort von einem unbekannten Gerät
  assert.equal((await roh('theke_bestellungen', { p_key: mit(K, 'fremd') })).fehler, 'gesperrt');
  assert.equal((await roh('theke_bestellungen', { p_key: K })).fehler, 'gesperrt', 'auch ohne Geräte-Kennung');
  // Das bekannte Tablet arbeitet ungestört weiter
  assert.equal((await roh('theke_bestellungen', { p_key: mit(K, 'tablet') })).ok, true);
  // Schickt das bekannte Tablet ein falsches Passwort, ist es nicht mehr bekannt und ebenfalls gesperrt
  assert.equal((await roh('theke_bestellungen', { p_key: mit('falsch', 'tablet') })).fehler, 'key');
  assert.equal((await roh('theke_bestellungen', { p_key: mit(K, 'tablet') })).fehler, 'gesperrt');
  // Nach 15 Minuten geht es wieder
  await s.db.exec("update zugriffe set fenster = fenster - interval '16 minutes' where was like 'login%'");
  assert.equal((await roh('theke_bestellungen', { p_key: mit(K, 'tablet') })).ok, true);
  // Mit dem Theken-Passwort den Chef-Bereich zu öffnen zählt nicht als Fehlversuch (das passiert bei jedem Öffnen der Einstellungen)
  await s.db.query("update einstellungen set chef_hash = sha256(convert_to('chefchef1', 'UTF8')) where id = 1");
  for (let i = 0; i < 12; i++) assert.equal((await roh('theke_einstellungen', { p_key: mit(K, 'tablet') })).fehler, 'key');
  assert.equal((await roh('theke_bestellungen', { p_key: mit(K, 'neuesgeraet') })).ok, true);
  await s.db.exec("update einstellungen set chef_hash = null where id = 1; delete from zugriffe where was like 'login%'");
});

test('Sperre getrennt: Chef-Fehlversuche sperren nicht die Theke und umgekehrt', async () => {
  await s.db.exec("delete from zugriffe where was like 'login%'; delete from geraete");
  const mit = (key, geraet) => key + String.fromCharCode(31) + geraet;
  await s.db.query("update einstellungen set chef_hash = sha256(convert_to('chefchef1', 'UTF8')) where id = 1");
  // Das Theken-Tablet ist angemeldet
  assert.equal((await roh('theke_bestellungen', { p_key: mit(K, 'tablet') })).ok, true);
  // Am Tablet wird 10-mal ein falsches Chef-Passwort eingegeben
  for (let i = 0; i < 10; i++) assert.equal((await roh('theke_einstellungen', { p_key: mit('falsch' + i, 'tablet') })).fehler, 'key');
  // Chef-Bereich ist gesperrt, auch mit dem richtigen Chef-Passwort und auch am bekannten Tablet
  assert.equal((await roh('theke_einstellungen', { p_key: mit('chefchef1', 'tablet') })).fehler, 'gesperrt');
  // Die Theke läuft weiter, am Tablet und auf einem neuen Gerät
  assert.equal((await roh('theke_bestellungen', { p_key: mit(K, 'tablet') })).ok, true);
  assert.equal((await roh('theke_bestellungen', { p_key: mit(K, 'neuesgeraet') })).ok, true);
  // Umgekehrt: 10 falsche Theken-Passwörter sperren die Theke, der Chef-Bereich bleibt offen (sobald seine eigene Sperre um ist)
  await s.db.exec("delete from zugriffe where was like 'login%'; delete from geraete");
  for (let i = 0; i < 10; i++) assert.equal((await roh('theke_bestellungen', { p_key: mit('falsch' + i, 'fremd') })).fehler, 'key');
  assert.equal((await roh('theke_bestellungen', { p_key: mit(K, 'fremd') })).fehler, 'gesperrt');
  assert.equal((await roh('theke_einstellungen', { p_key: mit('chefchef1', 'fremd') })).ok, true);
  await s.db.exec("update einstellungen set chef_hash = null where id = 1; delete from zugriffe where was like 'login%'; delete from geraete");
});

test('Sirup ist freiwillig, aber höchstens eine Sorte', async () => {
  const b = pos => rpc('bestellung_aufgeben', { p_code: tischCode, p_positionen: pos });
  await s.db.exec("update bestellungen set status = 'abgelehnt' where status = 'neu'");
  assert.equal((await b([{ name: 'Cappuccino', menge: 1 }])).summe_cent, 390, 'ohne Sirup');
  assert.equal((await b([{ name: 'Cappuccino', menge: 1, extras: [{ name: 'Sirup: Macadamia' }] }])).summe_cent, 490, 'mit Sirup +1 €');
  assert.equal((await b([{ name: 'Cappuccino', menge: 1, extras: [{ name: 'Sirup: Vanille' }, { name: 'Sirup: Karamell' }] }])).fehler, 'ungueltig', 'zwei Sorten');
  await s.db.exec("update bestellungen set status = 'abgelehnt' where status = 'neu'");
});

test('Chef-Passwort vergessen: Link per E-Mail, 30 Minuten, nur einmal', async () => {
  const vergessen = async () => (await fetch(s.basis + '/api/passwort-vergessen', { method: 'POST' })).json();
  await s.db.exec("delete from passwort_reset; update einstellungen set chef_email = '' where id = 1");
  await s.db.query("update einstellungen set chef_hash = sha256(convert_to('altesPasswort1', 'UTF8')) where id = 1");
  // Ohne hinterlegte E-Mail gibt es keinen Link
  assert.equal((await vergessen()).fehler, 'keine_email');
  // E-Mail setzen nur mit Chef-Zugang, und nur eine gültige Adresse
  assert.equal((await rpc('chef_email_setzen', { p_key: K, p_email: 'chefin@example.org' })).fehler, 'key', 'Theken-Passwort reicht nicht');
  assert.equal((await rpc('chef_email_setzen', { p_key: 'altesPasswort1', p_email: 'kein-at-zeichen' })).fehler, 'email');
  assert.equal((await rpc('chef_email_setzen', { p_key: 'altesPasswort1', p_email: ' Chefin@Example.org ' })).ok, true);
  assert.equal((await rpc('theke_einstellungen', { p_key: 'altesPasswort1' })).chef_email, 'chefin@example.org');
  // Der Browser kann keinen Code anfordern, nur die Funktion mit dem geheimen Schlüssel
  assert.equal((await fetch(s.basis + '/rest/v1/rpc/reset_anfordern', { method: 'POST', body: '{}' })).status, 404);
  // Link anfordern: Antwort zeigt nur die verdeckte Adresse, der Link geht in die "E-Mail"
  s.mails.length = 0;
  const a = await vergessen();
  assert.deepEqual(a, { ok: true, an: 'c•••@example.org' });
  assert.equal(s.mails.length, 1);
  assert.equal(s.mails[0].an, 'chefin@example.org');
  const code = s.mails[0].link.match(/#reset=([0-9a-f]{40})$/)[1];
  // Falscher Code und zu kurzes Passwort werden abgelehnt
  assert.equal((await rpc('passwort_zuruecksetzen', { p_code: 'f'.repeat(40), p_neu: 'neuesPasswort1' })).fehler, 'abgelaufen');
  assert.equal((await rpc('passwort_zuruecksetzen', { p_code: code, p_neu: 'kurz' })).fehler, 'kurz');
  // Mit dem Code aus der E-Mail klappt es, und eine laufende Chef-Sperre ist danach aufgehoben
  await s.db.exec("insert into zugriffe (wer, was, fenster, anzahl) values ('x', 'login_chef', date_trunc('minute', now()), 50)");
  assert.equal((await rpc('passwort_zuruecksetzen', { p_code: code, p_neu: 'neuesPasswort1' })).ok, true);
  assert.equal((await s.db.query("select count(*)::int n from zugriffe where was = 'login_chef'")).rows[0].n, 0);
  assert.equal((await rpc('theke_einstellungen', { p_key: 'neuesPasswort1' })).ok, true);
  assert.equal((await rpc('theke_einstellungen', { p_key: 'altesPasswort1' })).fehler, 'key');
  // Derselbe Link geht kein zweites Mal
  assert.equal((await rpc('passwort_zuruecksetzen', { p_code: code, p_neu: 'nochEinPasswort1' })).fehler, 'abgelaufen');
  // Ein Link, der älter als 30 Minuten ist, gilt nicht mehr
  s.mails.length = 0;
  await vergessen();
  const code2 = s.mails[0].link.match(/#reset=([0-9a-f]{40})$/)[1];
  await s.db.exec("update passwort_reset set erstellt = now() - interval '31 minutes'");
  assert.equal((await rpc('passwort_zuruecksetzen', { p_code: code2, p_neu: 'nochEinPasswort1' })).fehler, 'abgelaufen');
  // Höchstens 3 Links pro Stunde
  await s.db.exec('delete from passwort_reset');
  for (let i = 0; i < 3; i++) assert.equal((await vergessen()).ok, true);
  assert.equal((await vergessen()).fehler, 'zu_oft');
  await s.db.exec("delete from passwort_reset; delete from zugriffe; update einstellungen set chef_hash = null, chef_email = '' where id = 1");
});

test('Pausieren und Codes erneuern', async () => {
  await rpc('theke_aktiv', { p_key: K, p_aktiv: false });
  assert.equal((await rpc('tisch_info', { p_code: tischCode })).aktiv, false);
  assert.equal((await rpc('bestellung_aufgeben', { p_code: tischCode, p_positionen: [{ name: 'Espresso', menge: 1 }] })).fehler, 'pausiert');
  await rpc('theke_aktiv', { p_key: K, p_aktiv: true });
  await rpc('theke_tisch_neuer_code', { p_key: K, p_id: tischId });
  assert.deepEqual(await rpc('tisch_info', { p_code: tischCode }), { ok: false }, 'alter Tisch-Code gilt nicht mehr');
  await rpc('theke_laden_code_neu', { p_key: K });
  assert.deepEqual(await rpc('tisch_info', { p_code: ladenCode }), { ok: false }, 'alter Laden-Code gilt nicht mehr');
});

test('Tisch löschen: alte Bestellungen bleiben lesbar', async () => {
  assert.equal((await rpc('theke_tisch_loeschen', { p_key: K, p_id: tischId })).ok, true);
  const t = await rpc('theke_bestellungen', { p_key: K });
  assert.ok(t.bestellungen.length >= 1);
  assert.equal(t.bestellungen[0].tisch, '1');
});

test('Lunch Deal: genau ein Getränk inklusive', async () => {
  const tischCode = (await rpc('theke_tische', { p_key: K })).tische.at(-1).code;   // die Codes von oben gelten nicht mehr
  const ohne = await rpc('bestellung_aufgeben', { p_code: tischCode, p_positionen: [{ name: 'Nannis Knusper-Rösti', menge: 1, extras: [] }] });
  assert.equal(ohne.fehler, 'ungueltig');
  const zwei = await rpc('bestellung_aufgeben', { p_code: tischCode, p_positionen: [{ name: 'Nannis Knusper-Rösti', menge: 1,
    extras: [{ name: 'Getränk: Cappuccino' }, { name: 'Getränk: Pfirsich-Limo' }] }] });
  assert.equal(zwei.fehler, 'ungueltig');
  const mit = await rpc('bestellung_aufgeben', { p_code: tischCode, p_positionen: [{ name: 'Nannis Knusper-Rösti', menge: 1, extras: [{ name: 'Getränk: Flat White' }] }] });
  assert.equal(mit.ok, true);
  assert.equal(mit.summe_cent, 1390);
});

test('Auswahl je Gericht: Milchsorte frei wählbar, Egg Drop mit genau einem Topping und einer Soße', async () => {
  const tischCode = (await rpc('theke_tische', { p_key: K })).tische.at(-1).code;
  await s.db.query("update bestellungen set status = 'serviert' where status = 'neu'");
  const bestellen = (name, extras) => rpc('bestellung_aufgeben', { p_code: tischCode, p_positionen: [{ name, menge: 1, extras: extras.map(name => ({ name })) }] });
  // Milch: ohne Wahl (= Kuhmilch) oder genau eine Sorte, ohne Aufpreis; nicht zwei Sorten, keine Milch beim Espresso
  assert.equal((await bestellen('Cappuccino', [])).ok, true);
  const hafer = await bestellen('Cappuccino', ['Milch: Hafermilch']);
  assert.equal(hafer.ok, true);
  assert.equal(hafer.summe_cent, 390);
  await s.db.query("update bestellungen set status = 'serviert' where status = 'neu'");
  assert.equal((await bestellen('Cappuccino', ['Milch: Hafermilch', 'Milch: Kokosmilch'])).fehler, 'ungueltig');
  assert.equal((await bestellen('Espresso', ['Milch: Hafermilch'])).fehler, 'artikel');
  assert.equal((await bestellen('Cappuccino', ['Milch: Sojamilch'])).fehler, 'artikel');
  // Egg Drop: Topping und Soße sind Pflicht, je genau eins, beides inklusive
  assert.equal((await bestellen('Nanni Egg Drop', [])).fehler, 'ungueltig');
  assert.equal((await bestellen('Nanni Egg Drop', ['Topping: Sucuk'])).fehler, 'ungueltig');
  assert.equal((await bestellen('Nanni Egg Drop', ['Topping: Sucuk', 'Topping: Bacon', 'Soße: Trüffelcreme'])).fehler, 'ungueltig');
  const egg = await bestellen('Nanni Egg Drop', ['Topping: Sucuk', 'Soße: Trüffelcreme']);
  assert.equal(egg.ok, true);
  assert.equal(egg.summe_cent, 1090);
  // Die Auswahl gilt nur für dieses Gericht, nicht für andere Shokupans
  assert.equal((await bestellen('Burrata Italia', ['Topping: Sucuk'])).fehler, 'artikel');
  // Kleine Pommes: genau ein Dip, inklusive
  await s.db.query("update bestellungen set status = 'serviert' where status = 'neu'");
  assert.equal((await bestellen('Kleine Süßkartoffel-Pommes + Dip', [])).fehler, 'ungueltig');
  const pommes = await bestellen('Kleine Süßkartoffel-Pommes + Dip', ['Dip: Ketchup']);
  assert.equal(pommes.ok, true);
  assert.equal(pommes.summe_cent, 390);
  // Große Pommes: ebenfalls genau ein Dip, inklusive
  assert.equal((await bestellen('Süßkartoffel-Pommes mit Dip', [])).fehler, 'ungueltig');
  const gross = await bestellen('Süßkartoffel-Pommes mit Dip', ['Dip: Sriracha']);
  assert.equal(gross.ok, true);
  assert.equal(gross.summe_cent, 690);
  await s.db.query("update bestellungen set status = 'serviert' where status = 'neu'");
  assert.equal((await bestellen('Süßkartoffel-Pommes mit Dip', ['Dip: Trüffelmayo'])).ok, true);
  assert.equal((await bestellen('Süßkartoffel-Pommes mit Dip', ['Dip: Trüffelcreme'])).fehler, 'artikel');
});

test('Lunch Deal außerhalb der Lunchzeit: dieselben Gerichte, aber ohne Getränk', async () => {
  const tischCode = (await rpc('theke_tische', { p_key: K })).tische.at(-1).code;
  await s.db.query("update bestellungen set status = 'serviert' where status = 'neu'");   // Platz für neue Bestellungen an diesem Tisch
  const vorher = (await s.db.query("select pg_get_functiondef('_lunchzeit'::regproc) as d")).rows[0].d;
  await s.db.query("create or replace function _lunchzeit() returns boolean language sql stable as $$ select false $$");
  try {
    assert.equal((await rpc('tisch_info', { p_code: tischCode })).lunch, false);
    const mitGetraenk = await rpc('bestellung_aufgeben', { p_code: tischCode, p_positionen: [{ name: 'Nannis Knusper-Rösti', menge: 1, extras: [{ name: 'Getränk: Flat White' }] }] });
    assert.equal(mitGetraenk.fehler, 'lunchzeit');
    const ohne = await rpc('bestellung_aufgeben', { p_code: tischCode, p_positionen: [{ name: 'Nannis Knusper-Rösti', menge: 1, extras: [] }] });
    assert.equal(ohne.ok, true);
    assert.equal(ohne.summe_cent, 1390);
  } finally {
    await s.db.query(vorher);
  }
});

test('Kaffee & Kuchen Deal: nur montags 12–18 Uhr bestellbar, sonst nur sichtbar', async () => {
  const tischCode = (await rpc('theke_tische', { p_key: K })).tische.at(-1).code;
  await s.db.query("update bestellungen set status = 'serviert' where status = 'neu'");
  const deal = [{ name: 'Kaffee & Kuchen Deal', menge: 1, extras: [] }];
  assert.equal((await rpc('bestellung_aufgeben', { p_code: tischCode, p_positionen: deal })).ok, true);
  const vorher = (await s.db.query("select pg_get_functiondef('_kuchenzeit'::regproc) as d")).rows[0].d;
  await s.db.query("create or replace function _kuchenzeit() returns boolean language sql stable as $$ select false $$");
  try {
    assert.equal((await rpc('tisch_info', { p_code: tischCode })).kuchen, false);
    const nein = await rpc('bestellung_aufgeben', { p_code: tischCode, p_positionen: deal });
    assert.equal(nein.fehler, 'kuchenzeit');
    assert.equal(nein.artikel, 'Kaffee & Kuchen Deal');
    // Andere Artikel gehen weiterhin
    assert.equal((await rpc('bestellung_aufgeben', { p_code: tischCode, p_positionen: [{ name: 'Espresso', menge: 1, extras: [] }] })).ok, true);
  } finally {
    await s.db.query(vorher);
  }
});

test('Stullen: Avocado Garden mit genau einer Ei-Wahl, Trüffelstulle 15,50 €', async () => {
  await s.db.exec("delete from zugriffe where was = 'bestellen'");   // die Tests bestellen sehr oft; die Bremse prüft ein eigener Test
  const tischCode = (await rpc('theke_tische', { p_key: K })).tische.at(-1).code;
  await s.db.query("update bestellungen set status = 'serviert' where status = 'neu'");
  const bestellen = (name, extras) => rpc('bestellung_aufgeben', { p_code: tischCode, p_positionen: [{ name, menge: 1, extras: extras.map(name => ({ name })) }] });
  assert.equal((await bestellen('Avocado Garden', [])).fehler, 'ungueltig');
  assert.equal((await bestellen('Avocado Garden', ['Ei: Rührei', 'Ei: Veganes Rührei'])).fehler, 'ungueltig');
  const avo = await bestellen('Avocado Garden', ['Ei: Veganes Rührei']);
  assert.equal(avo.ok, true); assert.equal(avo.summe_cent, 1390);
  assert.equal((await bestellen('Truffle Mushroom Scramble', [])).summe_cent, 1550);
  await s.db.query("update bestellungen set status = 'serviert' where status = 'neu'");
  assert.equal((await bestellen('Vegan Scramble Garden', [])).summe_cent, 1390);
  // Süße Pancakes: vegan & glutenfrei für 1,00 € mehr, nur dort
  assert.equal((await bestellen('Classy Berry Pancakes', ['Vegan & glutenfrei'])).summe_cent, 1190 + 100);
  assert.equal((await bestellen('Süßkartoffel-Pancakes Apple Lotus', ['Vegan & glutenfrei'])).fehler, 'artikel');
  await s.db.query("update bestellungen set status = 'serviert' where status = 'neu'");
  // Gestrichen: Rührei Genuss und die Bagels außer Lachs, Tofu und Sucuk
  for (const weg of ['Rührei Genuss', 'Egg Bagel', 'Avocado & Poached Egg']) assert.equal((await bestellen(weg, [])).fehler, 'artikel');
  await s.db.query("update bestellungen set status = 'serviert' where status = 'neu'");
});

test('Glutenfrei: bei Porridge und Bagels als Extra wählbar, +1,50 € wird eingepreist', async () => {
  const tischCode = (await rpc('theke_tische', { p_key: K })).tische.at(-1).code;
  await s.db.query("update bestellungen set status = 'serviert' where status = 'neu'");
  const bestellen = (name, extras) => rpc('bestellung_aufgeben', { p_code: tischCode, p_positionen: [{ name, menge: 1, extras: extras.map(name => ({ name })) }] });
  const porridge = await bestellen('Cherry Porridge', ['Glutenfrei']);
  assert.equal(porridge.ok, true);
  assert.equal(porridge.summe_cent, 1090 + 150);
  const bagel = await bestellen('Salmon Bagel', ['Glutenfrei']);
  assert.equal(bagel.summe_cent, 1090 + 150);
  assert.equal((await bestellen('Sucuk Egg Bagel', [])).summe_cent, 990);   // ohne Häkchen kein Aufpreis
  await s.db.query("update bestellungen set status = 'serviert' where status = 'neu'");
  // Nicht bei Gerichten ohne glutenfreie Variante, z. B. Açaí Bowl
  assert.equal((await bestellen('Classic Açaí Bowl', ['Glutenfrei'])).fehler, 'artikel');
});

test('Theke zeigt nur den heutigen Tag: Bestellungen, offene Tische und Rufe vom Vortag sind weg', async () => {
  const tischCode = (await rpc('theke_tische', { p_key: K })).tische.at(-1).code;
  await s.db.query("update bestellungen set status = 'serviert' where status = 'neu'");
  const b = await rpc('bestellung_aufgeben', { p_code: tischCode, p_positionen: [{ name: 'Espresso', menge: 1, extras: [] }] });
  assert.equal(b.ok, true);
  let t = await rpc('theke_bestellungen', { p_key: K });
  assert.ok(t.bestellungen.some(x => x.id === b.id));
  // Einen Tag zurückdatieren, noch nicht angenommen und nicht bezahlt
  await s.db.query("update bestellungen set created_at = now() - interval '1 day', status = 'neu' where id = $1", [b.id]);
  await s.db.query("update tische set offen_seit = now() - interval '1 day', ruf_at = now() - interval '1 day' where code = $1", [tischCode]);
  t = await rpc('theke_bestellungen', { p_key: K });
  assert.equal(t.bestellungen.some(x => x.id === b.id), false);
  assert.equal(t.rufe.length, 0);
  const tischId = (await s.db.query('select id from tische where code = $1', [tischCode])).rows[0].id;
  assert.equal(t.tische_offen.includes(tischId), false);
  // Liegen gebliebene Bestellungen vom Vortag sperren den Tisch nicht
  await s.db.query("update bestellungen set created_at = now() - interval '1 day', status = 'neu' where tisch_id = $1", [tischId]);
  for (let i = 0; i < 3; i++) assert.equal((await rpc('bestellung_aufgeben', { p_code: tischCode, p_positionen: [{ name: 'Espresso', menge: 1, extras: [] }] })).ok, true);
  await s.db.query("update bestellungen set status = 'serviert' where tisch_id = $1", [tischId]);
  await s.db.query("update tische set offen_seit = null, ruf_at = null where code = $1", [tischCode]);
  await s.db.query("update bestellungen set status = 'serviert' where id = $1", [b.id]);
});

// ---------------------------------------------------------------- Bezahlen am Tisch
// Nur die Cloudflare-Funktion darf diese Aufrufe machen; sie kennt den geheimen Schlüssel.
const geheim = async (fn, args = {}) => (await fetch(`${s.basis}/rest/v1/rpc/${fn}`,
  { method: 'POST', headers: { apikey: s.geheim }, body: JSON.stringify(args) })).json();
// Legt einen frischen Tisch an und bestellt darauf; gibt Tisch und Bestellung zurück
const tischMitBestellung = async (name, positionen) => {
  assert.equal((await rpc('theke_tisch_anlegen', { p_key: K, p_name: name, p_bereich: 'Bezahlen' })).ok, true);
  const tisch = (await rpc('theke_tische', { p_key: K })).tische.find(x => x.name === name && x.bereich === 'Bezahlen');
  const b = await rpc('bestellung_aufgeben', { p_code: tisch.code, p_positionen: positionen });
  assert.equal(b.ok, true);
  return { tisch, b };
};

test('Bezahlen im Handy: den Betrag rechnet die Datenbank, nicht das Handy', async () => {
  const { tisch, b } = await tischMitBestellung('Z1', [
    { name: 'Cappuccino', menge: 2, extras: [{ name: 'Extra Espresso Shot' }] },
    { name: 'Espresso', menge: 1, extras: [] }]);
  const offen = (390 + 150) * 2 + 290;
  assert.equal(b.summe_cent, offen);

  const z = await geheim('zahlung_start', { p_code: tisch.code, p_trinkgeld_cent: 100 });
  assert.equal(z.ok, true);
  assert.equal(z.betrag_cent, offen, 'die offene Summe kommt aus der Datenbank');
  assert.equal(z.gesamt_cent, offen + 100);
  // Solange SumUp nicht bestätigt hat, ist nichts bezahlt
  let th = await rpc('theke_bestellungen', { p_key: K });
  assert.equal(th.bestellungen.find(x => x.id === b.id).bezahlt_at, null);
  // Kein zweiter Versuch am selben Tisch, solange der erste läuft
  assert.equal((await geheim('zahlung_start', { p_code: tisch.code })).fehler, 'laeuft');
  assert.equal((await geheim('zahlung_checkout', { p_id: z.id, p_checkout_id: 'co_1', p_client_transaction_id: 'ct_1' })).ok, true);

  const gebucht = await geheim('zahlung_bestaetigt', { p_id: z.id, p_transaction_id: 'TX-1' });
  assert.equal(gebucht.ok, true);
  assert.equal(gebucht.abrechnung.summe_cent, offen);
  assert.equal(gebucht.abrechnung.rest, false);
  th = await rpc('theke_bestellungen', { p_key: K });
  const nach = th.bestellungen.find(x => x.id === b.id);
  assert.ok(nach.bezahlt_at, 'die Bestellung ist jetzt bezahlt');
  assert.equal(nach.zahlart, 'handy');
  assert.equal(th.tische_offen.includes(tisch.id), false, 'der Tisch ist wieder frei');
  // Zweimal bestätigt (Rückmeldung und Nachfrage) bucht nicht doppelt
  assert.deepEqual(await geheim('zahlung_bestaetigt', { p_id: z.id }), { ok: true, schon_gebucht: true });
  // Nichts mehr offen: eine neue Zahlung gibt es nicht
  assert.equal((await geheim('zahlung_start', { p_code: tisch.code })).fehler, 'nichts');
  // Das Handy darf nur den Stand seiner eigenen Zahlung sehen
  assert.deepEqual(await rpc('zahlung_stand', { p_id: z.id }), { ok: true, status: 'bezahlt', gesamt_cent: offen + 100 });
  assert.deepEqual(await rpc('zahlung_stand', { p_id: '00000000-0000-0000-0000-000000000000' }), { ok: false });
});

test('Abgebrochene Zahlung: die Rechnung bleibt offen und wird bar kassiert', async () => {
  const { tisch, b } = await tischMitBestellung('Z2', [{ name: 'Flat White', menge: 1, extras: [] }]);
  const z = await geheim('zahlung_start', { p_code: tisch.code });
  assert.equal(z.betrag_cent, 530);
  assert.equal((await geheim('zahlung_fehlgeschlagen', { p_id: z.id, p_grund: 'abgebrochen' })).ok, true);
  assert.equal((await rpc('zahlung_stand', { p_id: z.id })).status, 'fehlgeschlagen');
  let th = await rpc('theke_bestellungen', { p_key: K });
  assert.equal(th.bestellungen.find(x => x.id === b.id).bezahlt_at, null, 'nicht bezahlt');
  // Eine abgebrochene Zahlung blockiert den nächsten Versuch nicht
  assert.equal((await geheim('zahlung_start', { p_code: tisch.code })).ok, true);
  // An der Theke bar kassiert
  const bar = await rpc('theke_bezahlt', { p_key: K, p_tisch: tisch.id });
  assert.equal(bar.summe_cent, 530);
  th = await rpc('theke_bestellungen', { p_key: K });
  assert.equal(th.bestellungen.find(x => x.id === b.id).zahlart, 'bar');
  // Die offene Handy-Zahlung ist damit hinfällig
  assert.equal((await rpc('zahlung_stand', { p_id: z.id })).status, 'fehlgeschlagen');
});

test('Tisch frei: Gäste sind weg, die Rechnung bleibt als offen stehen', async () => {
  const { tisch, b } = await tischMitBestellung('Z3', [{ name: 'Iced Latte', menge: 1, extras: [] }]);
  assert.equal((await rpc('theke_status', { p_key: K, p_id: b.id, p_status: 'angenommen' })).ok, true);
  let th = await rpc('theke_bestellungen', { p_key: K });
  assert.equal(th.tische_offen.includes(tisch.id), true);
  assert.equal((await rpc('theke_tisch_frei', { p_key: K, p_tisch: tisch.id })).ok, true);
  th = await rpc('theke_bestellungen', { p_key: K });
  const nach = th.bestellungen.find(x => x.id === b.id);
  assert.equal(nach.zahlart, 'offen', 'niemand behauptet, Geld bekommen zu haben');
  assert.ok(nach.bezahlt_at);
  assert.equal(th.tische_offen.includes(tisch.id), false, 'der Tisch ist wieder frei');
});

test('Trinkgeld ist höchstens so hoch wie die Rechnung', async () => {
  const { tisch } = await tischMitBestellung('Z4', [{ name: 'Espresso', menge: 1, extras: [] }]);
  const z = await geheim('zahlung_start', { p_code: tisch.code, p_trinkgeld_cent: 99999 });
  assert.equal(z.betrag_cent, 290);
  assert.equal(z.trinkgeld_cent, 290);
  assert.equal(z.gesamt_cent, 580);
  // Unsinnige Eingaben werden nicht negativ
  await geheim('zahlung_fehlgeschlagen', { p_id: z.id });
  const z2 = await geheim('zahlung_start', { p_code: tisch.code, p_trinkgeld_cent: -500 });
  assert.equal(z2.trinkgeld_cent, 0);
  await geheim('zahlung_fehlgeschlagen', { p_id: z2.id });
  await rpc('theke_bezahlt', { p_key: K, p_tisch: tisch.id });
});

test('Bezahlen: die Aufrufe von SumUp sind von außen nicht erreichbar', async () => {
  for (const fn of ['zahlung_start', 'zahlung_checkout', 'zahlung_bestaetigt', 'zahlung_fehlgeschlagen']) {
    const res = await fetch(`${s.basis}/rest/v1/rpc/${fn}`, { method: 'POST', body: '{}' });
    assert.equal(res.status, 404, fn + ' darf der Browser nicht aufrufen können');
  }
  assert.equal((await rpc('theke_bezahlt', { p_key: 'falsch', p_tisch: 1 })).fehler, 'key');
  assert.equal((await rpc('theke_tisch_frei', { p_key: 'falsch', p_tisch: 1 })).fehler, 'key');
  assert.equal((await rpc('theke_bezahlt', { p_key: K, p_tisch: 1, p_zahlart: 'handy' })).fehler, 'ungueltig');
});

test('Getrennt zahlen: nur ausgewählte Stück werden abgerechnet', async () => {
  const { tisch, b } = await tischMitBestellung('Z5', [{ name: 'Espresso', menge: 3, extras: [] }]);
  const teil = await rpc('theke_bezahlt', { p_key: K, p_tisch: tisch.id, p_auswahl: [{ id: b.id, pos: 0, menge: 1 }] });
  assert.equal(teil.summe_cent, 290);
  assert.equal(teil.rest, true);
  // Der Rest steht noch offen und kann im Handy bezahlt werden
  const z = await geheim('zahlung_start', { p_code: tisch.code });
  assert.equal(z.betrag_cent, 580);
  assert.equal((await geheim('zahlung_bestaetigt', { p_id: z.id })).ok, true);
  const th = await rpc('theke_bestellungen', { p_key: K });
  assert.equal(th.bestellungen.find(x => x.id === b.id).zahlart, 'handy');
});

// ---------------------------------------------------------------- Der ganze Weg bis SumUp und zurück
// Der Testserver bringt ein nachgestelltes SumUp mit: dieselben Adressen, dieselbe Rückmeldung.
const api = async (pfad, daten) => (await fetch(`${s.basis}/api/zahlung/${pfad}`,
  { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(daten) })).json();
// So, als würde der Gast auf der Seite von SumUp auf "Bezahlen" oder "Abbrechen" tippen
const beiSumUp = async (checkoutId, wie) => (await fetch(`${s.basis}/test-sumup/entscheiden`,
  { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: checkoutId, wie }) })).json();
const checkoutAus = url => new URL(url).searchParams.get('id');

test('Gast sieht die Rechnung seines Tisches, nicht die der anderen', async () => {
  const { tisch, b } = await tischMitBestellung('Z6', [
    { name: 'Cappuccino', menge: 2, extras: [{ name: 'Extra Espresso Shot' }] },
    { name: 'Espresso', menge: 1, extras: [] }]);
  const r = await rpc('tisch_rechnung', { p_code: tisch.code });
  assert.equal(r.ok, true);
  assert.equal(r.tisch, 'Z6');
  assert.equal(r.summe_cent, b.summe_cent);
  assert.deepEqual(r.posten.map(p => [p.menge, p.name, p.preis_cent]), [[2, 'Cappuccino', 390 + 150], [1, 'Espresso', 290]]);
  assert.equal(r.zahlen_gewuenscht, false);
  assert.deepEqual(await rpc('tisch_rechnung', { p_code: 'gibtsnicht' }), { ok: false, fehler: 'tisch' });
  // Bezahlte Posten stehen nicht mehr drin
  await rpc('theke_bezahlt', { p_key: K, p_tisch: tisch.id, p_auswahl: [{ id: b.id, pos: 1, menge: 1 }] });
  const r2 = await rpc('tisch_rechnung', { p_code: tisch.code });
  assert.equal(r2.summe_cent, (390 + 150) * 2);
  assert.deepEqual(r2.posten.map(p => p.name), ['Cappuccino']);
  await rpc('theke_bezahlt', { p_key: K, p_tisch: tisch.id });
});

test('Der ganze Weg: bezahlen im Handy, ohne dass jemand an der Theke tippt', async () => {
  const { tisch, b } = await tischMitBestellung('Z7', [{ name: 'Flat White', menge: 2, extras: [] }]);
  assert.equal((await rpc('theke_status', { p_key: K, p_id: b.id, p_status: 'serviert' })).ok, true);
  const offen = 2 * 530;

  const start = await api('start', { code: tisch.code, trinkgeld_cent: 100 });
  assert.equal(start.ok, true);
  assert.equal(start.betrag_cent, offen);
  assert.equal(start.gesamt_cent, offen + 100);
  // Der Betrag, der zu SumUp geht, kommt aus der Datenbank und steht in Euro dort
  const checkoutId = checkoutAus(start.url);
  assert.equal(s.checkouts.get(checkoutId).amount, 11.6);
  assert.equal(s.checkouts.get(checkoutId).checkout_reference, start.id);

  // Solange der Gast nicht bezahlt hat, ist nichts bezahlt - auch wenn jemand die Rückkehr-Adresse aufruft
  assert.deepEqual(await api('stand', { id: start.id }), { ok: true, status: 'offen', gesamt_cent: offen + 100 });
  let th = await rpc('theke_bestellungen', { p_key: K });
  assert.equal(th.bestellungen.find(x => x.id === b.id).bezahlt_at, null);

  // Der Gast bezahlt. SumUp meldet sich von selbst bei /api/zahlung/meldung.
  await beiSumUp(checkoutId, 'bezahlt');
  th = await rpc('theke_bestellungen', { p_key: K });
  const nach = th.bestellungen.find(x => x.id === b.id);
  assert.ok(nach.bezahlt_at, 'der Tisch ist bezahlt, ohne dass die Theke etwas getan hat');
  assert.equal(nach.zahlart, 'handy');
  assert.equal(th.tische_offen.includes(tisch.id), false);
  assert.equal((await api('stand', { id: start.id })).status, 'bezahlt');
  // Die Kennung für eine spätere Erstattung ist gemerkt
  const z = (await s.db.query('select transaction_id, status from zahlungen where id = $1', [start.id])).rows[0];
  assert.equal(z.status, 'bezahlt');
  assert.equal(z.transaction_id, 'TX-' + checkoutId.slice(0, 8));
});

test('Abgebrochen bei SumUp: die Rechnung bleibt offen, ein neuer Versuch geht', async () => {
  const { tisch, b } = await tischMitBestellung('Z8', [{ name: 'Espresso', menge: 1, extras: [] }]);
  const erster = await api('start', { code: tisch.code });
  await beiSumUp(checkoutAus(erster.url), 'abbruch');
  assert.equal((await api('stand', { id: erster.id })).status, 'fehlgeschlagen');
  let th = await rpc('theke_bestellungen', { p_key: K });
  assert.equal(th.bestellungen.find(x => x.id === b.id).bezahlt_at, null, 'nichts bezahlt');

  const zweiter = await api('start', { code: tisch.code });
  assert.equal(zweiter.ok, true);
  await beiSumUp(checkoutAus(zweiter.url), 'bezahlt');
  th = await rpc('theke_bestellungen', { p_key: K });
  assert.equal(th.bestellungen.find(x => x.id === b.id).zahlart, 'handy');
});

test('Zahlen, was gar nicht offen ist, geht nicht', async () => {
  const { tisch } = await tischMitBestellung('Z9', [{ name: 'Espresso', menge: 1, extras: [] }]);
  await rpc('theke_bezahlt', { p_key: K, p_tisch: tisch.id });
  assert.deepEqual(await api('start', { code: tisch.code }), { ok: false, fehler: 'nichts' });
  assert.deepEqual(await api('start', { code: 'gibtsnicht' }), { ok: false, fehler: 'tisch' });
  assert.deepEqual(await api('start', {}), { ok: false, fehler: 'tisch' });
  assert.deepEqual(await api('stand', { id: 'unsinn' }), { ok: false, fehler: 'unbekannt' });
  assert.deepEqual(await api('stand', { id: '00000000-0000-0000-0000-000000000000' }), { ok: false, fehler: 'unbekannt' });
});

test('Die Meldung von SumUp wird nicht einfach geglaubt', async () => {
  const { tisch, b } = await tischMitBestellung('Z10', [{ name: 'Espresso', menge: 2, extras: [] }]);
  const start = await api('start', { code: tisch.code });
  const checkoutId = checkoutAus(start.url);
  // Jemand schickt die Meldung, obwohl nichts bezahlt wurde: Wir fragen SumUp und buchen nicht.
  const res = await fetch(`${s.basis}/api/zahlung/meldung`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ event_type: 'CHECKOUT_STATUS_CHANGED', id: checkoutId }) });
  assert.equal(res.status, 200);
  let th = await rpc('theke_bestellungen', { p_key: K });
  assert.equal(th.bestellungen.find(x => x.id === b.id).bezahlt_at, null);

  // Erst wenn SumUp selbst sagt, dass bezahlt wurde, wird gebucht - auch bei doppelter Meldung
  await beiSumUp(checkoutId, 'bezahlt');
  await fetch(`${s.basis}/api/zahlung/meldung`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ event_type: 'CHECKOUT_STATUS_CHANGED', id: checkoutId }) });
  th = await rpc('theke_bestellungen', { p_key: K });
  assert.equal(th.bestellungen.filter(x => x.id === b.id && x.zahlart === 'handy').length, 1);
  const anzahl = (await s.db.query("select count(*)::int as n from zahlungen where id = $1 and status = 'bezahlt'", [start.id])).rows[0].n;
  assert.equal(anzahl, 1, 'die Zahlung steht genau einmal auf bezahlt');
});

test('Chef: Trinkgeldsätze einstellen, der Gast bekommt sie zu sehen', async () => {
  const e = await rpc('theke_einstellungen', { p_key: K });
  assert.equal(e.trinkgeld_an, true);
  assert.deepEqual(e.trinkgeld_saetze, [5, 10, 15]);
  assert.equal((await rpc('theke_trinkgeld', { p_key: K, p_an: true, p_saetze: [7, 12, 99, 20] })).ok, true);
  const e2 = await rpc('theke_einstellungen', { p_key: K });
  assert.deepEqual(e2.trinkgeld_saetze, [7, 12, 20], 'höchstens drei Sätze, 99 Prozent fliegt raus');
  assert.equal((await rpc('theke_trinkgeld', { p_key: K, p_an: true, p_saetze: [0, 80] })).fehler, 'saetze');
  // Das Handy des Gastes liest die Sätze aus tisch_info
  const jetzt = (await s.db.query('select laden_code from einstellungen')).rows[0].laden_code;
  const info = await rpc('tisch_info', { p_code: jetzt });
  assert.deepEqual(info.trinkgeld, { an: true, saetze: [7, 12, 20] });
  assert.equal((await rpc('theke_trinkgeld', { p_key: K, p_an: false })).ok, true);
  assert.equal((await rpc('tisch_info', { p_code: jetzt })).trinkgeld.an, false);
  assert.equal((await rpc('theke_trinkgeld', { p_key: 'falsch', p_an: true })).ok, false);
  await rpc('theke_trinkgeld', { p_key: K, p_an: true, p_saetze: [5, 10, 15] });
});

test('Chef: Tagesübersicht nach Zahlart und Erstattung', async () => {
  const { tisch, b } = await tischMitBestellung('Z11', [{ name: 'Espresso', menge: 2, extras: [] }]);
  const vorher = await rpc('theke_tag', { p_key: K });
  const start = await api('start', { code: tisch.code, trinkgeld_cent: 100 });
  await beiSumUp(checkoutAus(start.url), 'bezahlt');
  const tag = await rpc('theke_tag', { p_key: K });
  assert.equal(tag.zahlung.handy_cent, vorher.zahlung.handy_cent + 2 * 290);
  assert.equal(tag.zahlung.trinkgeld_cent, vorher.zahlung.trinkgeld_cent + 100);

  const liste = await rpc('theke_zahlungen', { p_key: K });
  const z = liste.zahlungen.find(x => x.id === start.id);
  assert.equal(z.status, 'bezahlt');
  assert.equal(z.gesamt_cent, 2 * 290 + 100);
  assert.equal(z.tisch, 'Z11');

  // Erstatten geht nur mit dem Chef-Schlüssel
  assert.deepEqual(await api('erstatten', { key: 'falsch', id: start.id }), { ok: false, fehler: 'key' });
  assert.deepEqual(await api('erstatten', { key: K, id: start.id, betrag_cent: 200 }), { ok: true, betrag_cent: 200 });
  const nach = (await rpc('theke_zahlungen', { p_key: K })).zahlungen.find(x => x.id === start.id);
  assert.equal(nach.erstattet_cent, 200);
  // Der Rest geht auch noch zurück, aber kein Cent mehr als bezahlt wurde
  assert.deepEqual(await api('erstatten', { key: K, id: start.id, betrag_cent: 99999 }), { ok: true, betrag_cent: 2 * 290 + 100 - 200 });
  assert.deepEqual(await api('erstatten', { key: K, id: start.id }), { ok: false, fehler: 'nichts' });
  assert.equal((await rpc('theke_tag', { p_key: K })).zahlung.erstattet_cent, vorher.zahlung.erstattet_cent + 2 * 290 + 100);
  // Die Bestellung bleibt bezahlt: Was zurückgeht, entscheidet der Chef, nicht die Theke
  const th = await rpc('theke_bestellungen', { p_key: K });
  assert.equal(th.bestellungen.find(x => x.id === b.id).zahlart, 'handy');
});
