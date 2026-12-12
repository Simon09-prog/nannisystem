-- Bezahlen am Tisch: Der Gast bezahlt die offene Tischrechnung im eigenen Handy.
-- Einmal im SQL-Editor von Supabase ausführen.

-- ---------------------------------------------------------------- Bezahlen im Handy
-- Der Gast bezahlt seine offene Tischrechnung am eigenen Handy (SumUp). Dann muss an der Theke nichts
-- mehr in die Kasse abgetippt werden. Bar an der Theke geht weiter wie bisher.
alter table bestellungen  add column if not exists zahlart text;   -- wie abgerechnet wurde: 'bar', 'handy' oder 'offen' (Tisch freigegeben, nichts erhalten)
alter table einstellungen add column if not exists trinkgeld_an boolean not null default true;
alter table einstellungen add column if not exists trinkgeld_saetze int[] not null default '{5,10,15}';

-- Eine Zeile je Bezahlversuch im Handy. Sie entsteht, bevor SumUp gefragt wird, und wird erst "bezahlt",
-- wenn die Zahlung bei SumUp nachweislich durch ist. Die Zeile ist auch der Beleg für eine spätere Erstattung.
create table if not exists zahlungen (
  id                    uuid primary key default gen_random_uuid(),
  tisch_id              bigint references tische on delete set null,
  betrag_cent           int  not null,                 -- offene Summe ohne Trinkgeld
  trinkgeld_cent        int  not null default 0,
  status                text not null default 'offen' check (status in ('offen', 'bezahlt', 'fehlgeschlagen')),
  checkout_id           text,                          -- Kennung des Checkouts bei SumUp
  client_transaction_id text,                          -- damit sich die Rückmeldung von SumUp zuordnen lässt
  transaction_id        text,                          -- wird für eine Erstattung gebraucht
  grund                 text,                          -- warum fehlgeschlagen
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now()
);
create index if not exists zahlungen_tisch on zahlungen (tisch_id, status);

-- Was an einem Tisch noch offen ist, in Cent: alle noch nicht abgerechneten Stück mit ihren Extras.
create or replace function _offene_summe(p_tisch bigint) returns int
language sql stable security definer set search_path = public as $$
  select coalesce(sum(((p->>'menge')::int - coalesce((p->>'bezahlt')::int, 0))
      * ((p->>'preis_cent')::int + coalesce((select sum((e->>'preis_cent')::int) from jsonb_array_elements(p->'extras') e), 0))), 0)::int
    from bestellungen b, jsonb_array_elements(b.positionen) p
   where b.tisch_id = p_tisch and b.bezahlt_at is null and b.status <> 'abgelehnt';
$$;

