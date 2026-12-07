// "Passwort vergessen?" im Chef-Bereich: schickt einen Link zum Zurücksetzen an die hinterlegte Chef-E-Mail.
//
// Läuft bei Cloudflare (Pages Functions) unter POST /api/passwort-vergessen.
// Der Browser schickt nichts mit und bekommt den Code nie zu sehen. Nur diese Funktion kennt den geheimen
// Supabase-Schlüssel und darf damit reset_anfordern() aufrufen; der Code geht ausschließlich per E-Mail raus.
//
// Einstellungen bei Cloudflare (Pages > Settings > Variables and Secrets):
//   SUPABASE_URL         z. B. https://kpgabhgmstwbackbilcu.supabase.co
//   SUPABASE_SECRET_KEY  geheimer Schlüssel aus Supabase (Project Settings > API Keys, "sb_secret_…")  -> als Secret
//   RESEND_API_KEY       Schlüssel von resend.com                                                     -> als Secret
//   MAIL_FROM            Absender, z. B. "NANNI Einstellungen <passwort@nannicoffeebar.de>" (Domain bei Resend bestätigt)
//   LADEN_NAME           z. B. "NANNI Coffee & Bar" (erscheint in der E-Mail)
//
// Auf dem eigenen Rechner (npm start) gibt der Testserver statt RESEND_API_KEY eine Funktion PROTOKOLL mit:
// Dann wird keine E-Mail verschickt, sondern der Link nur im Testserver angezeigt.

const antwort = (daten, status = 200) => new Response(JSON.stringify(daten), {
  status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }
});

// s-freiwald@gmx.de -> s•••@gmx.de (so sieht man, wohin der Link ging, ohne die ganze Adresse zu verraten)
export function verdecken(email) {
  const [name, domain] = String(email).split('@');
  return (name ? name[0] : '') + '•••@' + (domain || '');
}

const escape = s => String(s).replace(/[&<>"]/g, z => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[z]));

export async function onRequestPost({ request, env }) {
  const mitProtokoll = typeof env.PROTOKOLL === 'function';
  if (!env.SUPABASE_URL || !env.SUPABASE_SECRET_KEY || (!env.RESEND_API_KEY && !mitProtokoll) || (!env.MAIL_FROM && !mitProtokoll)) {
    return antwort({ ok: false, fehler: 'nicht_eingerichtet' });
  }

  // Einmal-Code aus der Datenbank holen (nur mit dem geheimen Schlüssel möglich)
  let r;
  try {
    const res = await fetch(env.SUPABASE_URL + '/rest/v1/rpc/reset_anfordern', {
      method: 'POST',
      headers: { 'content-type': 'application/json', apikey: env.SUPABASE_SECRET_KEY, authorization: 'Bearer ' + env.SUPABASE_SECRET_KEY },
      body: '{}'
    });
    if (!res.ok) return antwort({ ok: false, fehler: 'datenbank' });
    r = await res.json();
  } catch { return antwort({ ok: false, fehler: 'datenbank' }); }
  if (!r.ok) return antwort({ ok: false, fehler: r.fehler });

  // Der Code steht hinter dem #: Dieser Teil der Adresse wird nie an einen Server geschickt und landet in keinem Protokoll.
  const link = new URL(request.url).origin + '/verwaltung.html#reset=' + r.code;
  const laden = env.LADEN_NAME || 'eurem Laden';

  if (mitProtokoll) {
    env.PROTOKOLL(link, r.email);
    return antwort({ ok: true, an: verdecken(r.email) });
  }

  const text = `Hallo,

jemand hat für ${laden} "Passwort vergessen" angeklickt. Mit diesem Link legt ihr ein neues Chef-Passwort fest:

${link}

Der Link gilt 30 Minuten und nur einmal.
Wart ihr das nicht? Dann ignoriert diese E-Mail einfach. Euer bisheriges Passwort bleibt gültig.`;
  const html = `<div style="font-family:system-ui,sans-serif;font-size:16px;line-height:1.5;color:#2b2620;max-width:480px">
<p>Hallo,</p>
<p>jemand hat für ${escape(laden)} „Passwort vergessen“ angeklickt. Mit diesem Knopf legt ihr ein neues Chef-Passwort fest:</p>
<p style="margin:24px 0"><a href="${escape(link)}" style="background:#4f6b52;color:#fff;text-decoration:none;padding:12px 20px;border-radius:8px;display:inline-block">Neues Passwort festlegen</a></p>
<p style="color:#6f675d;font-size:14px">Der Link gilt 30 Minuten und nur einmal.<br>Wart ihr das nicht? Dann ignoriert diese E-Mail einfach. Euer bisheriges Passwort bleibt gültig.</p>
</div>`;

  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + env.RESEND_API_KEY },
      body: JSON.stringify({ from: env.MAIL_FROM, to: [r.email], subject: 'Neues Chef-Passwort für ' + laden, text, html })
    });
    if (!res.ok) return antwort({ ok: false, fehler: 'mail' });
  } catch { return antwort({ ok: false, fehler: 'mail' }); }
  return antwort({ ok: true, an: verdecken(r.email) });
}

// Alles außer POST: nicht vorhanden
export const onRequest = () => new Response(null, { status: 405 });
