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

-- Schritt 1: Zahlung vormerken. Gibt die Summe zurück, mit der dann der Checkout bei SumUp angelegt wird.
create or replace function zahlung_start(p_tisch bigint, p_trinkgeld_cent int default 0) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_summe int; v_tip int := greatest(0, coalesce(p_trinkgeld_cent, 0)); v_id uuid; v_laeuft uuid;
begin
  if not exists (select 1 from tische where id = p_tisch) then return jsonb_build_object('ok', false, 'fehler', 'tisch'); end if;
  -- Schutz vor doppeltem Bezahlen: Läuft gerade ein Versuch, wird kein zweiter angelegt.
  select id into v_laeuft from zahlungen
    where tisch_id = p_tisch and status = 'offen' and created_at > now() - interval '5 minutes' limit 1;
  if v_laeuft is not null then return jsonb_build_object('ok', false, 'fehler', 'laeuft'); end if;
  update zahlungen set status = 'fehlgeschlagen', grund = 'abgelaufen', updated_at = now()
    where tisch_id = p_tisch and status = 'offen';
  v_summe := _offene_summe(p_tisch);
  if v_summe <= 0 then return jsonb_build_object('ok', false, 'fehler', 'nichts'); end if;
  if v_tip > v_summe then v_tip := v_summe; end if;   -- Trinkgeld höchstens so hoch wie die Rechnung selbst
  insert into zahlungen (tisch_id, betrag_cent, trinkgeld_cent) values (p_tisch, v_summe, v_tip) returning id into v_id;
  return jsonb_build_object('ok', true, 'id', v_id, 'betrag_cent', v_summe, 'trinkgeld_cent', v_tip, 'gesamt_cent', v_summe + v_tip);
end $$;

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

revoke execute on function _offene_summe(bigint), _abrechnen(bigint, jsonb, text),
  zahlung_start(bigint, int), zahlung_checkout(uuid, text, text),
  zahlung_bestaetigt(uuid, text), zahlung_fehlgeschlagen(uuid, text) from public;
grant execute on function theke_bezahlt(text, bigint, jsonb, text), theke_tisch_frei(text, bigint),
  zahlung_stand(uuid), theke_bestellungen(text) to anon;
grant execute on function zahlung_start(bigint, int), zahlung_checkout(uuid, text, text),
  zahlung_bestaetigt(uuid, text), zahlung_fehlgeschlagen(uuid, text) to service_role;
select 'ok' as ergebnis;
