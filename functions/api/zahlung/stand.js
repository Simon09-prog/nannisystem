// Bezahlen am Tisch, Schritt 2: "Ist das Geld da?"
//
// Läuft bei Cloudflare (Pages Functions) unter POST /api/zahlung/stand.
// Das Handy des Gastes fragt hier nach, nachdem es von SumUp zurückkommt, und die Theke fragt
// hin und wieder für Zahlungen nach, die noch offen stehen.
//
// Wichtig: Dass der Browser von der Bezahlseite zurückkommt, beweist gar nichts - die Adresse
// könnte jeder aufrufen. Gebucht wird nur, was SumUp selbst auf Nachfrage bestätigt.

import { antwort, datenbank, sumup } from './start.js';

// Fragt SumUp nach dem Stand eines Checkouts und bucht das Ergebnis in die Datenbank.
// Gibt den Stand zurück, wie er danach in unserer Datenbank steht.
export async function abgleichen(env, checkoutId) {
  const res = await sumup(env, 'GET', '/v0.1/checkouts/' + encodeURIComponent(checkoutId));
  if (!res.ok || !res.daten) return { ok: false, fehler: 'anbieter' };
  const c = res.daten;
  const zahlungId = c.checkout_reference;
  if (!zahlungId) return { ok: false, fehler: 'unbekannt' };

  if (c.status === 'PAID') {
    // Die Transaktions-Kennung wird später für eine Erstattung gebraucht
    const txn = (Array.isArray(c.transactions) && c.transactions.length && c.transactions[0].id) || c.transaction_id || null;
    const gebucht = await datenbank(env, 'zahlung_bestaetigt', { p_id: zahlungId, p_transaction_id: txn });
    return { ok: true, status: 'bezahlt', schon_gebucht: !!(gebucht && gebucht.schon_gebucht) };
  }
  if (c.status === 'FAILED' || c.status === 'EXPIRED') {
    await datenbank(env, 'zahlung_fehlgeschlagen', { p_id: zahlungId, p_grund: c.status.toLowerCase() });
    return { ok: true, status: 'fehlgeschlagen' };
  }
  return { ok: true, status: 'laeuft' };   // PENDING: der Gast ist noch dabei
}

export async function onRequestPost({ request, env }) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SECRET_KEY || !env.SUMUP_API_KEY) {
    return antwort({ ok: false, fehler: 'nicht_eingerichtet' });
  }
  let eingabe = {};
  try { eingabe = await request.json(); } catch { /* leeres Objekt */ }
  const id = String(eingabe.id || '');
  if (!/^[0-9a-f-]{36}$/i.test(id)) return antwort({ ok: false, fehler: 'unbekannt' });

  let z;
  try { z = await datenbank(env, 'zahlung_ansehen', { p_id: id }); } catch { return antwort({ ok: false, fehler: 'datenbank' }); }
  if (!z || !z.ok) return antwort({ ok: false, fehler: 'unbekannt' });

  // Schon entschieden: dann steht es in unserer Datenbank und SumUp muss nicht gefragt werden
  if (z.status !== 'offen') return antwort({ ok: true, status: z.status, gesamt_cent: z.gesamt_cent });

  if (!z.checkout_id) return antwort({ ok: true, status: 'offen', gesamt_cent: z.gesamt_cent });
  let stand;
  try { stand = await abgleichen(env, z.checkout_id); } catch { return antwort({ ok: false, fehler: 'anbieter' }); }
  if (!stand.ok) return antwort({ ok: false, fehler: stand.fehler });
  return antwort({ ok: true, status: stand.status === 'laeuft' ? 'offen' : stand.status, gesamt_cent: z.gesamt_cent });
}
