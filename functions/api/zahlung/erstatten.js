// Geld zurückgeben: POST /api/zahlung/erstatten
//
// Nur der Chef kann das: Sein Passwort-Schlüssel geht mit und wird in der Datenbank geprüft,
// bevor wir SumUp überhaupt fragen. Die Kennung der Zahlung bei SumUp bleibt auf dem Server.
// Ohne Betrag wird alles erstattet, sonst der Teilbetrag in Cent.
// Die Gebühr von SumUp kommt bei einer Erstattung nicht zurück.

import { antwort, datenbank, sumup, inEuro } from './start.js';

export async function onRequestPost({ request, env }) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SECRET_KEY || !env.SUMUP_API_KEY) {
    return antwort({ ok: false, fehler: 'nicht_eingerichtet' });
  }
  let eingabe = {};
  try { eingabe = await request.json(); } catch { /* leeres Objekt */ }
  const key = String(eingabe.key || '');
  const id = String(eingabe.id || '');
  const wunsch = eingabe.betrag_cent == null ? null : Math.round(Number(eingabe.betrag_cent));
  if (!key || !/^[0-9a-f-]{36}$/i.test(id)) return antwort({ ok: false, fehler: 'unbekannt' });

  // 1. Darf das sein? Das prüft die Datenbank mit dem Chef-Schlüssel
  let pruefung;
  try {
    pruefung = await datenbank(env, 'zahlung_erstatten_pruefen', { p_key: key, p_id: id, p_betrag_cent: wunsch });
  } catch { return antwort({ ok: false, fehler: 'datenbank' }); }
  if (!pruefung || !pruefung.ok) return antwort({ ok: false, fehler: (pruefung && pruefung.fehler) || 'datenbank' });

  // 2. SumUp zahlt zurück. Ganz oder teilweise, der Betrag in Euro.
  const res = await sumup(env, 'POST', '/v0.1/me/refund/' + encodeURIComponent(pruefung.transaction_id),
    { amount: inEuro(pruefung.betrag_cent) });
  if (!res.ok) return antwort({ ok: false, fehler: 'anbieter', status: res.status });

  // 3. Mitschreiben, damit nichts zweimal zurückgeht
  try { await datenbank(env, 'zahlung_erstattet', { p_id: id, p_betrag_cent: pruefung.betrag_cent }); } catch { /* steht im Protokoll von SumUp */ }
  return antwort({ ok: true, betrag_cent: pruefung.betrag_cent });
}
