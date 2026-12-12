// Die Theke: hier kommen die Bestellungen an und werden angenommen, serviert oder abgelehnt.
//
// Zugang nur mit dem Theken-Schlüssel. Er kommt entweder einmal über den Link (theke.html#k=SCHLÜSSEL)
// oder wird im Feld eingetippt. Danach merkt sich dieses Gerät den Schlüssel.
// Die Seite fragt alle 3 Sekunden die Datenbank nach dem aktuellen Stand.
(() => {
  const $ = id => document.getElementById(id);
  const euro = c => (c / 100).toFixed(2).replace('.', ',') + ' €';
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

  // ------------------------------------------------------------ Schlüssel
  const MERK = 'nanni:theke-key';
  const ausLink = new URLSearchParams(location.hash.slice(1)).get('k');
  if (ausLink) {
    try { localStorage.setItem(MERK, ausLink); } catch { /* privater Modus */ }
    history.replaceState(null, '', location.pathname);   // Schlüssel aus der Adresszeile entfernen
  }
  let KEY = ausLink;
  try { KEY = KEY || localStorage.getItem(MERK); } catch { /* privater Modus */ }

  function torZeigen(fehler) {
    $('tor').hidden = false;
    $('tor-feld').hidden = !!KEY;
    $('tor-text').textContent = KEY
      ? 'Hier kommen die Bestellungen von den Tischen an. Tippt auf Starten, dann meldet sich das Gerät bei jeder neuen Bestellung mit einem Ton und der Bildschirm bleibt an.'
      : 'Gebt einmal den Theken-Schlüssel ein. Danach merkt sich dieses Gerät den Zugang.';
    $('tor-fehler').textContent = fehler || ''; $('tor-fehler').hidden = !fehler;
  }
  if (!window.NANNI) { torZeigen('Die Verbindung zur Datenbank ist noch nicht eingerichtet.'); $('tor-knopf').hidden = true; $('tor-feld').hidden = true; return; }
  torZeigen();

  $('tor-form').addEventListener('submit', async ev => {
    ev.preventDefault();
    tonAn();   // muss direkt im Tipp passieren, sonst erlaubt der Browser später keinen Ton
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

  // ------------------------------------------------------------ Ton und Bildschirm
  // Der Gong wird hier im Browser als kleine Tondatei errechnet, es braucht keine mp3.
  // Er läuft über ein normales <audio>-Element: das klingt auf dem iPad auch dann,
  // wenn das Gerät auf "lautlos" steht (nur die Lautstärke muss aufgedreht sein).
  function tonDatei(noten) {
    const rate = 22050, laenge = 1.5, daten = new Int16Array(rate * laenge);
    for (const [hz, ab] of noten) {
      for (let i = 0; i < rate * .6; i++) {
        const t = i / rate, ort = Math.floor(ab * rate) + i;
        if (ort >= daten.length) break;
        const huelle = Math.min(1, t / .01) * Math.exp(-t * 7);   // schnell an, weich aus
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
  // Zwei verschiedene Töne, damit man sie auseinanderhalten kann:
  // der helle Doppel-Gong für etwas Neues, ein einzelner tiefer Ton als Erinnerung an Wartendes
  const ton = new Audio(tonDatei([[880, 0], [1175, .18], [880, .7], [1175, .88]]));
  const erinnerTon = new Audio(tonDatei([[523, 0], [523, .35]]));
  ton.preload = erinnerTon.preload = 'auto';
  // Browser erlauben Ton erst nach einem Tipp. Darum wird er beim Tipp auf "Starten" einmal freigeschaltet.
  function tonAn() {
    for (const t of [ton, erinnerTon]) { t.muted = true; t.play().then(() => { t.pause(); t.currentTime = 0; t.muted = false; }).catch(() => { t.muted = false; }); }
  }
  function erinnern() { erinnerTon.muted = false; erinnerTon.currentTime = 0; erinnerTon.play().catch(() => { /* noch nicht freigeschaltet */ }); }
  function gong() { ton.muted = false; ton.currentTime = 0; ton.play().catch(() => { /* noch nicht freigeschaltet */ }); }
  async function wachBleiben() { try { await navigator.wakeLock?.request('screen'); } catch { /* nicht unterstützt */ } }
  document.addEventListener('visibilitychange', () => { if (!document.hidden && KEY && $('tor').hidden) { wachBleiben(); abfragen(); } });

  // ------------------------------------------------------------ Zustand
  let bestellungen = [], aktiv = true;
  let reiter = 'alle';         // Spalte "Erledigt": 'alle' oder 'offen'
  let zahlen = [];              // Tische, die zahlen möchten: [{tisch_id, tisch, bereich, seit}]
  let rufe = [];                // Tische, die einen Kellner rufen
  let tischeOffen = null;       // IDs der geöffneten Tische (null = die Datenbank kennt das noch nicht)
  // Ein Tisch gilt als geschlossen, bis die Theke seine erste Bestellung annimmt
  const geschlossen = b => tischeOffen !== null && b.tisch_id != null && !tischeOffen.has(b.tisch_id);
  const zahlenGesehen = new Set(), rufeGesehen = new Set(), kuecheGesehen = new Set();
  // Essen, das die Küche fertig gemeldet hat und das noch nicht am Tisch ist
  const abholen = b => b.status === 'angenommen' && b.kueche_fertig_at && b.positionen.some(p => !p.getraenk && !p.serviert);
  const tischText = t => 'Tisch ' + t.tisch + (t.bereich ? ' ' + t.bereich : '');
  // Was an einem Tisch noch offen ist: die Stück, die noch nicht abgerechnet sind, mit ihren Extras.
  // Dieselbe Rechnung macht die Datenbank noch einmal selbst; hier ist sie nur zum Anzeigen.
  const stueckPreis = p => (p.preis_cent || 0) + (p.extras || []).reduce((s, x) => s + (x.preis_cent || 0), 0);
  const offenStueck = p => p.menge - (p.bezahlt || 0);
  const offeneSumme = gruppe => gruppe.reduce((s, b) => s + b.positionen.reduce((t, p) => t + offenStueck(p) * stueckPreis(p), 0), 0);
  const unbezahlt = b => !b.bezahlt_at && b.status !== 'abgelehnt';
  // Ein Eintrag je Tisch mit offener Rechnung
  const offeneTische = () => gruppen(bestellungen.filter(unbezahlt)).map(gruppe => ({
    tisch_id: gruppe[0].tisch_id, tisch: gruppe[0].tisch, bereich: gruppe[0].bereich,
    gruppe, summe: offeneSumme(gruppe), will: zahlen.some(z => z.tisch_id === gruppe[0].tisch_id)
  })).filter(t => t.summe > 0)
    // Wer zahlen möchte, steht oben; sonst der Tisch, der am längsten sitzt
    .sort((a, b) => (b.will - a.will) || (new Date(a.gruppe[0].created_at) - new Date(b.gruppe[0].created_at)));
  const bezahltText = b => b.zahlart === 'handy' ? 'im Handy bezahlt' : b.zahlart === 'offen' ? 'Tisch freigegeben' : 'bar bezahlt';
  let uhrFehler = 0;            // Unterschied zwischen der Uhr dieses Geräts und der Datenbank
  const gesehen = new Set();    // IDs, für die schon gegongt wurde
  let ersterAbruf = true, letzteErinnerung = 0, fehlversuche = 0;
  const WARTEN = 2 * 60e3;      // erst nach 2 Minuten ohne Annehmen wird erinnert, dann alle 2 Minuten

  const minuten = b => Math.max(0, Math.floor((Date.now() + uhrFehler - new Date(b.created_at)) / 60e3));
  const uhr = b => new Date(b.created_at).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' }) + ' Uhr';

  function uebernehmen(antwort) {
    uhrFehler = new Date(antwort.jetzt) - Date.now();
    bestellungen = antwort.bestellungen; aktiv = antwort.aktiv; zahlen = antwort.zahlen || []; rufe = antwort.rufe || [];
    tischeOffen = antwort.tische_offen ? new Set(antwort.tische_offen) : null;
    const neue = bestellungen.filter(b => b.status === 'neu');
    const frisch = neue.filter(b => !gesehen.has(b.id));
    bestellungen.forEach(b => gesehen.add(b.id));
    // Gong nur, wenn wirklich eine neue Bestellung dazugekommen ist
    if (frisch.length && !ersterAbruf) { gong(); letzteErinnerung = Date.now(); }
    // Erinnerung (anderer, tiefer Ton): nur wenn eine Bestellung schon länger als 2 Minuten unangenommen wartet
    const wartend = neue.filter(b => Date.now() + uhrFehler - new Date(b.created_at) > WARTEN);
    if (ersterAbruf) letzteErinnerung = Date.now();   // beim Öffnen der Theke klingt nur der Start-Gong
    if (wartend.length && !frisch.length && Date.now() - letzteErinnerung > WARTEN) {
      erinnern(); letzteErinnerung = Date.now();
      melden('Wartet noch', wartend.map(tischText).join(', '));
    }
    if (frisch.length && !ersterAbruf) melden(frisch.some(geschlossen) ? 'Neuer Tisch möchte bestellen' : frisch.length > 1 ? frisch.length + ' neue Bestellungen' : 'Neue Bestellung',
      [...new Set(frisch.map(tischText))].join(', '));
    // Zahlwünsche: Gong und Einblendung, sobald ein Tisch neu dazukommt
    const zahlNeu = zahlen.filter(z => !zahlenGesehen.has(z.tisch_id));
    for (const id of [...zahlenGesehen]) if (!zahlen.some(z => z.tisch_id === id)) zahlenGesehen.delete(id);
    zahlen.forEach(z => zahlenGesehen.add(z.tisch_id));
    if (zahlNeu.length && !ersterAbruf) {
      gong();
      melden('Zahlen bitte', zahlNeu.map(tischText).join(', '));
    }
    // Kellner-Rufe genauso
    const rufNeu = rufe.filter(r => !rufeGesehen.has(r.tisch_id));
    for (const id of [...rufeGesehen]) if (!rufe.some(r => r.tisch_id === id)) rufeGesehen.delete(id);
    rufe.forEach(r => rufeGesehen.add(r.tisch_id));
    if (rufNeu.length && !ersterAbruf) { gong(); melden('Kellner gerufen', rufNeu.map(tischText).join(', ')); }
    // Küche meldet: Essen fertig
    const kueche = bestellungen.filter(abholen);
    const kuecheNeu = kueche.filter(b => !kuecheGesehen.has(b.id));
    kuecheGesehen.clear(); kueche.forEach(b => kuecheGesehen.add(b.id));
    if (kuecheNeu.length && !ersterAbruf) { gong(); melden('Essen fertig', [...new Set(kuecheNeu.map(tischText))].join(', ') + ' · bitte bringen'); }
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
      // "gesperrt" ist nur vorübergehend: Schlüssel behalten und gleich wieder versuchen
      if (!antwort.ok && antwort.fehler === 'gesperrt') { unterwegs = false; netz(false); wecker = setTimeout(abfragen, 15000); return; }
      if (!antwort.ok) { unterwegs = false; KEY = null; try { localStorage.removeItem(MERK); } catch { /* egal */ } return torZeigen('Der Schlüssel gilt nicht mehr. Gebt bitte den aktuellen ein.'); }
      fehlversuche = 0; netz(true);
      uebernehmen(antwort);
    } catch { if (++fehlversuche >= 2) netz(false); }
    unterwegs = false;
    wecker = setTimeout(abfragen, 3000);
  }

  async function statusSetzen(b, status) {
    b.status = status; b.updated_at = new Date(Date.now() + uhrFehler).toISOString();
    zeichnen();   // sofort zeigen, nicht auf die Datenbank warten
    try { await NANNI.rpc('theke_status', { p_key: KEY, p_id: b.id, p_status: status }); } catch { netz(false); }
    abfragen();
  }

  // ------------------------------------------------------------ Anzeige
  function netz(ok) {
    $('netz').classList.toggle('aus', !ok);
    $('netz').lastElementChild.textContent = ok ? 'Verbunden' : 'Keine Verbindung';
    $('band-netz').hidden = ok;
  }

  // Einblendung oben: "Neue Bestellung · Tisch 3", verschwindet nach 8 Sekunden oder per Tipp
  let meldungWeg = null;
  function melden(titel, text) {
    const m = $('meldung');
    m.replaceChildren(h('b', {}, titel), ' · ' + text);
    m.hidden = false;
    clearTimeout(meldungWeg); meldungWeg = setTimeout(() => { m.hidden = true; }, 8000);
  }
  $('meldung').addEventListener('click', () => { $('meldung').hidden = true; });
  $('ton-test').addEventListener('click', gong);

  // Ablehnen braucht zwei Tipps: der Knopf fragt erst nach, statt ein Fenster zu öffnen
  function ablehnKnopf(liste, text = 'Ablehnen', frage = 'Wirklich ablehnen?') {
    let sicher = false, zurueck = null;
    const knopf = h('button', { type: 'button', class: 'zweit', onclick: () => {
      if (sicher) return [].concat(liste).forEach(b => statusSetzen(b, 'abgelehnt'));
      sicher = true; knopf.textContent = frage; knopf.classList.add('warn');
      zurueck = setTimeout(() => { sicher = false; knopf.textContent = text; knopf.classList.remove('warn'); }, 4000);
    } }, text);
    return knopf;
  }

  // Ein Knopf, der erst nachfragt und dann erst handelt
  function sicherKnopf(text, frage, tun) {
    let sicher = false;
    const knopf = h('button', { type: 'button', class: 'zweit', onclick: () => {
      if (sicher) return tun();
      sicher = true; knopf.textContent = frage; knopf.classList.add('warn');
      setTimeout(() => { sicher = false; knopf.textContent = text; knopf.classList.remove('warn'); }, 4000);
    } }, text);
    return knopf;
  }

  function karte(b) {
    const m = minuten(b), fertig = b.status === 'serviert' || b.status === 'abgelehnt';
    const knoepfe = b.status === 'neu'
      ? [h('button', { type: 'button', onclick: () => statusSetzen(b, 'angenommen') }, 'Annehmen'), ablehnKnopf(b)]
      : b.status === 'angenommen'
        ? [h('button', { type: 'button', onclick: () => statusSetzen(b, 'serviert') }, 'Serviert'),
           h('button', { type: 'button', class: 'zweit', onclick: () => statusSetzen(b, 'neu') }, 'Zurück')]
        : [h('button', { type: 'button', class: 'zweit', onclick: () => statusSetzen(b, 'angenommen') }, b.status === 'abgelehnt' ? 'Doch annehmen' : 'Zurückholen')];
    return h('article', { class: 'karte' + (b.status === 'neu' && m >= 3 ? ' spaet' : ''), 'data-stand': b.status },
      h('div', { class: 'karte-kopf' },
        h('b', {}, 'Tisch ' + b.tisch),
        h('span', { class: 'ort' }, b.bereich && h('span', { class: /drau/i.test(b.bereich) && 'aussen' }, b.bereich)),
        h('time', {}, fertig ? uhr(b) : (m < 1 ? 'gerade eben' : 'vor ' + m + ' Min'))),
      h('ul', { class: 'posten' }, b.positionen.map(p => h('li', {},
        h('span', { class: 'menge' }, p.menge + ' ×'),
        h('span', { class: 'name' }, p.name,
          p.extras.length > 0 && h('span', { class: 'extra' }, '+ ' + p.extras.map(x => x.name).join(', ')),
          p.notiz && h('span', { class: 'wunsch' }, p.notiz))))),
      h('div', { class: 'fuss' }, h('span', {}, 'Nr. ' + b.nr + ' · ' + uhr(b)),
        b.status !== 'abgelehnt' && h('span', { class: 'stand ' + (b.bezahlt_at ? 'bezahlt' : 'offen') }, b.bezahlt_at ? bezahltText(b) : 'offen'),
        h('span', {}, euro(b.summe_cent))),
      h('div', { class: 'knoepfe' }, knoepfe));
  }

  // ------------------------------------------------------------ Eine Karte pro Tisch
  // Bestellen mehrere Handys am selben Tisch, kommt das an der Theke als EINE Karte an.
  function gruppen(liste) {
    const g = new Map();
    for (const b of liste) {
      const tisch = b.tisch_id ?? b.tisch + '|' + b.bereich;
      if (!g.has(tisch)) g.set(tisch, []);
      g.get(tisch).push(b);
    }
    return [...g.values()];
  }
  const posten = p => h('li', { class: p.serviert && 'da' },
    h('span', { class: 'menge' }, p.menge + ' ×'),
    h('span', { class: 'name' }, p.name,
      p.extras.length > 0 && h('span', { class: 'extra' }, '+ ' + p.extras.map(x => x.name).join(', ')),
      p.notiz && h('span', { class: 'wunsch' }, p.notiz)),
    p.serviert && h('span', { class: 'haken' }, 'serviert'));

  // Servieren: immer alles auf einmal. Damit ist die Bestellung erledigt, bezahlt wird an der Theke an der Kasse.
  async function servieren(gruppe) {
    for (const b of gruppe) {
      b.positionen.forEach(p => { p.serviert = true; });
      b.status = 'serviert';
      b.updated_at = new Date(Date.now() + uhrFehler).toISOString();
    }
    zeichnen();
    try { await NANNI.rpc('theke_serviert', { p_key: KEY, p_ids: gruppe.map(b => b.id) }); } catch { netz(false); }
    abfragen();
  }

  function tischKarte(gruppe) {
    const erste = gruppe[0], neu = erste.status === 'neu', m = minuten(erste);
    const alle = gruppe.flatMap(b => b.positionen);
    const offen = alle.filter(p => !p.serviert);
    const getraenke = alle.filter(p => p.getraenk), essen = alle.filter(p => !p.getraenk);
    const beides = getraenke.length > 0 && essen.length > 0;
    // Erste Bestellung eines geschlossenen Tisches: Die Theke bestätigt, dass dort wirklich jemand sitzt
    const zu = neu && geschlossen(erste);
    const fertigVonKueche = gruppe.filter(abholen);
    const annehmen = () => {
      if (tischeOffen && erste.tisch_id != null) tischeOffen.add(erste.tisch_id);
      gruppe.forEach(b => statusSetzen(b, 'angenommen'));
    };
    const knoepfe = zu
      ? [h('button', { type: 'button', onclick: annehmen }, 'Ja, Tisch öffnen'), ablehnKnopf(gruppe, 'Nein, niemand da', 'Wirklich ablehnen?')]
      : neu
      ? [h('button', { type: 'button', onclick: annehmen }, 'Annehmen'), ablehnKnopf(gruppe)]
      : [h('button', { type: 'button', onclick: () => servieren(gruppe) }, offen.length < alle.length ? 'Rest serviert' : 'Alles serviert'),
         h('button', { type: 'button', class: 'zweit', onclick: () => gruppe.forEach(b => statusSetzen(b, 'neu')) }, 'Zurück')];
    return h('article', { class: 'karte' + (neu && m >= 3 ? ' spaet' : '') + (zu ? ' neuer-tisch' : '') + (fertigVonKueche.length ? ' abholen' : ''), 'data-stand': erste.status },
      h('div', { class: 'karte-kopf' },
        h('b', {}, 'Tisch ' + erste.tisch),
        h('span', { class: 'ort' }, erste.bereich && h('span', { class: /drau/i.test(erste.bereich) && 'aussen' }, erste.bereich)),
        h('time', {}, m < 1 ? 'gerade eben' : 'vor ' + m + ' Min')),
      zu && h('p', { class: 'frage' }, h('b', {}, 'Neuer Tisch.'), ' Sitzt dort jemand?'),
      fertigVonKueche.length > 0 && h('p', { class: 'abholen-hinweis' }, 'Essen ist fertig, bitte bringen'
        + (fertigVonKueche.length < gruppe.length ? ' (Nr. ' + fertigVonKueche.map(b => b.nr).join(', ') + ')' : '')),
      beides
        ? [h('h3', { class: 'art' }, 'Getränke'), h('ul', { class: 'posten' }, getraenke.map(posten)),
           h('h3', { class: 'art' }, 'Essen'), h('ul', { class: 'posten' }, essen.map(posten))]
        : h('ul', { class: 'posten' }, alle.map(posten)),
      h('div', { class: 'fuss' },
        h('span', {}, (gruppe.length > 1 ? gruppe.length + ' Bestellungen · ' : '') + 'Nr. ' + gruppe.map(b => b.nr).join(', ') + ' · ' + uhr(erste)),
        h('span', {}, euro(gruppe.reduce((s, b) => s + b.summe_cent, 0)))),
      h('div', { class: 'knoepfe' }, knoepfe));
  }

  // ------------------------------------------------------------ Offene Rechnungen
  // Im Handy bezahlte Rechnungen verschwinden von selbst; hier wird bar kassiert oder der Tisch freigegeben.
  async function abrechnen(t, zahlart) {
    zahlen = zahlen.filter(z => z.tisch_id !== t.tisch_id);
    const jetzt = new Date(Date.now() + uhrFehler).toISOString();
    t.gruppe.forEach(b => { b.bezahlt_at = jetzt; b.zahlart = zahlart; if (b.status === 'neu' || b.status === 'angenommen') b.status = 'serviert'; });
    if (tischeOffen && t.tisch_id != null) tischeOffen.delete(t.tisch_id);
    zeichnen();   // sofort zeigen, nicht auf die Datenbank warten
    try {
      await NANNI.rpc(zahlart === 'offen' ? 'theke_tisch_frei' : 'theke_bezahlt', { p_key: KEY, p_tisch: t.tisch_id });
    } catch { netz(false); }
    abfragen();
  }

  function rechnungKarte(t) {
    const offeneP = t.gruppe.flatMap(b => b.positionen).filter(p => offenStueck(p) > 0);
    const willZahlen = t.will;
    const teilweise = t.gruppe.some(b => b.positionen.some(p => p.bezahlt > 0));
    return h('article', { class: 'karte unbezahlt' + (willZahlen ? ' will-zahlen' : ''), 'data-tisch': t.tisch_id, 'data-stand': 'offen' },
      h('div', { class: 'karte-kopf' },
        h('b', {}, 'Tisch ' + t.tisch),
        h('span', { class: 'ort' }, t.bereich && h('span', { class: /drau/i.test(t.bereich) && 'aussen' }, t.bereich)),
        h('time', {}, uhr(t.gruppe[0]))),
      willZahlen && h('p', { class: 'frage' }, h('b', {}, 'Möchte zahlen.'), ' Bar an der Theke oder im Handy.'),
      h('ul', { class: 'posten' }, offeneP.map(p => h('li', {},
        h('span', { class: 'menge' }, offenStueck(p) + ' ×'),
        h('span', { class: 'name' }, p.name,
          p.extras.length > 0 && h('span', { class: 'extra' }, '+ ' + p.extras.map(x => x.name).join(', ')))))),
      h('div', { class: 'fuss' },
        h('span', {}, 'Nr. ' + t.gruppe.map(b => b.nr).join(', ') + (teilweise ? ' · teilweise bezahlt' : '')),
        h('span', { class: 'offen' }, euro(t.summe) + ' offen')),
      t.tisch_id != null && h('div', { class: 'knoepfe' },
        h('button', { type: 'button', onclick: () => abrechnen(t, 'bar') }, 'Bar erhalten'),
        sicherKnopf('Tisch frei', 'Ohne Zahlung?', () => abrechnen(t, 'offen'))));
  }

  // Hebt die Karte eines Tisches kurz hervor, wenn man seinen Zahlwunsch antippt
  function hervorheben(id) {
    const el = document.querySelector('#spalte-fertig .karte[data-tisch="' + id + '"]');
    if (!el) return;
    el.scrollIntoView({ block: 'nearest' });
    el.classList.add('blick');
    setTimeout(() => el.classList.remove('blick'), 1600);
  }

  // ------------------------------------------------------------ Kellner-Rufe
  // Tische, die sich melden: zuerst wer zahlen möchte, dann wer einen Kellner ruft.
  function tischeZeichnen() {
    const zahlKnoepfe = zahlen.map(z => {
      const gruppe = bestellungen.filter(b => b.tisch_id === z.tisch_id && unbezahlt(b));
      return h('button', { type: 'button', class: 'zahlen', onclick: () => { reiter = 'offen'; zeichnen(); hervorheben(z.tisch_id); } },
        h('b', {}, 'Tisch ' + z.tisch), z.bereich && h('small', {}, z.bereich), h('em', {}, 'will zahlen'),
        gruppe.length > 0 && h('span', {}, euro(offeneSumme(gruppe))));
    });
    const rufKnoepfe = rufe.map(r => h('button', { type: 'button', class: 'ruf', onclick: async () => {
      rufe = rufe.filter(x => x !== r); tischeZeichnen();
      try { await NANNI.rpc('theke_ruf_erledigt', { p_key: KEY, p_tisch: r.tisch_id }); } catch { netz(false); }
      abfragen();
    } }, h('b', {}, 'Tisch ' + r.tisch), r.bereich && h('small', {}, r.bereich), h('em', {}, 'ruft · erledigt?')));
    $('tische').hidden = !(zahlen.length || rufe.length);
    $('tische-titel').textContent = zahlen.length && rufe.length ? 'Tische melden sich'
      : zahlen.length ? 'Zahlen bitte' : 'Kellner gerufen';
    $('tische-liste').replaceChildren(...zahlKnoepfe, ...rufKnoepfe);
  }

  // Spalte "Erledigt": "Alle" zeigt jede Bestellung von heute, "Offen" nur die Tische, die noch nicht bezahlt haben.
  function fertigZeichnen() {
    const alle = bestellungen.filter(b => b.status === 'serviert' || b.status === 'abgelehnt')
      .sort((a, b) => new Date(b.updated_at) - new Date(a.updated_at)).slice(0, 40);
    const offeneL = offeneTische();
    const s = $('spalte-fertig');
    s.classList.toggle('voll', alle.length > 0);
    s.querySelector('header span').textContent = alle.length;
    $('reiter-offen').textContent = offeneL.length ? 'Offen ' + offeneL.length : 'Offen';
    $('reiter-alle').setAttribute('aria-pressed', reiter === 'alle');
    $('reiter-offen').setAttribute('aria-pressed', reiter === 'offen');
    const karten = reiter === 'offen'
      ? (offeneL.length ? offeneL.map(rechnungKarte) : [h('p', { class: 'leer' }, 'Alle Tische haben bezahlt.')])
      : (alle.length ? alle.map(karte) : [h('p', { class: 'leer' }, 'Heute noch nichts erledigt.')]);
    s.querySelector('.karten').replaceChildren(...karten);
  }

  for (const [id, wahl] of [['reiter-alle', 'alle'], ['reiter-offen', 'offen']])
    $(id).addEventListener('click', () => { reiter = wahl; fertigZeichnen(); });

  function zeichnen() {
    const neuListe = bestellungen.filter(b => b.status === 'neu');
    // Neu und In Arbeit: eine Karte pro Tisch
    for (const [id, liste, leer] of [['spalte-neu', neuListe, 'Keine neuen Bestellungen.'],
      ['spalte-arbeit', bestellungen.filter(b => b.status === 'angenommen'), 'Nichts in Arbeit.']]) {
      const s = $(id);
      s.classList.toggle('voll', liste.length > 0);
      s.querySelector('header span').textContent = liste.length;
      s.querySelector('.karten').replaceChildren(...(liste.length ? gruppen(liste).map(tischKarte) : [h('p', { class: 'leer' }, leer)]));
    }
    fertigZeichnen();
    tischeZeichnen();
    const n = neuListe.length;
    document.title = (n ? '(' + n + ') ' : '') + 'Theke – NANNI';
    $('schalter').setAttribute('aria-checked', aktiv);
    $('schalter-text').textContent = aktiv ? 'Bestellen am Handy ist an' : 'Bestellen am Handy ist aus';
    $('band-pause').hidden = aktiv;
  }

  // Schalter: Bestellen am Handy an/aus
  $('schalter').addEventListener('click', async () => {
    aktiv = !aktiv; zeichnen();
    try { await NANNI.rpc('theke_aktiv', { p_key: KEY, p_aktiv: aktiv }); } catch { netz(false); }
    abfragen();
  });

  zeichnen();
  setInterval(() => { if ($('tor').hidden) zeichnen(); }, 30e3);   // "vor x Min" aktuell halten
})();
