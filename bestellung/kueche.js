// Die Küche: ein eigenes iPad, das nur das Essen zeigt.
//
// Hier erscheint jede Bestellung mit Essen, sobald die Theke sie angenommen hat (Getränke macht die Theke selbst).
// Ist das Essen fertig, tippt die Küche auf "Fertig". Die Theke bekommt dann einen Ton und sieht
// "Essen fertig, bitte bringen" beim Tisch.
// Zugang mit demselben Schlüssel oder Passwort wie die Theke. Die Seite fragt alle 3 Sekunden nach dem Stand.
(() => {
  const $ = id => document.getElementById(id);
  function h(tag, props = {}, ...kinder) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === 'class') n.className = v;
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
      else n.setAttribute(k, v === true ? '' : v);
    }
    n.append(...kinder.flat().filter(k => k != null && k !== false));
    return n;
  }

  // ------------------------------------------------------------ Schlüssel (derselbe wie an der Theke)
  const MERK = 'nanni:theke-key';
  const ausLink = new URLSearchParams(location.hash.slice(1)).get('k');
  if (ausLink) {
    try { localStorage.setItem(MERK, ausLink); } catch { /* privater Modus */ }
    history.replaceState(null, '', location.pathname);
  }
  let KEY = ausLink;
  try { KEY = KEY || localStorage.getItem(MERK); } catch { /* privater Modus */ }

  function torZeigen(fehler) {
    $('tor').hidden = false;
    $('tor-feld').hidden = !!KEY;
    $('tor-text').textContent = KEY
      ? 'Hier kommt das Essen an, das die Theke angenommen hat. Tippt auf Starten, dann meldet sich das Gerät bei neuem Essen mit einem Ton und der Bildschirm bleibt an.'
      : 'Gebt einmal den Theken-Schlüssel oder das Theken-Passwort ein. Danach merkt sich dieses Gerät den Zugang.';
    $('tor-fehler').textContent = fehler || ''; $('tor-fehler').hidden = !fehler;
  }
  if (!window.NANNI) { torZeigen('Die Verbindung zur Datenbank ist noch nicht eingerichtet.'); $('tor-knopf').hidden = true; $('tor-feld').hidden = true; return; }
  torZeigen();

  $('tor-form').addEventListener('submit', async ev => {
    ev.preventDefault();
    tonAn();
    const probe = KEY || $('tor-key').value.trim();
    if (!probe) return;
    $('tor-knopf').disabled = true;
    try {
      const antwort = await NANNI.rpc('theke_bestellungen', { p_key: probe });
      if (!antwort.ok && antwort.fehler === 'gesperrt') {
        torZeigen('Zu viele falsche Versuche. Die Anmeldung ist für 15 Minuten gesperrt.');
      } else if (!antwort.ok) {
        KEY = null; try { localStorage.removeItem(MERK); } catch { /* egal */ }
        torZeigen('Dieser Schlüssel stimmt nicht.');
      } else {
        KEY = probe; try { localStorage.setItem(MERK, KEY); } catch { /* egal */ }
        $('tor-key').value = '';
        $('tor').hidden = true;
        gong(); wachBleiben(); uebernehmen(antwort); abfragen();
      }
    } catch { torZeigen('Keine Verbindung. Prüft das WLAN und versucht es noch einmal.'); }
    $('tor-knopf').disabled = false;
  });

  // ------------------------------------------------------------ Ton und Bildschirm (wie an der Theke)
  function tonDatei(noten) {
    const rate = 22050, laenge = 1.5, daten = new Int16Array(rate * laenge);
    for (const [hz, ab] of noten) {
      for (let i = 0; i < rate * .6; i++) {
        const t = i / rate, ort = Math.floor(ab * rate) + i;
        if (ort >= daten.length) break;
        const huelle = Math.min(1, t / .01) * Math.exp(-t * 7);
        daten[ort] += Math.sin(2 * Math.PI * hz * t) * huelle * 14000;
      }
    }
    const kopf = new DataView(new ArrayBuffer(44)), text = (ab, s) => [...s].forEach((c, i) => kopf.setUint8(ab + i, c.charCodeAt(0)));
    text(0, 'RIFF'); kopf.setUint32(4, 36 + daten.byteLength, true); text(8, 'WAVEfmt ');
    kopf.setUint32(16, 16, true); kopf.setUint16(20, 1, true); kopf.setUint16(22, 1, true);
    kopf.setUint32(24, rate, true); kopf.setUint32(28, rate * 2, true); kopf.setUint16(32, 2, true); kopf.setUint16(34, 16, true);
    text(36, 'data'); kopf.setUint32(40, daten.byteLength, true);
    return URL.createObjectURL(new Blob([kopf, daten], { type: 'audio/wav' }));
  }
  const ton = new Audio(tonDatei([[880, 0], [1175, .18], [880, .7], [1175, .88]]));
  ton.preload = 'auto';
  function tonAn() { ton.muted = true; ton.play().then(() => { ton.pause(); ton.currentTime = 0; ton.muted = false; }).catch(() => { ton.muted = false; }); }
  function gong() { ton.muted = false; ton.currentTime = 0; ton.play().catch(() => { /* noch nicht freigeschaltet */ }); }
  async function wachBleiben() { try { await navigator.wakeLock?.request('screen'); } catch { /* nicht unterstützt */ } }
  document.addEventListener('visibilitychange', () => { if (!document.hidden && KEY && $('tor').hidden) { wachBleiben(); abfragen(); } });
  $('ton-test').addEventListener('click', gong);

  // ------------------------------------------------------------ Zustand
  let bestellungen = [], uhrFehler = 0, ersterAbruf = true, fehlversuche = 0;
  const gesehen = new Set();
  const essen = b => b.positionen.filter(p => !p.getraenk);
  // Zu kochen: angenommen, mit Essen, das noch nicht serviert und noch nicht fertig gemeldet ist
  const zuKochen = () => bestellungen.filter(b => b.status === 'angenommen' && !b.kueche_fertig_at && essen(b).some(p => !p.serviert));
  const minuten = b => Math.max(0, Math.floor((Date.now() + uhrFehler - new Date(b.created_at)) / 60e3));
  const uhr = t => new Date(t).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' }) + ' Uhr';

  function uebernehmen(antwort) {
    uhrFehler = new Date(antwort.jetzt) - Date.now();
    bestellungen = antwort.bestellungen;
    const offen = zuKochen();
    const frisch = offen.filter(b => !gesehen.has(b.id));
    offen.forEach(b => gesehen.add(b.id));
    if (frisch.length && !ersterAbruf) {
      gong();
      melden(frisch.length > 1 ? frisch.length + ' neue Bestellungen' : 'Neue Bestellung', [...new Set(frisch.map(b => 'Tisch ' + b.tisch))].join(', '));
    }
    ersterAbruf = false;
    zeichnen();
  }

  let wecker = null, unterwegs = false;
  async function abfragen() {
    clearTimeout(wecker);
    if (unterwegs || !KEY) return;
    unterwegs = true;
    try {
      const antwort = await NANNI.rpc('theke_bestellungen', { p_key: KEY });
      if (!antwort.ok && antwort.fehler === 'gesperrt') { unterwegs = false; netz(false); wecker = setTimeout(abfragen, 15000); return; }
      if (!antwort.ok) { unterwegs = false; KEY = null; try { localStorage.removeItem(MERK); } catch { /* egal */ } return torZeigen('Der Schlüssel gilt nicht mehr. Gebt bitte den aktuellen ein.'); }
      fehlversuche = 0; netz(true);
      uebernehmen(antwort);
    } catch { if (++fehlversuche >= 2) netz(false); }
    unterwegs = false;
    wecker = setTimeout(abfragen, 3000);
  }

  async function fertigMelden(b, fertig) {
    b.kueche_fertig_at = fertig ? new Date(Date.now() + uhrFehler).toISOString() : null;
    zeichnen();   // sofort zeigen, nicht auf die Datenbank warten
    try { await NANNI.rpc('kueche_fertig', { p_key: KEY, p_id: b.id, p_fertig: fertig }); } catch { netz(false); }
    abfragen();
  }

  // ------------------------------------------------------------ Anzeige
  function netz(ok) {
    $('netz').classList.toggle('aus', !ok);
    $('netz').lastElementChild.textContent = ok ? 'Verbunden' : 'Keine Verbindung';
    $('band-netz').hidden = ok;
  }
  let meldungWeg = null;
  function melden(titel, text) {
    const m = $('meldung');
    m.replaceChildren(h('b', {}, titel), ' · ' + text);
    m.hidden = false;
    clearTimeout(meldungWeg); meldungWeg = setTimeout(() => { m.hidden = true; }, 8000);
  }
  $('meldung').addEventListener('click', () => { $('meldung').hidden = true; });

  const posten = p => h('li', {},
    h('span', { class: 'menge' }, p.menge + ' ×'),
    h('span', { class: 'name' }, p.name,
      p.extras.length > 0 && h('span', { class: 'extra' }, '+ ' + p.extras.map(x => x.name).join(', ')),
      p.notiz && h('span', { class: 'wunsch' }, p.notiz)));

  function kochKarte(b) {
    const m = minuten(b);
    return h('article', { class: 'karte' + (m >= 15 ? ' spaet' : '') },
      h('div', { class: 'karte-kopf' },
        h('b', {}, 'Tisch ' + b.tisch),
        h('span', { class: 'ort' }, b.bereich && h('span', { class: /drau/i.test(b.bereich) && 'aussen' }, b.bereich)),
        h('time', {}, m < 1 ? 'gerade eben' : 'vor ' + m + ' Min')),
      h('ul', { class: 'posten' }, essen(b).filter(p => !p.serviert).map(posten)),
      h('div', { class: 'fuss' }, h('span', {}, 'Nr. ' + b.nr), h('span', {}, 'bestellt ' + uhr(b.created_at))),
      h('div', { class: 'knoepfe' }, h('button', { type: 'button', onclick: () => fertigMelden(b, true) }, 'Fertig')));
  }

  function fertigKarte(b) {
    return h('article', { class: 'karte' },
      h('div', { class: 'karte-kopf' }, h('b', {}, 'Tisch ' + b.tisch), h('span', { class: 'ort' }), h('time', {}, uhr(b.kueche_fertig_at))),
      h('ul', { class: 'posten' }, essen(b).map(posten)),
      b.status === 'angenommen' && h('div', { class: 'knoepfe' },
        h('button', { type: 'button', class: 'zweit', onclick: () => fertigMelden(b, false) }, 'Doch nicht fertig')));
  }

  function zeichnen() {
    const offen = zuKochen();
    $('anzahl').textContent = offen.length;
    $('anzahl').parentElement.parentElement.classList.toggle('voll', offen.length > 0);
    $('kochen').replaceChildren(...(offen.length ? offen.map(kochKarte) : [h('p', { class: 'leer' }, 'Gerade nichts zu kochen.')]));
    const fertig = bestellungen.filter(b => b.kueche_fertig_at && essen(b).length)
      .sort((a, b) => new Date(b.kueche_fertig_at) - new Date(a.kueche_fertig_at)).slice(0, 12);
    $('fertig').replaceChildren(...(fertig.length ? fertig.map(fertigKarte) : [h('p', { class: 'leer' }, 'Heute noch nichts fertig gemeldet.')]));
    document.title = (offen.length ? '(' + offen.length + ') ' : '') + 'Küche – NANNI';
  }

  zeichnen();
  setInterval(() => { if ($('tor').hidden) zeichnen(); }, 30e3);   // "vor x Min" aktuell halten
})();
