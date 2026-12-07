-- Sperre nach falschen Passwörtern getrennt: Chef-Fehlversuche sperren nur den Chef-Bereich, Theken-Fehlversuche nur die Theke.
-- Einmal im SQL-Editor von Supabase ausführen. Hebt dabei auch eine laufende Sperre auf.

-- Passwort prüfen, mit Sperre: Nach 10 falschen Passwörtern von einem Internetanschluss innerhalb von 15 Minuten
-- werden von dort keine Passwörter mehr geprüft, bis die 15 Minuten um sind.
-- Theke und Chef-Bereich zählen getrennt: Wer sich beim Chef-Bereich zu oft vertippt, sperrt nur den Chef-Bereich,
-- die Theke läuft weiter (und umgekehrt).
-- p_key ist "Passwort" oder "Passwort<Trennzeichen>Geräte-Kennung" (das Trennzeichen ist das unsichtbare Zeichen Nr. 31).
-- Geräte, die sich schon einmal richtig angemeldet haben, sind von der Theken-Sperre ausgenommen, damit niemand die Theke
-- lahmlegen kann. Für den Chef-Bereich gilt die Sperre immer.
create or replace function _pruefen(p_key text, p_chef boolean) returns boolean
language plpgsql security definer set search_path = public as $$
declare
  e einstellungen;
  v_pw     text := split_part(coalesce(p_key, ''), chr(31), 1);
  v_geraet text := split_part(coalesce(p_key, ''), chr(31), 2);
  v_hash   bytea := sha256(convert_to(v_pw, 'UTF8'));
  v_kopf   json := nullif(current_setting('request.headers', true), '')::json;
  v_ip     text := md5(coalesce(v_kopf->>'cf-connecting-ip', nullif(btrim(split_part(v_kopf->>'x-forwarded-for', ',', 1)), ''), 'unbekannt'));
  v_was    text := case when p_chef then 'login_chef' else 'login_theke' end;
  v_gueltig boolean; v_bekannt boolean;
begin
  perform set_config('nanni.fehler', '', true);
  select * into e from einstellungen;
  -- gültig = irgendein richtiges Passwort (Theke oder Chef); ob es für diesen Bereich reicht, entscheidet sich ganz unten
  v_gueltig := coalesce(v_hash = e.theke_hash, false) or coalesce(v_hash = e.chef_hash, false);
  v_bekannt := v_geraet <> '' and exists (select 1 from geraete where id = md5(v_geraet));

  if (p_chef or not v_bekannt) and (select coalesce(sum(anzahl), 0) from zugriffe
        where wer = v_ip and was = v_was and fenster > now() - interval '15 minutes') >= 10 then
    perform set_config('nanni.fehler', 'gesperrt', true);
    return false;
  end if;

  if not v_gueltig then
    insert into zugriffe (wer, was, fenster) values (v_ip, v_was, date_trunc('minute', now()))
      on conflict (wer, was, fenster) do update set anzahl = zugriffe.anzahl + 1;
    -- ein bekanntes Gerät mit falschem Theken-Passwort (z. B. nach einem Passwortwechsel) gilt ab jetzt wieder als unbekannt
    if v_bekannt and not p_chef then delete from geraete where id = md5(v_geraet); end if;
    return false;
  end if;

  if v_geraet <> '' and not v_bekannt then
    insert into geraete (id) values (md5(v_geraet)) on conflict (id) do nothing;
  end if;
  if p_chef then
    -- Chef-Bereich: nur das Chef-Passwort; solange keines gesetzt ist, reicht das Theken-Passwort
    return case when e.chef_hash is null then v_hash = e.theke_hash else v_hash = e.chef_hash end;
  end if;
  return true;
end $$;

delete from zugriffe where was like 'login%';
