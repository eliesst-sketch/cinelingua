-- =============================================================================
--  CinéLingua Casting — schéma de base de données (PostgreSQL / Supabase)
--  À exécuter dans l'éditeur SQL de Supabase, une seule fois.
--  Ces tables couvrent : candidats, rôles, enregistrements, votes, liste email,
--  modération, et mesure du coefficient viral.
-- =============================================================================

create extension if not exists "pgcrypto";
create extension if not exists "citext";

-- ---------------------------------------------------------------------------
-- 1. PROFILS (candidats et personnes inscrites à la liste d'attente)
-- ---------------------------------------------------------------------------
create table if not exists profiles (
  id            uuid primary key default gen_random_uuid(),
  email         citext unique not null,
  first_name    text,
  lang          text not null default 'fr',
  country       text,
  is_minor      boolean not null default false,
  guardian_email citext,                       -- obligatoire si is_minor
  consent_at    timestamptz not null default now(),   -- preuve d'autorisation voix
  consent_ip    text,                          -- preuve (hash, pas l'IP brute)
  unsubscribed  boolean not null default false,
  created_at    timestamptz not null default now()
);
comment on table profiles is 'Un email = un profil. Aucune donnée superflue (RGPD : minimisation).';

-- ---------------------------------------------------------------------------
-- 2. CASTINGS ET RÔLES
-- ---------------------------------------------------------------------------
create table if not exists castings (
  id          uuid primary key default gen_random_uuid(),
  slug        text unique not null,             -- ex. 'trente-secondes'
  title       text not null,
  status      text not null default 'open',     -- open | voting | closed
  opens_at    timestamptz not null default now(),
  closes_at   timestamptz not null,
  created_at  timestamptz not null default now()
);

create table if not exists roles (
  id          uuid primary key default gen_random_uuid(),
  casting_id  uuid not null references castings(id) on delete cascade,
  key         text not null,                    -- 'nour', 'sami', 'idriss', 'yaya'
  name        text not null,
  age_label   text,
  img_path    text,
  line        jsonb not null,                   -- {"fr":"…","en":"…","ar":"…"}
  notes       text,
  sort        int not null default 0,
  unique (casting_id, key)
);

-- ---------------------------------------------------------------------------
-- 3. ENREGISTREMENTS (les prises envoyées)
-- ---------------------------------------------------------------------------
create table if not exists entries (
  id           uuid primary key default gen_random_uuid(),
  role_id      uuid not null references roles(id) on delete cascade,
  profile_id   uuid not null references profiles(id) on delete cascade,
  display_name text not null,                   -- prénom crédité au générique
  lang         text not null,
  audio_path   text not null,                   -- bucket privé : casting-audio/{id}.webm
  duration_s   numeric(6,2) not null check (duration_s between 1 and 20),
  size_bytes   int,
  status       text not null default 'pending', -- pending | approved | rejected
  reject_reason text,
  created_at   timestamptz not null default now(),
  -- un candidat peut envoyer jusqu'à 3 prises par rôle
  unique (role_id, profile_id, created_at)
);
create index if not exists entries_role_status_idx on entries (role_id, status);

-- ---------------------------------------------------------------------------
-- 4. VOTES — 1 vote par appareil et par jour et par enregistrement
-- ---------------------------------------------------------------------------
create table if not exists votes (
  id         bigserial primary key,
  entry_id   uuid not null references entries(id) on delete cascade,
  voter_hash text not null,        -- sha256(ip + user-agent + sel) : aucune IP stockée
  day        date not null default current_date,
  created_at timestamptz not null default now(),
  unique (entry_id, voter_hash, day)
);
create index if not exists votes_entry_idx on votes (entry_id);

-- vue pratique pour le classement (compteurs agrégés, lecture rapide)
create or replace view leaderboard as
select r.casting_id,
       r.id as role_id, r.key as role_key, r.name as role_name,
       e.id as entry_id, e.display_name, e.lang, e.duration_s,
       count(v.id) as votes
from roles r
join entries e on e.role_id = r.id and e.status = 'approved'
left join votes v on v.entry_id = e.id
group by r.casting_id, r.id, r.key, r.name, e.id, e.display_name, e.lang, e.duration_s
order by votes desc;

-- ---------------------------------------------------------------------------
-- 5. LISTE EMAIL (avant-première) et événements (mesure du K viral)
-- ---------------------------------------------------------------------------
create table if not exists waitlist (
  id         bigserial primary key,
  email      citext unique not null,
  source     text,                    -- 'casting', 'site', 'video', 'scene'
  referral   text,                    -- code du candidat qui a amené la personne
  consent    boolean not null default true,
  created_at timestamptz not null default now()
);

create table if not exists events (
  id         bigserial primary key,
  name       text not null,           -- view | play | vote | entry_created | share_click | signup
  role_key   text,
  entry_id   uuid,
  referral   text,
  meta       jsonb,
  created_at timestamptz not null default now()
);
create index if not exists events_name_idx on events (name, created_at desc);

-- ---------------------------------------------------------------------------
-- 6. MODÉRATION (journal)
-- ---------------------------------------------------------------------------
create table if not exists moderation_log (
  id         bigserial primary key,
  entry_id   uuid not null references entries(id) on delete cascade,
  action     text not null,          -- approve | reject | unpublish_request
  by_email   citext,
  note       text,
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- 7. SÉCURITÉ (Row Level Security)
--    Le public ne peut QUE lire les enregistrements validés et les compteurs.
--    Toutes les écritures passent par les fonctions serveur (service role).
-- ---------------------------------------------------------------------------
alter table profiles      enable row level security;
alter table entries       enable row level security;
alter table votes         enable row level security;
alter table waitlist      enable row level security;
alter table events        enable row level security;
alter table moderation_log enable row level security;

-- lecture publique : uniquement les prises validées, sans email
create policy "public read approved entries"
  on entries for select
  using (status = 'approved');

create policy "public read votes count"
  on votes for select
  using (true);

-- aucune écriture directe en client : on passe par les fonctions Edge (service role)
create policy "no direct insert entries" on entries for insert with check (false);
create policy "no direct insert votes"   on votes   for insert with check (false);

-- ---------------------------------------------------------------------------
-- 8. DONNÉES DE DÉPART : le casting « Trente Secondes » et ses 4 rôles
-- ---------------------------------------------------------------------------
insert into castings (slug, title, status, closes_at)
values ('trente-secondes', 'Trente Secondes', 'open', now() + interval '21 days')
on conflict (slug) do nothing;

insert into roles (casting_id, key, name, age_label, img_path, line, notes, sort)
select c.id, v.key, v.name, v.age_label, v.img_path, v.line::jsonb, v.notes, v.sort
from castings c,
(values
  ('nour','NOUR','28 ans','/assets/lead1.jpg',
   '{"fr":"Trente secondes. C''est tout ce qu''il nous donne.","en":"Thirty seconds. That''s all he gives us.","es":"Treinta segundos. Es todo lo que nos da.","de":"Dreißig Sekunden. Mehr gibt er uns nicht.","ar":"ثلاثون ثانية. هذا كل ما يمنحنا إياه."}',
   'Grave et posée. Ne jamais crier.', 1),
  ('sami','SAMI','12 ans','/assets/lead3.jpg',
   '{"fr":"C''est ta boîte. Moi, j''ai pas le droit.","en":"It''s your box. I''m not allowed to.","es":"Es tu caja. Yo no tengo permiso.","de":"Es ist deine Dose. Ich darf nicht.","ar":"إنها علبتك. أنا لا يحق لي."}',
   'Essoufflé et fier.', 2),
  ('idriss','IDRISS','38 ans','/assets/lead2.jpg',
   '{"fr":"J''ai écrit sept fins. Aucune où tu restes.","en":"I wrote seven endings. None where you stay.","es":"Escribí siete finales. Ninguno en el que te quedas.","de":"Ich habe sieben Enden geschrieben. Keines, in dem du bleibst.","ar":"كتبتُ سبع نهايات. ولا واحدة تبقين فيها."}',
   'La pause après « sept ».', 3),
  ('yaya','YAYA','74 ans','/assets/lead4.jpg',
   '{"fr":"Reste. Le reste, on s''occupe de demain.","en":"Stay. The rest can wait until tomorrow.","es":"Quédate. Lo demás lo arreglamos mañana.","de":"Bleib. Den Rest schaffen wir morgen.","ar":"ابقي. والباقي نتولاه غداً."}',
   'Lente et chaude, deux secondes de silence après.', 4)
) as v(key,name,age_label,img_path,line,notes,sort)
where c.slug = 'trente-secondes'
on conflict (casting_id, key) do nothing;
