-- Chef-Passwort vergessen: Link per E-Mail. Einmal im SQL-Editor von Supabase ausführen.
-- Neu: Spalte chef_email, Tabelle passwort_reset, Funktionen chef_email_setzen, reset_anfordern, passwort_zuruecksetzen;
-- theke_einstellungen liefert zusätzlich chef_email.

-- Passwort vergessen (nur Chef-Passwort): Link per E-Mail an die im Chef-Bereich hinterlegte Adresse.
-- Ablauf: "Passwort vergessen?" ruft die Cloudflare-Funktion /api/passwort-vergessen auf. Nur sie darf reset_anfordern()
-- aufrufen (mit dem geheimen Supabase-Schlüssel, Rolle service_role), bekommt einen Einmal-Code und schickt ihn per E-Mail.
-- Der Browser kann keinen Code anfordern oder sehen. Mit dem Code aus der E-Mail setzt passwort_zuruecksetzen() das neue Passwort.
alter table einstellungen add column if not exists chef_email text not null default '';
create table if not exists passwort_reset (
  hash     bytea primary key,                 -- nur der Fingerabdruck des Codes, nie der Code selbst
  erstellt timestamptz not null default now(),
  benutzt  boolean not null default false
);
alter table passwort_reset enable row level security;

-- E-Mail-Adresse für "Passwort vergessen" (nur Chef-Zugang). Leer = Funktion aus.
create or replace function chef_email_setzen(p_key text, p_email text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_email text := lower(btrim(coalesce(p_email, '')));
begin
  if not _chef_ok(p_key) then return jsonb_build_object('ok', false, 'fehler', _fehler()); end if;
  if v_email <> '' and (length(v_email) > 200 or v_email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$') then
    return jsonb_build_object('ok', false, 'fehler', 'email');
  end if;
  update einstellungen set chef_email = v_email where id = 1;
  return jsonb_build_object('ok', true);
end $$;

-- Nur für die Cloudflare-Funktion (Rolle service_role), nicht für den Browser freigegeben.
-- Höchstens 3 Links pro Stunde, damit niemand das Postfach des Chefs zuschütten kann.
create or replace function reset_anfordern() returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_email text := (select chef_email from einstellungen where id = 1); v_code text := _code(40);
begin
  if coalesce(v_email, '') = '' then return jsonb_build_object('ok', false, 'fehler', 'keine_email'); end if;
  delete from passwort_reset where erstellt < now() - interval '1 day';
  if (select count(*) from passwort_reset where erstellt > now() - interval '1 hour') >= 3 then
    return jsonb_build_object('ok', false, 'fehler', 'zu_oft');
  end if;
  insert into passwort_reset (hash) values (sha256(convert_to(v_code, 'UTF8')));
  return jsonb_build_object('ok', true, 'email', v_email, 'code', v_code);
end $$;

-- Neues Chef-Passwort mit dem Code aus der E-Mail. Der Code gilt 30 Minuten und nur einmal.
-- Danach gelten alle anderen Links nicht mehr, und eine laufende Sperre des Chef-Bereichs ist aufgehoben.
create or replace function passwort_zuruecksetzen(p_code text, p_neu text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_neu text := btrim(coalesce(p_neu, ''));
begin
  if not _bremse('reset', 20, 10) then return jsonb_build_object('ok', false, 'fehler', 'bremse'); end if;
  if length(v_neu) not between 8 and 100 then return jsonb_build_object('ok', false, 'fehler', 'kurz'); end if;
  update passwort_reset set benutzt = true
    where hash = sha256(convert_to(coalesce(p_code, ''), 'UTF8')) and not benutzt and erstellt > now() - interval '30 minutes';
  if not found then return jsonb_build_object('ok', false, 'fehler', 'abgelaufen'); end if;
  update einstellungen set chef_hash = sha256(convert_to(v_neu, 'UTF8')) where id = 1;
  delete from passwort_reset;
  delete from zugriffe where was = 'login_chef';
  return jsonb_build_object('ok', true);
end $$;

-- Einstellungen: Öffnungszeiten, Ruhetage, Bewertungslink
create or replace function theke_einstellungen(p_key text) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  if not _chef_ok(p_key) then return jsonb_build_object('ok', false, 'fehler', _fehler()); end if;
  return jsonb_build_object('ok', true, 'offen', _offen(), 'bewertung_url', (select bewertung_url from einstellungen),
    'chef_gesetzt', (select chef_hash is not null from einstellungen), 'chef_email', (select chef_email from einstellungen),
    'zeiten', coalesce((select jsonb_agg(jsonb_build_object('tag', tag, 'von', to_char(von, 'HH24:MI'), 'bis', to_char(bis, 'HH24:MI')) order by tag) from oeffnungszeiten), '[]'::jsonb),
    'ruhetage', coalesce((select jsonb_agg(datum order by datum) from ruhetage where datum >= _heute()), '[]'::jsonb));
end $$;

-- Rechte: Browser darf E-Mail setzen (nur mit Chef-Passwort) und mit dem Code zurücksetzen; Code anfordern nur die Cloudflare-Funktion
revoke execute on function chef_email_setzen(text, text), reset_anfordern(), passwort_zuruecksetzen(text, text) from public, anon, authenticated;
grant execute on function chef_email_setzen(text, text), passwort_zuruecksetzen(text, text) to anon;
grant execute on function reset_anfordern() to service_role;
revoke all on passwort_reset from anon, authenticated;

-- Kontrolle: muss false, true, true ergeben
select has_function_privilege('anon', 'reset_anfordern()', 'execute') as browser_darf_code_anfordern,
       has_function_privilege('service_role', 'reset_anfordern()', 'execute') as cloudflare_darf_code_anfordern,
       has_function_privilege('anon', 'passwort_zuruecksetzen(text, text)', 'execute') as browser_darf_zuruecksetzen;
