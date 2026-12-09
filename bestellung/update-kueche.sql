-- Küchen-iPad: Die Küche meldet, wenn das Essen einer Bestellung fertig ist. Die Theke sieht es sofort.
-- Einmal im SQL-Editor von Supabase ausführen.
alter table bestellungen add column if not exists kueche_fertig_at timestamptz;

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
        'summe_cent', summe_cent, 'positionen', positionen, 'created_at', created_at, 'updated_at', updated_at, 'bezahlt_at', bezahlt_at, 'kueche_fertig_at', kueche_fertig_at) order by created_at)
      from bestellungen
      where created_at >= v_heute),
    '[]'::jsonb));
end $$;

create or replace function theke_status(p_key text, p_id uuid, p_status text) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  if not _theke_ok(p_key) then return jsonb_build_object('ok', false, 'fehler', _fehler()); end if;
  if p_status not in ('neu', 'angenommen', 'serviert', 'abgelehnt') then return jsonb_build_object('ok', false, 'fehler', 'status'); end if;
  -- Geht eine Bestellung zurück auf "neu" oder "in Arbeit", gilt auch nichts mehr als schon serviert
  -- Zurück auf "neu": dann ist auch das Essen noch nicht fertig
  update bestellungen set status = p_status, updated_at = now(),
      kueche_fertig_at = case when p_status = 'neu' then null else kueche_fertig_at end,
      positionen = case when p_status in ('neu', 'angenommen')
        then (select jsonb_agg(p - 'serviert' order by o) from jsonb_array_elements(positionen) with ordinality x(p, o))
        else positionen end
    where id = p_id;
  if not found then return jsonb_build_object('ok', false); end if;
  -- Tische öffnen: Annehmen öffnet den Tisch
  if p_status = 'angenommen' then
    update tische set offen_seit = coalesce(offen_seit, now()), gesperrt_bis = null
      where id = (select tisch_id from bestellungen where id = p_id);
  end if;
  perform _aufraeumen();
  return jsonb_build_object('ok', true);
end $$;

create or replace function kueche_fertig(p_key text, p_id uuid, p_fertig boolean default true) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  if not _theke_ok(p_key) then return jsonb_build_object('ok', false, 'fehler', _fehler()); end if;
  update bestellungen set kueche_fertig_at = case when coalesce(p_fertig, true) then coalesce(kueche_fertig_at, now()) end
    where id = p_id and status = 'angenommen';
  return jsonb_build_object('ok', found);
end $$;

revoke execute on function kueche_fertig(text, uuid, boolean) from public;
grant execute on function kueche_fertig(text, uuid, boolean) to anon;
select 'ok' as ergebnis;
