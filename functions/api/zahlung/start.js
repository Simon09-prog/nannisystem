// Bezahlen am Tisch, Schritt 1: Der Gast tippt im Handy auf "Bezahlen".
//
// Läuft bei Cloudflare (Pages Functions) unter POST /api/zahlung/start.
// Der Browser schickt nur den Code aus seinem Link und den gewünschten Trinkgeldbetrag.
// Wie viel zu zahlen ist, rechnet die Datenbank aus; der Browser wird dabei nie geglaubt.
// Zurück kommt die Adresse der Bezahlseite von SumUp, auf die das Handy dann geht.
//
// Einstellungen bei Cloudflare (Pages > Settings > Variables and Secrets):
//   SUPABASE_URL          z. B. https://kpgabhgmstwbackbilcu.supabase.co
//   SUPABASE_SECRET_KEY   geheimer Schlüssel aus Supabase ("sb_secret_…")        -> als Secret
//   SUMUP_API_KEY         Schlüssel aus dem SumUp-Konto des Cafés ("sup_sk_…")   -> als Secret
//   SUMUP_MERCHANT_CODE   Händlerkennung des Cafés bei SumUp (z. B. "MCXXXXXX")
//   SUMUP_URL             nur zum Testen; sonst leer lassen (dann api.sumup.com)
//
// Das Geld geht direkt auf das SumUp-Konto des Cafés. Wir sehen keine Kartendaten und halten kein Geld.

export const antwort = (daten, status = 200) => new Response(JSON.stringify(daten), {
  status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }
});

// Aufruf in der Datenbank mit dem geheimen Schlüssel (nur dieser darf die Zahlungs-Funktionen)
export async function datenbank(env, funktion, werte) {
  const res = await fetch(env.SUPABASE_URL + '/rest/v1/rpc/' + funktion, {
    method: 'POST',
    headers: { 'content-type': 'application/json', apikey: env.SUPABASE_SECRET_KEY, authorization: 'Bearer ' + env.SUPABASE_SECRET_KEY },
    body: JSON.stringify(werte || {})
  });
  if (!res.ok) throw new Error('datenbank ' + funktion + ' ' + res.status);
  return res.json();
}

// Aufruf bei SumUp
export async function sumup(env, methode, pfad, koerper) {
  const res = await fetch((env.SUMUP_URL || 'https://api.sumup.com') + pfad, {
    method: methode,
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + env.SUMUP_API_KEY },
    body: koerper ? JSON.stringify(koerper) : undefined
  });
  const text = await res.text();
  let daten = null;
  try { daten = text ? JSON.parse(text) : null; } catch { /* keine Antwort in JSON */ }
  return { ok: res.ok, status: res.status, daten };
}

// Cent in Euro, wie SumUp es erwartet: 2560 -> 25.6
export const inEuro = cent => Math.round(cent) / 100;

export async function onRequestPost({ request, env }) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SECRET_KEY || !env.SUMUP_API_KEY || !env.SUMUP_MERCHANT_CODE) {
    return antwort({ ok: false, fehler: 'nicht_eingerichtet' });
  }
  let eingabe = {};
  try { eingabe = await request.json(); } catch { /* leeres Objekt */ }
  const code = String(eingabe.code || '');
  const tisch = eingabe.tisch == null ? null : Number(eingabe.tisch);
  const trinkgeld = Math.max(0, Math.round(Number(eingabe.trinkgeld_cent) || 0));
  if (!code) return antwort({ ok: false, fehler: 'tisch' });

  // 1. Die Datenbank merkt die Zahlung vor und sagt, wie viel offen ist
  let z;
  try {
    z = await datenbank(env, 'zahlung_start', { p_code: code, p_tisch: tisch, p_trinkgeld_cent: trinkgeld });
  } catch { return antwort({ ok: false, fehler: 'datenbank' }); }
  if (!z || !z.ok) return antwort({ ok: false, fehler: (z && z.fehler) || 'datenbank' });

  // 2. Bezahlseite bei SumUp anlegen
  const hier = new URL(request.url).origin;
  const zurueck = hier + '/karte.html?t=' + encodeURIComponent(code) + '&bezahlt=' + z.id;
  let checkout;
  try {
    checkout = await sumup(env, 'POST', '/v0.1/checkouts', {
      checkout_reference: z.id,                       // damit wir die Rückmeldung zuordnen können
      amount: inEuro(z.gesamt_cent),
      currency: 'EUR',
      merchant_code: env.SUMUP_MERCHANT_CODE,
      description: 'Tisch ' + z.tisch + (z.bereich ? ' ' + z.bereich : ''),
      hosted_checkout: { enabled: true },
      redirect_url: zurueck,                          // dorthin geht der Gast nach dem Bezahlen
      return_url: hier + '/api/zahlung/meldung'       // dorthin meldet SumUp jede Änderung
    });
  } catch { checkout = { ok: false }; }

  if (!checkout.ok || !checkout.daten || !checkout.daten.hosted_checkout_url) {
    // Nicht angelegt: Die Zahlung wird wieder verworfen, die Rechnung bleibt offen.
    try { await datenbank(env, 'zahlung_fehlgeschlagen', { p_id: z.id, p_grund: 'checkout ' + (checkout.status || 0) }); } catch { /* egal */ }
    return antwort({ ok: false, fehler: 'anbieter' });
  }

  // 3. Kennungen merken, damit die Rückmeldung später zugeordnet werden kann
  try {
    await datenbank(env, 'zahlung_checkout', { p_id: z.id, p_checkout_id: checkout.daten.id, p_client_transaction_id: null });
  } catch { /* nicht schlimm: die Zuordnung geht auch über checkout_reference */ }

  return antwort({ ok: true, id: z.id, url: checkout.daten.hosted_checkout_url,
    betrag_cent: z.betrag_cent, trinkgeld_cent: z.trinkgeld_cent, gesamt_cent: z.gesamt_cent });
}
