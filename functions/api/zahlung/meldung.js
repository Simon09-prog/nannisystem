// Bezahlen am Tisch, Schritt 3: die Meldung von SumUp.
//
// Läuft bei Cloudflare (Pages Functions) unter POST /api/zahlung/meldung. Diese Adresse schicken
// wir SumUp beim Anlegen des Checkouts als "return_url" mit; SumUp meldet sich dort bei jeder
// Änderung. Dadurch ist der Tisch auch dann bezahlt, wenn der Gast sein Handy gleich wegsteckt.
//
// Die Meldung selbst enthält nur: { "event_type": "CHECKOUT_STATUS_CHANGED", "id": "…" }
// Sie ist nicht unterschrieben, also glauben wir ihr nichts: Wir fragen SumUp mit unserem eigenen
// Schlüssel nach, was wirklich los ist, und buchen erst dann. SumUp versucht es erneut (nach 1 und
// 5 und 20 Minuten und nach 2 Stunden), solange wir nicht mit 2xx antworten.

import { abgleichen } from './stand.js';

const fertig = (status = 200) => new Response('', { status, headers: { 'cache-control': 'no-store' } });

export async function onRequestPost({ request, env }) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SECRET_KEY || !env.SUMUP_API_KEY) return fertig(503);
  let meldung = {};
  try { meldung = await request.json(); } catch { /* leeres Objekt */ }

  // Andere Arten von Meldungen ignorieren wir, bestätigen sie aber, damit SumUp aufhört zu fragen
  if (meldung.event_type && meldung.event_type !== 'CHECKOUT_STATUS_CHANGED') return fertig(200);
  const checkoutId = String(meldung.id || '');
  if (!checkoutId) return fertig(200);

  try {
    const stand = await abgleichen(env, checkoutId);
    // Konnten wir nicht nachfragen oder nicht buchen: kein 2xx, dann versucht SumUp es noch einmal
    if (!stand.ok) return fertig(500);
  } catch { return fertig(500); }
  return fertig(200);
}
