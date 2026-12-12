// Einstellungen für das Personal.
//
// Zwei Zugänge:
//   - Theken-Schlüssel: darf Artikel als ausverkauft markieren (das braucht das Team im Alltag).
//   - Chef-Schlüssel:   darf zusätzlich Umsatz sehen, Öffnungszeiten, Tische und Schlüssel ändern.
// Solange noch kein Chef-Schlüssel erzeugt wurde, öffnet der Theken-Schlüssel alles.
(() => {
  const $ = id => document.getElementById(id);
  const euro = c => (c / 100).toFixed(2).replace('.', ',') + ' €';
  const uhr = t => new Date(t).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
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
  const merken = {
    lesen(name) { try { return localStorage.getItem(name); } catch { return null; } },
    schreiben(name, wert) { try { wert == null ? localStorage.removeItem(name) : localStorage.setItem(name, wert); } catch { /* privater Modus */ } }
  };

  let KEY = merken.lesen('nanni:theke-key');     // Theken-Schlüssel dieses Geräts
  // Das Chef-Passwort merkt sich das Gerät nur, wenn beim Entsperren der Haken "Auf diesem Gerät merken" gesetzt ist.
  // Auf einem Theken-Gerät lässt man ihn weg oder tippt danach auf "Chef-Bereich auf diesem Gerät abmelden".
  let CHEF = merken.lesen('nanni:chef-key');
  const chefMerken = () => merken.schreiben('nanni:chef-key', $('chef-merken').checked ? CHEF : null);
  const sperren = text => { $('sperre').textContent = text; $('sperre').hidden = false; $('felder').hidden = true; };
  if (!window.NANNI) return sperren('Die Verbindung zur Datenbank ist noch nicht eingerichtet.');

  let hinweisWeg = null;
  function hinweis(text) {
    $('hinweis').textContent = text; $('hinweis').hidden = false;
    clearTimeout(hinweisWeg); hinweisWeg = setTimeout(() => { $('hinweis').hidden = true; }, 4000);
  }
  // Aufruf mit dem Theken-Zugang (der Chef-Schlüssel gilt dort auch)
  async function ruf(funktion, werte = {}) {
    try {
      const antwort = await NANNI.rpc(funktion, { p_key: KEY || CHEF, ...werte });
      if (!antwort.ok && antwort.fehler === 'key') sperren('Der Schlüssel gilt nicht mehr. Öffnet die Theke und gebt den aktuellen ein.');
      if (!antwort.ok && antwort.fehler === 'gesperrt') hinweis('Zu viele falsche Versuche. Die Anmeldung ist für 15 Minuten gesperrt.');
      return antwort;
    } catch { hinweis('Keine Verbindung. Versucht es gleich noch einmal.'); return { ok: false }; }
  }
  // Aufruf mit dem Chef-Zugang. Passt der Schlüssel nicht, wird der Chef-Bereich verriegelt.
  async function chef(funktion, werte = {}) {
    try {
      const antwort = await NANNI.rpc(funktion, { p_key: CHEF || KEY, ...werte });
      if (!antwort.ok && antwort.fehler === 'key') chefZu();
      if (!antwort.ok && antwort.fehler === 'gesperrt') chefZu('Zu viele falsche Versuche. Die Anmeldung ist für 15 Minuten gesperrt.');
      return antwort;
    } catch { hinweis('Keine Verbindung. Versucht es gleich noch einmal.'); return { ok: false }; }
  }
  const chefBereiche = () => document.querySelectorAll('.feld.chef');
  function chefZu(text) {
    chefBereiche().forEach(f => { f.hidden = true; });
    $('chef-erst').hidden = true;
    $('chef-leiste').hidden = true;
    $('chef-tor').hidden = false;
    $('chef-fehler').textContent = text || ''; $('chef-fehler').hidden = !text;
  }
  // Etwas Heikles braucht zwei Tipps
  function zweimal(knopf, frage, tun) {
    let sicher = false; const alt = knopf.textContent;
    knopf.addEventListener('click', () => {
      if (sicher) { sicher = false; knopf.textContent = alt; knopf.classList.remove('warn'); return tun(); }
      sicher = true; knopf.textContent = frage; knopf.classList.add('warn');
      setTimeout(() => { sicher = false; knopf.textContent = alt; knopf.classList.remove('warn'); }, 4000);
    });
    return knopf;
  }

  // ------------------------------------------------------------ Chef-Bereich entsperren
  $('chef-form').addEventListener('submit', async ev => {
    ev.preventDefault();
    const probe = $('chef-key').value.trim();
    if (!probe) return;
    try {
      const antwort = await NANNI.rpc('theke_einstellungen', { p_key: probe });
      if (!antwort.ok) return chefZu(antwort.fehler === 'gesperrt' ? 'Zu viele falsche Versuche. Die Anmeldung ist für 15 Minuten gesperrt.' : 'Dieses Passwort passt nicht zum Chef-Bereich.');
      CHEF = probe; chefMerken();
      $('chef-key').value = '';
      // Kannte das Gerät vorher gar keinen Schlüssel, wird jetzt auch "Ausverkauft" sichtbar
      if ($('feld-ausverkauft').hidden) { $('feld-ausverkauft').hidden = false; artikelLaden(); }
      chefAuf();
    } catch { chefZu('Keine Verbindung. Versucht es gleich noch einmal.'); }
  });
  // Chef-Passwort vergessen: Link an die hinterlegte E-Mail (verschickt die Cloudflare-Funktion, der Browser sieht keinen Code)
  $('vergessen').addEventListener('click', async () => {
    const zeigen = text => { $('vergessen-text').textContent = text; $('vergessen-text').hidden = false; };
    $('vergessen').disabled = true;
    try {
      const r = await (await fetch('/api/passwort-vergessen', { method: 'POST', cache: 'no-store', credentials: 'omit' })).json();
      zeigen(r.ok ? 'Wir haben einen Link an ' + r.an + ' geschickt. Er gilt 30 Minuten. Schaut auch im Spam-Ordner nach.'
        : r.fehler === 'keine_email' ? 'Für den Chef-Bereich ist keine E-Mail-Adresse hinterlegt. Meldet euch bitte bei Tapvio: tapvio.service@gmail.com'
        : r.fehler === 'zu_oft' ? 'Es wurden gerade schon mehrere Links verschickt. Schaut in euer Postfach oder versucht es in einer Stunde noch einmal.'
        : 'Das hat nicht geklappt. Versucht es gleich noch einmal oder meldet euch bei Tapvio: tapvio.service@gmail.com');
    } catch { zeigen('Keine Verbindung. Versucht es gleich noch einmal.'); }
    setTimeout(() => { $('vergessen').disabled = false; }, 10000);
  });

  const abmelden = () => { CHEF = null; merken.schreiben('nanni:chef-key', null); chefZu(); };
  $('chef-abmelden').addEventListener('click', abmelden);
  $('chef-abmelden-oben').addEventListener('click', abmelden);

  async function chefAuf() {
    const e = await chef('theke_einstellungen');
    if (!e.ok) return;
    $('chef-tor').hidden = true;
    $('chef-leiste').hidden = false;
    chefBereiche().forEach(f => { f.hidden = false; });
    einstellungenZeigen(e);
    tagLaden(); zahlungenLaden(); tischeLaden(); karteLaden();
  }

  // ------------------------------------------------------------ Heute
  async function tagLaden() {
    const t = await chef('theke_tag');
    if (!t.ok) return;
    const kachel = (wert, name) => h('div', { class: 'kachel' }, h('b', {}, String(wert)), h('span', {}, name));
    $('tag-kacheln').replaceChildren(kachel(t.anzahl, 'Bestellungen'), kachel(euro(t.umsatz_cent), 'Umsatz am Handy bestellt'),
      kachel(t.tische, 'Tische'), kachel(t.abgelehnt, 'abgelehnt'));
    // Nach Zahlart: bar an der Theke, im Handy, noch offen
    const z = t.zahlung || {};
    $('tag-zahlung').replaceChildren(kachel(euro(z.handy_cent || 0), 'im Handy bezahlt'), kachel(euro(z.bar_cent || 0), 'bar kassiert'),
      kachel(euro(z.offen_cent || 0), 'noch offen'), kachel(euro(z.trinkgeld_cent || 0), 'Trinkgeld'));
    $('tag-top').replaceChildren(...(t.top.length
      ? t.top.map(x => h('li', {}, h('span', {}, x.name), h('b', {}, x.menge + ' ×')))
      : [h('li', { class: 'leer' }, 'Heute wurde noch nichts bestellt.')]));
  }
  $('tag-neu').addEventListener('click', tagLaden);

  // ------------------------------------------------------------ Zahlungen im Handy
  async function zahlungenLaden() {
    const a = await chef('theke_zahlungen');
    if (!a.ok) return;
    $('zahlungen').replaceChildren(...(a.zahlungen.length
      ? a.zahlungen.map(zahlungZeile)
      : [h('li', { class: 'leer' }, 'Heute hat noch niemand im Handy bezahlt.')]));
  }
  $('zahlungen-neu').addEventListener('click', zahlungenLaden);

  // Warum eine Zahlung nicht durchging, in Worten statt in Technik
  const GRUND = { failed: 'abgebrochen', expired: 'Zeit abgelaufen', abgelaufen: 'Versuch abgelaufen',
    'anders abgerechnet': 'anders abgerechnet' };

  function zahlungZeile(z) {
    const offen = z.gesamt_cent - z.erstattet_cent;
    const stand = z.status === 'bezahlt'
      ? (z.erstattet_cent ? 'erstattet: ' + euro(z.erstattet_cent) : 'bezahlt')
      : 'nicht bezahlt' + (z.grund ? ' · ' + (GRUND[z.grund] || z.grund) : '');
    const zeile = h('li', {},
      h('span', {}, h('b', {}, z.tisch ? 'Tisch ' + z.tisch : 'Tisch weg'),
        h('small', {}, ' · ' + uhr(z.zeit) + ' · ' + stand + (z.trinkgeld_cent ? ' · TG ' + euro(z.trinkgeld_cent) : ''))),
      h('span', { class: 'betrag' }, euro(z.gesamt_cent)));
    // Geld zurück: erst fragen, dann tun. Zwei Tipper, damit das nicht aus Versehen passiert.
    if (z.status === 'bezahlt' && offen > 0) {
      let sicher = false;
      const knopf = h('button', { type: 'button', class: 'klein-knopf', onclick: async () => {
        if (!sicher) { sicher = true; knopf.textContent = euro(offen) + ' wirklich zurück?'; return; }
        knopf.disabled = true; knopf.textContent = 'Einen Moment …';
        let a = null;
        try {
          a = await (await fetch('/api/zahlung/erstatten', { method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ key: CHEF, id: z.id }) })).json();
        } catch { /* gleich melden */ }
        if (a && a.ok) { hinweis(euro(a.betrag_cent) + ' gehen an den Gast zurück.'); return zahlungenLaden(); }
        sicher = false; knopf.disabled = false; knopf.textContent = 'Erstatten';
        hinweis(a && a.fehler === 'keine_transaktion'
          ? 'Zu dieser Zahlung fehlt die Nummer von SumUp. Bitte im SumUp-Konto erstatten.'
          : 'Das hat nicht geklappt. Versucht es noch einmal oder erstattet im SumUp-Konto.');
      } }, 'Erstatten');
      zeile.addEventListener('pointerleave', () => { if (sicher && !knopf.disabled) { sicher = false; knopf.textContent = 'Erstatten'; } });
      zeile.append(knopf);
    }
    return zeile;
  }

  // ------------------------------------------------------------ Trinkgeld
  $('trinkgeld-form').addEventListener('submit', async ev => {
    ev.preventDefault();
    const saetze = [1, 2, 3].map(i => Number($('trinkgeld-' + i).value)).filter(x => x >= 1 && x <= 50);
    const a = await chef('theke_trinkgeld', { p_an: $('trinkgeld-an').checked, p_saetze: saetze.length ? saetze : null });
    hinweis(a.ok ? 'Trinkgeld gespeichert.' : 'Bitte ein bis drei Sätze zwischen 1 und 50 Prozent.');
    if (a.ok) einstellungenZeigen(await chef('theke_einstellungen'));
  });

  // ------------------------------------------------------------ Ausverkauft (Theken-Zugang)
  let artikel = [];
  const kategorien = {};
  // Die Namen der Kategorien stehen in der Karte (menu.json), die Datenbank kennt nur ihre Kürzel
  const kategorienGeladen = (async () => {
    try { for (const k of (await (await fetch('menu.json', { cache: 'no-store' })).json()).kategorien) kategorien[k.id] = k.name; } catch { /* dann eben die Kürzel */ }
  })();
  async function artikelLaden() {
    await kategorienGeladen;
    const a = await ruf('theke_artikel');
    if (a.ok) { artikel = a.artikel; artikelZeichnen(); }
  }
  function artikelZeichnen() {
    const suche = $('artikel-suche').value.trim().toLowerCase();
    const sicht = artikel.filter(a => !suche || a.name.toLowerCase().includes(suche));
    const folge = Object.keys(kategorien);
    const gruppen = [...new Set(sicht.map(a => a.kategorie))].sort((x, y) => folge.indexOf(x) - folge.indexOf(y));
    $('artikel').replaceChildren(...(sicht.length ? gruppen.map(g => h('div', { class: 'gruppe' },
      h('h3', {}, kategorien[g] || g),
      h('div', { class: 'chips' }, sicht.filter(a => a.kategorie === g).map(a =>
        h('button', { type: 'button', class: a.aus && 'aus', 'aria-pressed': String(a.aus), onclick: async () => {
          a.aus = !a.aus; artikelZeichnen();
          const r = await ruf('theke_ausverkauft', { p_name: a.name, p_aus: a.aus });
          if (!r.ok) { a.aus = !a.aus; artikelZeichnen(); }
        } }, a.titel || a.name, a.aus && h('em', {}, 'ausverkauft')))))) : [h('p', { class: 'leer' }, 'Kein Artikel gefunden.')]));
  }
  $('artikel-suche').addEventListener('input', artikelZeichnen);

  // ------------------------------------------------------------ Speisekarte pflegen (Chef-Zugang)
  let karte = { artikel: [], extras: [] };
  let inArbeit = null;   // der Artikel, der gerade im Dialog bearbeitet wird (null = neuer Artikel)
  const preisLesen = t => { const roh = String(t).replace('€', '').trim().replace(',', '.'); const z = Number(roh); return roh !== '' && isFinite(z) && z >= 0 ? Math.round(z * 100) : null; };
  const preisText = cent => (cent / 100).toFixed(2).replace('.', ',');
  const kat = () => $('karte-kat').value;

  async function karteLaden() {
    await kategorienGeladen;
    const k = await chef('chef_karte');
    if (!k.ok) return;
    karte = k;
    const vorher = kat();
    const ids = [...new Set([...Object.keys(kategorien), ...karte.artikel.map(a => a.kategorie)])].filter(id => karte.artikel.some(a => a.kategorie === id));
    $('karte-kat').replaceChildren(...ids.map(id => h('option', { value: id }, kategorien[id] || id)));
    if (ids.includes(vorher)) $('karte-kat').value = vorher;
    karteZeichnen();
  }
  function karteZeichnen() {
    const liste = karte.artikel.filter(a => a.kategorie === kat());
    $('karte-artikel').replaceChildren(...liste.map(a => h('li', { class: a.versteckt && 'aus' },
      h('button', { type: 'button', onclick: () => artikelDialog(a) },
        h('span', { class: 'name' }, a.titel || a.name, a.versteckt && h('span', { class: 'marke' }, 'ausgeblendet'), a.eigen && h('span', { class: 'marke neu' }, 'eigener Artikel')),
        h('span', { class: 'preis' }, preisText(a.preis_cent) + ' €')))));
    const extras = karte.extras.filter(x => x.kategorie === kat());
    $('karte-extras').replaceChildren(...(extras.length ? extras.map(x => {
      const feld = h('input', { value: preisText(x.preis_cent), inputmode: 'decimal', 'aria-label': 'Preis für ' + x.name });
      return h('li', {}, h('span', { class: 'name' }, x.name), feld,
        h('button', { type: 'button', class: 'klein-knopf', onclick: async () => {
          const cent = preisLesen(feld.value);
          if (cent == null) return hinweis('Bitte einen gültigen Preis eingeben, zum Beispiel 0,50.');
          const r = await chef('chef_extra_speichern', { p_kategorie: x.kategorie, p_name: x.name, p_preis_cent: cent });
          hinweis(r.ok ? 'Extra gespeichert.' : 'Das hat nicht geklappt.'); karteLaden();
        } }, 'Speichern'),
        zweimal(h('button', { type: 'button', class: 'klein-knopf' }, 'Löschen'), 'Wirklich?', async () => {
          await chef('chef_extra_loeschen', { p_kategorie: x.kategorie, p_name: x.name }); karteLaden();
        }));
    }) : [h('li', { class: 'leer' }, 'Diese Kategorie hat keine Extras.')]));
  }
  $('karte-kat').addEventListener('change', karteZeichnen);
  $('extra-form').addEventListener('submit', async ev => {
    ev.preventDefault();
    const cent = preisLesen($('extra-preis').value);
    if (cent == null) return hinweis('Bitte einen gültigen Preis eingeben, zum Beispiel 0,50.');
    const r = await chef('chef_extra_speichern', { p_kategorie: kat(), p_name: $('extra-name').value.trim(), p_preis_cent: cent });
    if (r.ok) { $('extra-name').value = ''; $('extra-preis').value = ''; karteLaden(); } else hinweis('Das hat nicht geklappt.');
  });

  function artikelDialog(a) {
    inArbeit = a;
    $('artikel-titel').textContent = a ? 'Artikel ändern' : 'Neuer Artikel · ' + (kategorien[kat()] || kat());
    $('f-name').value = a ? (a.titel || a.name) : '';
    $('f-preis').value = a ? preisText(a.preis_cent) : '';
    $('f-beschreibung').value = a ? a.beschreibung : '';
    $('f-name-en').value = a ? a.name_en : '';
    $('f-beschreibung-en').value = a ? a.beschreibung_en : '';
    $('f-versteckt').checked = !!(a && a.versteckt);
    $('artikel-loeschen').hidden = !(a && a.eigen);
    $('artikel-fehler').hidden = true;
    $('artikel-dialog').showModal();
  }
  $('karte-neu').addEventListener('click', () => artikelDialog(null));
  $('artikel-zu').addEventListener('click', () => $('artikel-dialog').close());
  $('artikel-dialog').addEventListener('click', ev => { if (ev.target === $('artikel-dialog')) $('artikel-dialog').close(); });
  zweimal($('artikel-loeschen'), 'Wirklich löschen?', async () => {
    await chef('chef_artikel_loeschen', { p_name: inArbeit.name });
    $('artikel-dialog').close(); karteLaden(); artikelLaden();
  });
  $('artikel-form').addEventListener('submit', async ev => {
    ev.preventDefault();
    const zeigen = t => { $('artikel-fehler').textContent = t; $('artikel-fehler').hidden = false; };
    const cent = preisLesen($('f-preis').value), name = $('f-name').value.trim();
    if (cent == null) return zeigen('Bitte einen gültigen Preis eingeben, zum Beispiel 3,90.');
    if (!name) return zeigen('Bitte einen Namen eingeben.');
    const daten = { preis_cent: cent, beschreibung: $('f-beschreibung').value, name_en: $('f-name-en').value,
      beschreibung_en: $('f-beschreibung-en').value, versteckt: $('f-versteckt').checked };
    let r;
    if (inArbeit) {
      // Der ursprüngliche Name bleibt der feste Schlüssel des Artikels; ein geänderter Name wird als Anzeigename gespeichert
      daten.titel = name === inArbeit.name ? '' : name;
      r = await chef('chef_artikel_speichern', { p_name: inArbeit.name, p_daten: daten });
    } else {
      if (karte.artikel.some(a => a.name.toLowerCase() === name.toLowerCase())) return zeigen('Einen Artikel mit diesem Namen gibt es schon.');
      daten.kategorie = kat();
      r = await chef('chef_artikel_speichern', { p_name: name, p_daten: daten });
    }
    if (!r.ok) return zeigen('Das hat nicht geklappt. Prüft bitte die Eingaben.');
    $('artikel-dialog').close();
    hinweis(inArbeit ? 'Artikel gespeichert.' : 'Artikel angelegt.');
    karteLaden(); artikelLaden();
  });

  // ------------------------------------------------------------ Öffnungszeiten, Ruhetage, Bewertungslink
  const TAGE = ['Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag', 'Sonntag'];
  let ruhetage = [];
  function einstellungenZeigen(e) {
    $('zeiten').replaceChildren(...TAGE.map((name, i) => {
      const z = e.zeiten.find(x => x.tag === i + 1);
      const offen = h('input', { type: 'checkbox', checked: !!z, 'aria-label': name + ' geöffnet' });
      const von = h('input', { type: 'time', value: z ? z.von : '10:00', 'aria-label': name + ' von' });
      const bis = h('input', { type: 'time', value: z ? z.bis : '18:00', 'aria-label': name + ' bis' });
      const zeile = h('div', { class: 'tag' + (z ? '' : ' zu'), 'data-tag': i + 1 }, h('label', {}, offen, h('span', {}, name)), von, h('span', {}, 'bis'), bis);
      offen.addEventListener('change', () => zeile.classList.toggle('zu', !offen.checked));
      return zeile;
    }));
    ruhetage = e.ruhetage; ruhetageZeichnen();
    $('bewertung-url').value = e.bewertung_url;
    $('trinkgeld-an').checked = e.trinkgeld_an !== false;
    [1, 2, 3].forEach(i => { $('trinkgeld-' + i).value = (e.trinkgeld_saetze || [])[i - 1] || ''; });
    $('chef-email').value = e.chef_email || '';
    // Zugänge: Hinweis, solange Theke und Chef noch denselben Schlüssel nutzen
    $('zugang-stand').textContent = e.chef_gesetzt
      ? 'Theke und Chef-Bereich haben getrennte Schlüssel.'
      : 'Im Moment öffnet der Theken-Schlüssel auch den Chef-Bereich. Erzeugt einen Chef-Schlüssel, um beides zu trennen.';
    $('chef-abmelden').hidden = !e.chef_gesetzt;
    $('chef-erst').hidden = e.chef_gesetzt;   // großer Hinweis ganz oben, solange es noch keinen Chef-Schlüssel gibt
  }
  async function einstellungenLaden() { const e = await chef('theke_einstellungen'); if (e.ok) einstellungenZeigen(e); }
  $('zeiten-form').addEventListener('submit', async ev => {
    ev.preventDefault();
    const zeiten = [...$('zeiten').children].filter(z => z.querySelector('[type=checkbox]').checked).map(z => {
      const [von, bis] = [...z.querySelectorAll('[type=time]')].map(f => f.value);
      return { tag: +z.dataset.tag, von, bis };
    });
    if (zeiten.some(z => !z.von || !z.bis || z.von >= z.bis)) return hinweis('Bitte prüft die Zeiten: „von“ muss vor „bis“ liegen.');
    const r = await chef('theke_zeiten_setzen', { p_zeiten: zeiten });
    hinweis(r.ok ? 'Öffnungszeiten gespeichert.' : 'Das hat nicht geklappt.');
  });

  const schoen = d => new Date(d + 'T12:00').toLocaleDateString('de-DE', { weekday: 'long', day: '2-digit', month: '2-digit', year: 'numeric' });
  function ruhetageZeichnen() {
    $('ruhetage').replaceChildren(...(ruhetage.length ? ruhetage.map(d => h('li', {}, h('span', {}, schoen(d)),
      h('button', { type: 'button', class: 'klein-knopf', onclick: async () => { await chef('theke_ruhetag', { p_datum: d, p_an: false }); einstellungenLaden(); } }, 'Entfernen')))
      : [h('li', { class: 'leer' }, 'Keine geschlossenen Tage eingetragen.')]));
  }
  $('ruhetag-form').addEventListener('submit', async ev => {
    ev.preventDefault();
    const r = await chef('theke_ruhetag', { p_datum: $('ruhetag-datum').value, p_an: true });
    if (r.ok) { $('ruhetag-datum').value = ''; einstellungenLaden(); }
  });
  $('bewertung-form').addEventListener('submit', async ev => {
    ev.preventDefault();
    const r = await chef('theke_bewertung', { p_url: $('bewertung-url').value.trim() });
    hinweis(r.ok ? 'Bewertungslink gespeichert.' : 'Der Link muss mit https:// beginnen.');
  });

  $('email-form').addEventListener('submit', async ev => {
    ev.preventDefault();
    const r = await chef('chef_email_setzen', { p_email: $('chef-email').value.trim() });
    hinweis(r.ok ? ($('chef-email').value.trim() ? 'E-Mail gespeichert. Dorthin kommt der Link bei „Passwort vergessen“.' : 'E-Mail entfernt. „Passwort vergessen“ ist aus.')
      : r.fehler === 'email' ? 'Bitte prüft die E-Mail-Adresse.' : 'Das hat nicht geklappt.');
  });

  // ------------------------------------------------------------ Tische
  async function tischeLaden() {
    const t = await chef('theke_tische');
    if (!t.ok) return;
    const bereiche = [...new Set(t.tische.map(x => x.bereich))];
    $('bereiche').replaceChildren(...bereiche.filter(Boolean).map(b => h('option', { value: b })));
    $('tische').replaceChildren(...(t.tische.length ? bereiche.map(b => h('div', { class: 'gruppe' },
      h('h3', {}, (b || 'Ohne Bereich') + ' · ' + t.tische.filter(x => x.bereich === b).length),
      h('div', { class: 'chips' }, t.tische.filter(x => x.bereich === b).map(x =>
        zweimal(h('button', { type: 'button', 'aria-label': 'Tisch ' + x.name + ' löschen' }, x.name), 'Löschen?',
          async () => { await chef('theke_tisch_loeschen', { p_id: x.id }); tischeLaden(); })))))
      : [h('p', { class: 'leer' }, 'Noch keine Tische angelegt.')]));
  }
  $('tisch-form').addEventListener('submit', async ev => {
    ev.preventDefault();
    const r = await chef('theke_tisch_anlegen', { p_name: $('tisch-name').value.trim(), p_bereich: $('tisch-bereich').value.trim() });
    if (r.ok) { $('tisch-name').value = ''; tischeLaden(); }
    else if (r.fehler === 'doppelt') hinweis('Diesen Tisch gibt es in dem Bereich schon.');
  });

  // ------------------------------------------------------------ Zugänge: Schlüssel neu erzeugen
  // Der neue Schlüssel wird genau einmal angezeigt. Die Datenbank speichert nur seinen Fingerabdruck.
  async function schluesselNeu(art) {
    const alt = CHEF || KEY;
    const r = await chef('schluessel_neu', { p_art: art });
    if (!r.ok) return hinweis('Das hat nicht geklappt.');
    if (art === 'chef') { CHEF = r.schluessel; if (merken.lesen('nanni:chef-key')) merken.schreiben('nanni:chef-key', CHEF); }
    // Hat dieses Gerät den alten Theken-Schlüssel benutzt, merkt es sich gleich den neuen
    if (art === 'theke' && KEY) { KEY = r.schluessel; merken.schreiben('nanni:theke-key', KEY); }
    if (art === 'theke' && !KEY && alt === CHEF) { /* Chef-Gerät ohne Theken-Schlüssel: nichts zu merken */ }
    $('schluessel-titel').textContent = art === 'chef' ? 'Neuer Chef-Schlüssel' : 'Neuer Theken-Schlüssel';
    $('schluessel-wert').textContent = r.schluessel;
    $('schluessel-text').textContent = art === 'chef'
      ? 'Schreibt ihn jetzt ab oder speichert ihn sicher. Er wird nicht noch einmal angezeigt.'
      : 'Schreibt ihn jetzt ab. Er wird nicht noch einmal angezeigt. Der alte Theken-Schlüssel gilt ab sofort nicht mehr; an jedem Theken-Gerät muss der neue einmal eingegeben werden.';
    $('schluessel-kopieren').textContent = 'Kopieren';
    $('schluessel-neu').showModal();   // als Fenster in der Mitte, damit man ihn nicht übersieht
    einstellungenLaden();
  }
  // Eigenes Passwort festlegen. Es wird nicht angezeigt und nicht im Klartext gespeichert.
  async function passwortSetzen(art, feld) {
    const neu = feld.value.trim();
    if (neu.length < 8) return hinweis('Das Passwort braucht mindestens 8 Zeichen.');
    const r = await chef('schluessel_setzen', { p_art: art, p_neu: neu });
    if (!r.ok) return hinweis(r.fehler === 'kurz' ? 'Das Passwort braucht mindestens 8 Zeichen.' : 'Das hat nicht geklappt.');
    if (art === 'chef') { CHEF = neu; if (merken.lesen('nanni:chef-key')) merken.schreiben('nanni:chef-key', CHEF); }
    if (art === 'theke' && KEY) { KEY = neu; merken.schreiben('nanni:theke-key', KEY); }
    feld.value = '';
    hinweis(art === 'chef' ? 'Chef-Passwort festgelegt.' : 'Theken-Passwort festgelegt. An jedem Theken-Gerät muss es einmal neu eingegeben werden.');
    einstellungenLaden();
  }
  $('erst-form').addEventListener('submit', ev => { ev.preventDefault(); passwortSetzen('chef', $('erst-passwort')); });
  $('chef-setzen').addEventListener('submit', ev => { ev.preventDefault(); passwortSetzen('chef', $('chef-neu')); });
  $('theke-setzen').addEventListener('submit', ev => { ev.preventDefault(); passwortSetzen('theke', $('theke-neu')); });
  zweimal($('neu-chef'), 'Wirklich neu erzeugen?', () => schluesselNeu('chef'));
  zweimal($('neu-theke'), 'Wirklich neu erzeugen?', () => schluesselNeu('theke'));
  zweimal($('erst-chef'), 'Wirklich erzeugen?', () => schluesselNeu('chef'));
  $('schluessel-weg').addEventListener('click', () => { $('schluessel-wert').textContent = ''; $('schluessel-neu').close(); });
  $('schluessel-neu').addEventListener('cancel', ev => ev.preventDefault());   // nicht versehentlich wegdrücken
  $('schluessel-kopieren').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText($('schluessel-wert').textContent); $('schluessel-kopieren').textContent = 'Kopiert'; }
    catch { $('schluessel-kopieren').textContent = 'Bitte von Hand abschreiben'; }
  });

  // ------------------------------------------------------------ Start
  $('felder').hidden = false;
  // Link aus der E-Mail "Passwort vergessen": nur das Formular für das neue Passwort zeigen
  const resetCode = (location.hash.match(/^#reset=([0-9a-f]{40})$/) || [])[1];
  if (resetCode) {
    [...$('felder').children].forEach(f => { f.hidden = f.id !== 'reset-feld'; });
    $('reset-form').addEventListener('submit', async ev => {
      ev.preventDefault();
      const fehler = text => { $('reset-fehler').textContent = text; $('reset-fehler').hidden = false; };
      const neu = $('reset-neu').value.trim();
      if (neu.length < 8) return fehler('Das Passwort braucht mindestens 8 Zeichen.');
      if (neu !== $('reset-wdh').value.trim()) return fehler('Die beiden Eingaben sind nicht gleich.');
      try {
        const r = await NANNI.rpc('passwort_zuruecksetzen', { p_code: resetCode, p_neu: neu });
        if (!r.ok) return fehler(r.fehler === 'abgelaufen' ? 'Dieser Link ist abgelaufen oder wurde schon benutzt. Fordert beim Anmelden einen neuen an.'
          : r.fehler === 'kurz' ? 'Das Passwort braucht mindestens 8 Zeichen.' : 'Das hat nicht geklappt. Versucht es gleich noch einmal.');
        // Code aus der Adresse entfernen und mit dem neuen Passwort ganz normal weitermachen
        history.replaceState(null, '', location.pathname);
        CHEF = neu; merken.schreiben('nanni:chef-key', null);
        $('reset-feld').hidden = true;
        [...$('felder').children].forEach(f => { if (f.id !== 'reset-feld' && f.id !== 'chef-erst' && f.id !== 'chef-tor' && !f.classList.contains('chef')) f.hidden = false; });
        hinweis('Neues Chef-Passwort festgelegt.');
        if (KEY || CHEF) artikelLaden();
        chefAuf();
      } catch { fehler('Keine Verbindung. Versucht es gleich noch einmal.'); }
    });
    return;
  }
  if (!KEY && !CHEF) {
    // Gerät kennt gar keinen Schlüssel: nur der Chef-Zugang kann hier weiterhelfen
    $('feld-ausverkauft').hidden = true;
    chefZu();
  } else {
    artikelLaden();
    // Passt der gemerkte Schlüssel zum Chef-Bereich? Sonst bleibt er zu, bis der Chef-Schlüssel eingegeben wird.
    NANNI.rpc('theke_einstellungen', { p_key: CHEF || KEY })
      .then(e => e.ok ? chefAuf() : chefZu())
      .catch(() => chefZu('Keine Verbindung. Ladet die Seite gleich noch einmal.'));
  }
})();
