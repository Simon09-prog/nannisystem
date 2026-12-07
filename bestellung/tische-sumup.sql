-- Tische wie in der Kasse (SumUp) und Öffnungszeiten, Stand 2026-11-30 (Tischliste von Frank, 2026-11-16).
--
-- Einmal im SQL-Editor von Supabase ausführen, am besten vor Ladenöffnung.
-- Danach heißen die Tische im Bestellsystem genauso wie in SumUp:
--   Theke       1, 2, 3
--   Wohnzimmer  101 bis 107, 109, Hochtisch
--   Terrasse    201 bis 215, Hochtisch 1, Hochtisch 2
-- Die alten Tische (Drinnen 1 bis 8, Draußen 1 bis 12) werden gelöscht. Alte Bestellungen bleiben lesbar,
-- weil jede Bestellung Tischname und Bereich als Kopie trägt.
--
-- Das Skript bricht ab, solange eine Bestellung noch nicht serviert ist oder ein Tisch nach dem Kellner ruft.
-- (Bezahlt wird seit dem 30.11. an der Kasse, deshalb zählt nicht mehr, ob etwas abgerechnet ist.)
-- Es kann gefahrlos wiederholt werden: vorhandene Tische behalten ihren Code.
-- Der gemeinsame QR-Code auf den Stickern bleibt gültig. Nur eigene Links einzelner Tische (NFC) gelten danach nicht mehr.

begin;

do $$
begin
  if exists (select 1 from tische where ruf_at is not null)
     or exists (select 1 from bestellungen
                where status in ('neu', 'angenommen') and created_at > now() - interval '18 hours') then
    raise exception 'Es ist noch eine Bestellung nicht serviert oder ein Tisch ruft. Erst an der Theke erledigen, dann das Skript noch einmal ausführen.';
  end if;
end $$;

create temporary table tische_neu (name text not null, bereich text not null) on commit drop;

insert into tische_neu (name, bereich) values
  ('1', 'Theke'), ('2', 'Theke'), ('3', 'Theke'),
  ('101', 'Wohnzimmer'), ('102', 'Wohnzimmer'), ('103', 'Wohnzimmer'), ('104', 'Wohnzimmer'), ('105', 'Wohnzimmer'),
  ('106', 'Wohnzimmer'), ('107', 'Wohnzimmer'), ('109', 'Wohnzimmer'), ('Hochtisch', 'Wohnzimmer'),
  ('201', 'Terrasse'), ('202', 'Terrasse'), ('203', 'Terrasse'), ('204', 'Terrasse'), ('205', 'Terrasse'),
  ('206', 'Terrasse'), ('207', 'Terrasse'), ('208', 'Terrasse'), ('209', 'Terrasse'), ('210', 'Terrasse'),
  ('211', 'Terrasse'), ('212', 'Terrasse'), ('213', 'Terrasse'), ('214', 'Terrasse'), ('215', 'Terrasse'),
  ('Hochtisch 1', 'Terrasse'), ('Hochtisch 2', 'Terrasse');

delete from tische t
  where not exists (select 1 from tische_neu n where n.name = t.name and n.bereich = t.bereich);

insert into tische (name, bereich, code)
  select name, bereich, _code(10) from tische_neu
  on conflict (name, bereich) do nothing;

-- Öffnungszeiten für das Bestellen: Montag ab 9 Uhr, Donnerstag Ruhetag (1 = Montag ... 7 = Sonntag).
-- Die übrigen Tage bleiben, wie sie im Chef-Bereich eingestellt sind.
update oeffnungszeiten set von = time '09:00' where tag = 1;
delete from oeffnungszeiten where tag = 4;

commit;

-- Kontrolle: 3 Bereiche, zusammen 29 Tische
select bereich, count(*) as tische, string_agg(name, ', ' order by length(name), name) as namen
  from tische group by bereich order by bereich;
