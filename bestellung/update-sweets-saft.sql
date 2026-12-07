-- Dezember 2026: Cherry Pancakes und Nannis Vegan Banana Bread raus, Banana Almond Pancakes neu, O-Saft 6,90 €.
-- Einmal im SQL-Editor von Supabase ausführen. Ändert nur diese vier Artikel, alles andere bleibt wie es ist.
begin;
update artikel set versteckt = true where name in ('Cherry Pancakes', 'Nannis Vegan Banana Bread');
insert into artikel (name, kategorie, preis_cent, getraenk, beschreibung, reihenfolge) values
  ('Banana Almond Pancakes', 'sweets', 1190, false, 'Goldbraun gebackene Pancakes mit Banane, Granola, Mandelmus und Ahornsirup.', 78)
  on conflict (name) do update set kategorie = excluded.kategorie, preis_cent = excluded.preis_cent, getraenk = excluded.getraenk,
    beschreibung = excluded.beschreibung, reihenfolge = excluded.reihenfolge, versteckt = false;
update artikel set preis_cent = 690 where name = 'Frisch gepresster Orangensaft';
commit;