-- Abrechnen eines Tisches. Ohne Auswahl alles Offene, mit Auswahl nur diese Positionen (getrennt zahlen):
--   p_auswahl = [{"id": Bestell-ID, "pos": Nummer der Position ab 0, "menge": wie viele davon}]
-- p_zahlart hält fest, wie es abgerechnet wurde: 'bar', 'handy' oder 'offen' (Tisch freigegeben, nichts erhalten).
-- Ohne Schlüsselprüfung; aufgerufen wird das nur von theke_bezahlt, theke_tisch_frei und zahlung_bestaetigt.
create or replace function _abrechnen(p_tisch bigint, p_auswahl jsonb, p_zahlart text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  b bestellungen; p jsonb; v_pos jsonb; i int;
  v_rest int; v_nimm int; v_einzel int; v_summe int := 0; v_offen boolean; v_rest_da boolean;
begin
  if p_auswahl is not null and jsonb_typeof(p_auswahl) <> 'array' then return jsonb_build_object('ok', false, 'fehler', 'ungueltig'); end if;
  for b in select * from bestellungen where tisch_id = p_tisch and bezahlt_at is null and status <> 'abgelehnt' order by created_at for update loop
    v_pos := b.positionen; v_offen := false;
    for i in 0 .. jsonb_array_length(v_pos) - 1 loop
      p := v_pos -> i;
      v_rest := (p->>'menge')::int - coalesce((p->>'bezahlt')::int, 0);
      if p_auswahl is null then
        v_nimm := v_rest;
      else
        select coalesce(sum((x->>'menge')::int), 0) into v_nimm
          from jsonb_array_elements(p_auswahl) x where x->>'id' = b.id::text and (x->>'pos')::int = i;
        v_nimm := greatest(0, least(v_nimm, v_rest));
      end if;
      if v_nimm > 0 then
        v_einzel := (p->>'preis_cent')::int + coalesce((select sum((e->>'preis_cent')::int) from jsonb_array_elements(p->'extras') e), 0);
        v_summe := v_summe + v_einzel * v_nimm;
        v_pos := jsonb_set(v_pos, array[i::text, 'bezahlt'], to_jsonb(coalesce((p->>'bezahlt')::int, 0) + v_nimm));
      end if;
      if v_nimm < v_rest then v_offen := true; end if;
    end loop;
    update bestellungen
      set positionen = v_pos, updated_at = now(),
          bezahlt_at = case when v_offen then null else now() end,
          zahlart = case when v_offen then zahlart else p_zahlart end,
          status = case when not v_offen and status in ('neu', 'angenommen') then 'serviert' else status end
      where id = b.id;
  end loop;
  v_rest_da := exists (select 1 from bestellungen where tisch_id = p_tisch and bezahlt_at is null and status <> 'abgelehnt');
  -- Nichts mehr offen: Zahlwunsch erledigt, der Tisch schließt sich wieder
  if not v_rest_da then
    update tische set zahlen_at = null, offen_seit = null where id = p_tisch;
    update zahlungen set status = 'fehlgeschlagen', grund = coalesce(grund, 'anders abgerechnet'), updated_at = now()
      where tisch_id = p_tisch and status = 'offen';
  end if;
  perform _aufraeumen();
  return jsonb_build_object('ok', true, 'summe_cent', v_summe, 'rest', v_rest_da, 'bezahlt_at', now());
exception when invalid_text_representation or numeric_value_out_of_range then
  return jsonb_build_object('ok', false, 'fehler', 'ungueltig');
end $$;

-- Tisch abrechnen, von der Theke aus: bar erhalten oder (p_zahlart = 'offen') Tisch freigeben, ohne Geld.
-- Das ist eine Übersicht zum Kassieren. Den Kassenbon erzeugt weiterhin die Kasse des Cafés.
drop function if exists theke_bezahlt(text, bigint);
drop function if exists theke_bezahlt(text, bigint, jsonb);
create or replace function theke_bezahlt(p_key text, p_tisch bigint, p_auswahl jsonb default null, p_zahlart text default 'bar') returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  if not _theke_ok(p_key) then return jsonb_build_object('ok', false, 'fehler', _fehler()); end if;
  if coalesce(p_zahlart, 'bar') not in ('bar', 'offen') then return jsonb_build_object('ok', false, 'fehler', 'ungueltig'); end if;
  return _abrechnen(p_tisch, p_auswahl, coalesce(p_zahlart, 'bar'));
end $$;

-- "Tisch frei": Die Gäste sind weg, ohne zu zahlen. Der Tisch wird geschlossen, die Rechnung bleibt als
-- 'offen' in der Tagesübersicht stehen. Niemand behauptet damit, Geld bekommen zu haben.
create or replace function theke_tisch_frei(p_key text, p_tisch bigint) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  if not _theke_ok(p_key) then return jsonb_build_object('ok', false, 'fehler', _fehler()); end if;
  return _abrechnen(p_tisch, null, 'offen');
end $$;

-- ---- Bezahlen im Handy: nur für die Cloudflare-Funktion mit dem geheimen Schlüssel ----
-- Die Beträge rechnet immer die Datenbank aus. Was das Handy schickt, wird nie geglaubt.

-- Was ist an diesem Tisch offen? Für das Handy des Gastes: Die Rechnung gehört dem Tisch, nicht dem Handy.
-- Geschützt ist sie durch den Code des Tisches, der am Tisch klebt.
create or replace function tisch_rechnung(p_code text, p_tisch bigint default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare t tische;
begin
  select * into t from _tisch(p_code, p_tisch);
  if t.id is null then return jsonb_build_object('ok', false, 'fehler', 'tisch'); end if;
  return jsonb_build_object('ok', true, 'tisch', t.name, 'bereich', t.bereich, 'tisch_id', t.id,
    'zahlen_gewuenscht', t.zahlen_at is not null,
    'summe_cent', _offene_summe(t.id),
    'posten', coalesce((
      select jsonb_agg(jsonb_build_object('name', p->>'name', 'menge', (p->>'menge')::int - coalesce((p->>'bezahlt')::int, 0),
          'preis_cent', (p->>'preis_cent')::int + coalesce((select sum((e->>'preis_cent')::int) from jsonb_array_elements(p->'extras') e), 0),
          'extras', coalesce((select jsonb_agg(e->>'name') from jsonb_array_elements(p->'extras') e), '[]'::jsonb))
        order by b.created_at, o)
      from bestellungen b, jsonb_array_elements(b.positionen) with ordinality x(p, o)
      where b.tisch_id = t.id and b.bezahlt_at is null and b.status <> 'abgelehnt'
        and (p->>'menge')::int - coalesce((p->>'bezahlt')::int, 0) > 0), '[]'::jsonb));
end $$;

-- Schritt 1: Zahlung vormerken. Gibt die Summe zurück, mit der dann der Checkout bei SumUp angelegt wird.
-- Der Tisch kommt aus dem Code im Link, nie als Nummer aus dem Browser.
drop function if exists zahlung_start(bigint, int);   -- die erste Fassung ging noch über die Tisch-Nummer
create or replace function zahlung_start(p_code text, p_tisch bigint default null, p_trinkgeld_cent int default 0) returns jsonb
language plpgsql security definer set search_path = public as $$
declare t tische; v_summe int; v_tip int := greatest(0, coalesce(p_trinkgeld_cent, 0)); v_id uuid; v_laeuft uuid;
begin
  select * into t from _tisch(p_code, p_tisch);
  if t.id is null then return jsonb_build_object('ok', false, 'fehler', 'tisch'); end if;
  -- Schutz vor doppeltem Bezahlen: Läuft gerade ein Versuch, wird kein zweiter angelegt.
  select id into v_laeuft from zahlungen
    where tisch_id = t.id and status = 'offen' and created_at > now() - interval '5 minutes' limit 1;
  if v_laeuft is not null then return jsonb_build_object('ok', false, 'fehler', 'laeuft'); end if;
  update zahlungen set status = 'fehlgeschlagen', grund = 'abgelaufen', updated_at = now()
    where tisch_id = t.id and status = 'offen';
  v_summe := _offene_summe(t.id);
  if v_summe <= 0 then return jsonb_build_object('ok', false, 'fehler', 'nichts'); end if;
  if v_tip > v_summe then v_tip := v_summe; end if;   -- Trinkgeld höchstens so hoch wie die Rechnung selbst
  insert into zahlungen (tisch_id, betrag_cent, trinkgeld_cent) values (t.id, v_summe, v_tip) returning id into v_id;
  return jsonb_build_object('ok', true, 'id', v_id, 'tisch', t.name, 'bereich', t.bereich,
    'betrag_cent', v_summe, 'trinkgeld_cent', v_tip, 'gesamt_cent', v_summe + v_tip);
end $$;

-- Für die Cloudflare-Funktion: Was weiß die Datenbank über diese Zahlung? (Die Kennung von SumUp
-- steht nur hier, damit der Browser sie nie zu sehen bekommt.)
create or replace function zahlung_ansehen(p_id uuid) returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce((select jsonb_build_object('ok', true, 'status', status, 'checkout_id', checkout_id,
      'betrag_cent', betrag_cent, 'trinkgeld_cent', trinkgeld_cent, 'gesamt_cent', betrag_cent + trinkgeld_cent,
      'alt_sekunden', extract(epoch from now() - created_at)::int)
    from zahlungen where id = p_id), jsonb_build_object('ok', false));
$$;

-- Schritt 2: Kennungen von SumUp merken, damit sich die Rückmeldung später zuordnen lässt.
create or replace function zahlung_checkout(p_id uuid, p_checkout_id text, p_client_transaction_id text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  update zahlungen set checkout_id = p_checkout_id, client_transaction_id = p_client_transaction_id, updated_at = now()
    where id = p_id and status = 'offen';
  return jsonb_build_object('ok', found);
end $$;

-- Schritt 3: Zahlung ist bei SumUp nachweislich durch. Erst hier wird der Tisch abgerechnet.
-- Zweimal aufgerufen (Rückmeldung und Nachfrage kommen beide an) passiert nichts doppelt.
create or replace function zahlung_bestaetigt(p_id uuid, p_transaction_id text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare z zahlungen;
begin
  select * into z from zahlungen where id = p_id for update;
  if z.id is null then return jsonb_build_object('ok', false, 'fehler', 'unbekannt'); end if;
  if z.status = 'bezahlt' then return jsonb_build_object('ok', true, 'schon_gebucht', true); end if;
  update zahlungen set status = 'bezahlt', grund = null, transaction_id = coalesce(p_transaction_id, transaction_id), updated_at = now()
    where id = p_id;
  return jsonb_build_object('ok', true, 'abrechnung', _abrechnen(z.tisch_id, null, 'handy'));
end $$;

-- Zahlung abgebrochen oder Karte abgelehnt: Die Rechnung bleibt einfach offen.
create or replace function zahlung_fehlgeschlagen(p_id uuid, p_grund text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  update zahlungen set status = 'fehlgeschlagen', grund = p_grund, updated_at = now()
    where id = p_id and status = 'offen';
  return jsonb_build_object('ok', found);
end $$;

-- Für das Handy des Gastes: Wie steht es um meine Zahlung? Die Kennung ist zufällig und nicht erratbar.
create or replace function zahlung_stand(p_id uuid) returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce((select jsonb_build_object('ok', true, 'status', status, 'gesamt_cent', betrag_cent + trinkgeld_cent)
    from zahlungen where id = p_id), jsonb_build_object('ok', false));
$$;

-- Die Theke bekommt zusätzlich mitgeteilt, wie eine Bestellung abgerechnet wurde (bar, handy oder offen).
-- Alles, was die Theke braucht: offene Bestellungen, noch nicht bezahlte (höchstens 18 Stunden alt),
-- alles von heute und die Tische, die zahlen möchten
create or replace function theke_bestellungen(p_key text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  -- Die Theke zeigt nur den heutigen Tag (deutsche Zeit). Am nächsten Morgen steht alles wieder auf null:
  -- keine Bestellungen, offenen Tische oder Kellner-Rufe vom Vortag mehr.
  v_heute timestamptz := date_trunc('day', now() at time zone 'Europe/Berlin') at time zone 'Europe/Berlin';
begin
  if not _theke_ok(p_key) then return jsonb_build_object('ok', false, 'fehler', _fehler()); end if;
  return jsonb_build_object('ok', true, 'jetzt', now(), 'aktiv', (select aktiv from einstellungen),
    'tische_offen', coalesce((select jsonb_agg(id) from tische where offen_seit >= v_heute), '[]'::jsonb),
    'zahlen', coalesce((select jsonb_agg(jsonb_build_object('tisch_id', id, 'tisch', name, 'bereich', bereich, 'seit', zahlen_at)) from tische where zahlen_at >= v_heute), '[]'::jsonb),
    'rufe', coalesce((select jsonb_agg(jsonb_build_object('tisch_id', id, 'tisch', name, 'bereich', bereich, 'seit', ruf_at) order by ruf_at) from tische where ruf_at >= v_heute), '[]'::jsonb),
    'bestellungen', coalesce(
    (select jsonb_agg(jsonb_build_object('id', id, 'nr', nr, 'tisch_id', tisch_id, 'tisch', tisch, 'bereich', bereich, 'status', status,
        'summe_cent', summe_cent, 'positionen', positionen, 'created_at', created_at, 'updated_at', updated_at, 'bezahlt_at', bezahlt_at, 'zahlart', zahlart, 'kueche_fertig_at', kueche_fertig_at) order by created_at)
      from bestellungen
      where created_at >= v_heute),
    '[]'::jsonb));
end $$;

-- Erstattungen: Was davon ist schon zurückgegangen?
alter table zahlungen add column if not exists erstattet_cent int not null default 0;
alter table zahlungen add column if not exists erstattet_at timestamptz;

-- Für den Chef: alle Zahlungen im Handy von heute, neueste zuerst
create or replace function theke_zahlungen(p_key text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_start timestamptz := _heute()::timestamp at time zone 'Europe/Berlin';
begin
  if not _chef_ok(p_key) then return jsonb_build_object('ok', false, 'fehler', _fehler()); end if;
  return jsonb_build_object('ok', true, 'zahlungen', coalesce((
    select jsonb_agg(jsonb_build_object('id', z.id, 'zeit', z.updated_at, 'tisch', t.name, 'bereich', t.bereich,
        'betrag_cent', z.betrag_cent, 'trinkgeld_cent', z.trinkgeld_cent, 'gesamt_cent', z.betrag_cent + z.trinkgeld_cent,
        'status', z.status, 'erstattet_cent', z.erstattet_cent, 'grund', z.grund) order by z.updated_at desc)
    from zahlungen z left join tische t on t.id = z.tisch_id
    where z.created_at >= v_start and z.status <> 'offen'), '[]'::jsonb));
end $$;

-- Trinkgeld: an oder aus, und welche Sätze dem Gast vorgeschlagen werden
create or replace function theke_trinkgeld(p_key text, p_an boolean, p_saetze int[] default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_saetze int[];
begin
  if not _chef_ok(p_key) then return jsonb_build_object('ok', false, 'fehler', _fehler()); end if;
  if p_saetze is not null then
    -- Höchstens drei Sätze, jeder zwischen 1 und 50 Prozent
    select array_agg(distinct s order by s) into v_saetze from unnest(p_saetze) s where s between 1 and 50;
    if v_saetze is null or array_length(v_saetze, 1) = 0 then return jsonb_build_object('ok', false, 'fehler', 'saetze'); end if;
    v_saetze := v_saetze[1:3];
  end if;
  update einstellungen set trinkgeld_an = coalesce(p_an, true),
    trinkgeld_saetze = coalesce(v_saetze, trinkgeld_saetze) where id = 1;
  return jsonb_build_object('ok', true);
end $$;

-- Erstatten, Schritt 1: Darf das sein, und um welche Zahlung bei SumUp geht es?
-- Nur unsere eigene Server-Funktion darf das aufrufen, und auch die nur mit dem Chef-Passwort.
create or replace function zahlung_erstatten_pruefen(p_key text, p_id uuid, p_betrag_cent int default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare z zahlungen; v_offen int; v_betrag int;
begin
  if not _chef_ok(p_key) then return jsonb_build_object('ok', false, 'fehler', _fehler()); end if;
  select * into z from zahlungen where id = p_id;
  if z.id is null or z.status <> 'bezahlt' then return jsonb_build_object('ok', false, 'fehler', 'unbekannt'); end if;
  if z.transaction_id is null then return jsonb_build_object('ok', false, 'fehler', 'keine_transaktion'); end if;
  v_offen := z.betrag_cent + z.trinkgeld_cent - z.erstattet_cent;
  v_betrag := least(coalesce(p_betrag_cent, v_offen), v_offen);
  if v_betrag <= 0 then return jsonb_build_object('ok', false, 'fehler', 'nichts'); end if;
  return jsonb_build_object('ok', true, 'transaction_id', z.transaction_id, 'betrag_cent', v_betrag);
end $$;

-- Erstatten, Schritt 2: SumUp hat zurücküberwiesen, wir schreiben es mit
create or replace function zahlung_erstattet(p_id uuid, p_betrag_cent int) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  update zahlungen set erstattet_cent = erstattet_cent + greatest(0, coalesce(p_betrag_cent, 0)),
    erstattet_at = now(), updated_at = now() where id = p_id;
  if not found then return jsonb_build_object('ok', false, 'fehler', 'unbekannt'); end if;
  return jsonb_build_object('ok', true);
end $$;

-- Das Handy des Gastes erfährt jetzt auch, ob und welche Trinkgeldsätze vorgeschlagen werden
create or replace function tisch_info(p_code text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare e einstellungen; t tische;
begin
  select * into e from einstellungen;
  if p_code = e.laden_code then
    return jsonb_build_object('ok', true, 'wahl', true, 'aktiv', e.aktiv, 'offen', _offen(), 'lunch', _lunchzeit(), 'kuchen', _kuchenzeit(), 'trinkgeld', jsonb_build_object('an', e.trinkgeld_an, 'saetze', e.trinkgeld_saetze), 'ausverkauft', _ausverkauft(), 'bewertung_url', e.bewertung_url, 'tische', coalesce(
      (select jsonb_agg(jsonb_build_object('id', id, 'name', name, 'bereich', bereich) order by bereich, length(name), name) from tische),
      '[]'::jsonb));
  end if;
  select * into t from tische where code = p_code;
  if not found then return jsonb_build_object('ok', false); end if;
  return jsonb_build_object('ok', true, 'wahl', false, 'aktiv', e.aktiv, 'offen', _offen(), 'lunch', _lunchzeit(), 'kuchen', _kuchenzeit(), 'trinkgeld', jsonb_build_object('an', e.trinkgeld_an, 'saetze', e.trinkgeld_saetze), 'ausverkauft', _ausverkauft(), 'bewertung_url', e.bewertung_url, 'tisch', t.name, 'bereich', t.bereich);
end $$;

-- Tagesübersicht: jetzt auch nach Zahlart
create or replace function theke_tag(p_key text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_start timestamptz := _heute()::timestamp at time zone 'Europe/Berlin';
begin
  if not _chef_ok(p_key) then return jsonb_build_object('ok', false, 'fehler', _fehler()); end if;
  return jsonb_build_object('ok', true, 'datum', _heute(),
    'anzahl', (select count(*) from bestellungen where created_at >= v_start and status <> 'abgelehnt'),
    'abgelehnt', (select count(*) from bestellungen where created_at >= v_start and status = 'abgelehnt'),
    'umsatz_cent', (select coalesce(sum(summe_cent), 0) from bestellungen where created_at >= v_start and status <> 'abgelehnt'),
    'tische', (select count(distinct tisch_id) from bestellungen where created_at >= v_start and status <> 'abgelehnt'),
    -- Nach Zahlart. Gezählt wird eine Bestellung erst, wenn sie ganz abgerechnet ist (bei getrenntem
    -- Zahlen also erst mit dem letzten Stück), damit nichts doppelt in der Übersicht steht.
    'zahlung', jsonb_build_object(
      'bar_cent', (select coalesce(sum(summe_cent), 0) from bestellungen where bezahlt_at >= v_start and zahlart = 'bar'),
      'handy_cent', (select coalesce(sum(summe_cent), 0) from bestellungen where bezahlt_at >= v_start and zahlart = 'handy'),
      'offen_cent', (select coalesce(sum(summe_cent), 0) from bestellungen where created_at >= v_start and bezahlt_at is null and status <> 'abgelehnt'),
      'trinkgeld_cent', (select coalesce(sum(trinkgeld_cent), 0) from zahlungen where status = 'bezahlt' and updated_at >= v_start),
      'erstattet_cent', (select coalesce(sum(erstattet_cent), 0) from zahlungen where erstattet_at >= v_start)),
    'top', coalesce((select jsonb_agg(jsonb_build_object('name', name, 'menge', menge) order by menge desc, name) from (
        select p->>'name' as name, sum((p->>'menge')::int) as menge
        from bestellungen, jsonb_array_elements(positionen) p
        where created_at >= v_start and status <> 'abgelehnt'
        group by 1 order by 2 desc, 1 limit 10) x), '[]'::jsonb));
end $$;

-- Einstellungen: jetzt auch mit den Trinkgeldsätzen
create or replace function theke_einstellungen(p_key text) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  if not _chef_ok(p_key) then return jsonb_build_object('ok', false, 'fehler', _fehler()); end if;
  return jsonb_build_object('ok', true, 'offen', _offen(), 'bewertung_url', (select bewertung_url from einstellungen),
    'chef_gesetzt', (select chef_hash is not null from einstellungen), 'chef_email', (select chef_email from einstellungen),
    'trinkgeld_an', (select trinkgeld_an from einstellungen), 'trinkgeld_saetze', (select trinkgeld_saetze from einstellungen),
    'zeiten', coalesce((select jsonb_agg(jsonb_build_object('tag', tag, 'von', to_char(von, 'HH24:MI'), 'bis', to_char(bis, 'HH24:MI')) order by tag) from oeffnungszeiten), '[]'::jsonb),
    'ruhetage', coalesce((select jsonb_agg(datum order by datum) from ruhetage where datum >= _heute()), '[]'::jsonb));
end $$;

revoke execute on function _offene_summe(bigint), _abrechnen(bigint, jsonb, text),
  zahlung_erstatten_pruefen(text, uuid, int), zahlung_erstattet(uuid, int),
  zahlung_start(text, bigint, int), zahlung_ansehen(uuid), zahlung_checkout(uuid, text, text),
  zahlung_bestaetigt(uuid, text), zahlung_fehlgeschlagen(uuid, text) from public;
grant execute on function theke_bezahlt(text, bigint, jsonb, text), theke_tisch_frei(text, bigint),
  zahlung_stand(uuid), tisch_rechnung(text, bigint), theke_bestellungen(text),
  theke_zahlungen(text), theke_trinkgeld(text, boolean, int[]), theke_tag(text), theke_einstellungen(text), tisch_info(text) to anon;
grant execute on function zahlung_erstatten_pruefen(text, uuid, int), zahlung_erstattet(uuid, int),
  zahlung_start(text, bigint, int), zahlung_ansehen(uuid), zahlung_checkout(uuid, text, text),
  zahlung_bestaetigt(uuid, text), zahlung_fehlgeschlagen(uuid, text) to service_role;
select 'ok' as ergebnis;
