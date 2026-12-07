# nannisystem: Website und Bestellen am Tisch für NANNI Coffee & Bar

Gemeinsames Repo von Simon (Simon09-prog, Besitzer) und Madis (madissna09-arch, Schreibrecht).
Beide arbeiten mit ihrem eigenen Claude daran. Diese Datei lesen beide Claudes, deshalb gehört
alles Wichtige zum Projekt hierher und nicht nur in ein persönliches Gedächtnis.

## Zusammenarbeiten

- **Vor jeder Arbeit** `git pull` auf `main`. Der andere kann seit dem letzten Mal etwas geändert haben.
- **Alles, was auf `main` landet, geht sofort live** (Cloudflare Pages nannisystem.pages.dev und GitHub Pages).
  Kleine, eindeutige Korrekturen darf der Besitzer direkt auf `main` committen. Größere Änderungen und alles
  von Madis kommen auf einen eigenen Branch mit Pull Request. Der andere schaut kurz drüber, dann wird gemergt.
- Commit-Nachrichten auf Deutsch, so wie bisher: was sich für den Laden ändert, nicht wie es gebaut ist.
- Wenn beide an derselben Datei waren und es einen Konflikt gibt: nichts vom anderen verwerfen,
  sondern beide Änderungen zusammenführen und im Zweifel fragen.

## Aufbau

- `menu.json` ist die Speisekarte. Danach `npm run karte` (baut `index.html`-Kartenteil und `karte.html`
  aus `karte.template.html` und schreibt `bestellung/karte.sql`). `index.html` und `karte.html` nie nur
  von Hand an der Karte ändern, sonst überschreibt der nächste Build das.
- `bestellung/`: Bestellen am Tisch. `gast.js` (Handy des Gastes), `theke.js` (Tablet an der Theke),
  `verwaltung.html` (Chef-Bereich), `karte.en.js` und `sprache.js` (Englisch).
- Datenbank ist Supabase. `bestellung/schema.sql` ist der vollständige Stand. Änderungen an einer schon
  laufenden Datenbank kommen als eigene Datei (`bestellung/update-….sql`, `tische-sumup.sql` usw.), die
  einmal im SQL-Editor von Supabase ausgeführt wird. Jede neue `.sql`- oder Entwicklungsdatei in `_redirects`
  eintragen, damit sie nicht öffentlich ausgeliefert wird.
- `functions/_middleware.js`: Hauptschalter, mit `OFFLINE = true` ist die ganze Website weg.

## Testen

- `npm test`: Tests der Datenbank-Funktionen (laufen gegen eine eingebaute PostgreSQL, kein Supabase nötig).
- `npm start`: Testserver auf Port 8787 mit eigener Testdatenbank in `bestellung/daten.local/`
  (nicht im Git). Die Adressen für Gast und Theke stehen in der Ausgabe.
- Vor einem Pull Request: Tests grün und die geänderte Stelle einmal im Browser angeklickt.

## Nie ins Repo

Schlüssel, Passwörter, `.env`, Theken-Schlüssel und Inhalte von `daten.local/`. Zugänge geben wir uns privat weiter.
