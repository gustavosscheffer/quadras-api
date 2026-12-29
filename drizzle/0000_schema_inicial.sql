-- API de quadras: schema inicial (PostgreSQL 14+)
-- Módulos 1 a 3: quadras e reservas, professores e turmas, reposição e convites.

CREATE EXTENSION IF NOT EXISTS btree_gist;

-- Tipos -----------------------------------------------------------------

CREATE TYPE member_role       AS ENUM ('owner', 'manager', 'reception');
CREATE TYPE booking_kind      AS ENUM ('rental', 'class', 'block', 'tournament');
CREATE TYPE booking_status    AS ENUM ('pending', 'confirmed', 'canceled', 'expired');
CREATE TYPE enrollment_plan   AS ENUM ('monthly', 'package', 'single');
CREATE TYPE enrollment_status AS ENUM ('active', 'paused', 'ended');
CREATE TYPE session_status    AS ENUM ('scheduled', 'done', 'canceled');
CREATE TYPE attendance_origin AS ENUM ('enrollment', 'makeup', 'invitation');
CREATE TYPE attendance_status AS ENUM ('expected', 'present', 'absent', 'canceled');
CREATE TYPE invitation_status AS ENUM ('pending', 'accepted', 'declined', 'expired');

-- Pessoas e arenas ------------------------------------------------------

CREATE TABLE users (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name          text NOT NULL,
  email         text NOT NULL,
  password_hash text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_key ON users (lower(email));

CREATE TABLE arenas (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name       text NOT NULL,
  slug       text NOT NULL UNIQUE,
  timezone   text NOT NULL DEFAULT 'America/Sao_Paulo',
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Equipe da arena. Professor e aluno têm tabelas próprias.
CREATE TABLE arena_members (
  arena_id bigint NOT NULL REFERENCES arenas ON DELETE CASCADE,
  user_id  bigint NOT NULL REFERENCES users  ON DELETE CASCADE,
  role     member_role NOT NULL,
  PRIMARY KEY (arena_id, user_id)
);

CREATE TABLE sports (
  id   smallint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name text NOT NULL UNIQUE
);

-- Quadras ---------------------------------------------------------------

CREATE TABLE courts (
  id       bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  arena_id bigint NOT NULL REFERENCES arenas ON DELETE CASCADE,
  name     text NOT NULL,
  covered  boolean NOT NULL DEFAULT false,
  active   boolean NOT NULL DEFAULT true,
  UNIQUE (arena_id, name),
  UNIQUE (id, arena_id)            -- alvo das FKs compostas
);

CREATE TABLE court_sports (
  court_id bigint   NOT NULL REFERENCES courts ON DELETE CASCADE,
  sport_id smallint NOT NULL REFERENCES sports,
  PRIMARY KEY (court_id, sport_id)
);

-- weekday: 0 = domingo ... 6 = sábado, no fuso da arena
CREATE TABLE opening_hours (
  id        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  arena_id  bigint   NOT NULL REFERENCES arenas ON DELETE CASCADE,
  weekday   smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),
  opens_at  time NOT NULL,
  closes_at time NOT NULL,
  CHECK (closes_at > opens_at)
);

CREATE TABLE price_rules (
  id                   bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  court_id             bigint   NOT NULL REFERENCES courts ON DELETE CASCADE,
  weekday              smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),
  starts_at            time NOT NULL,
  ends_at              time NOT NULL,
  price_per_hour_cents integer NOT NULL CHECK (price_per_hour_cents >= 0),
  CHECK (ends_at > starts_at)
);

-- Alunos e professores --------------------------------------------------

-- O cadastro pertence à arena. user_id é opcional: a recepção pode
-- cadastrar alguém que ainda não tem conta no app.
CREATE TABLE students (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  arena_id        bigint NOT NULL REFERENCES arenas ON DELETE CASCADE,
  user_id         bigint REFERENCES users ON DELETE SET NULL,
  name            text NOT NULL,
  phone           text,
  accepts_invites boolean NOT NULL DEFAULT true,
  active          boolean NOT NULL DEFAULT true,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (arena_id, user_id),
  UNIQUE (id, arena_id)
);

CREATE TABLE student_levels (
  student_id bigint   NOT NULL REFERENCES students ON DELETE CASCADE,
  sport_id   smallint NOT NULL REFERENCES sports,
  level      smallint NOT NULL CHECK (level BETWEEN 1 AND 5), -- 1 iniciante, 5 avançado
  PRIMARY KEY (student_id, sport_id)
);

-- O professor é global: a mesma pessoa pode atender em várias arenas.
CREATE TABLE teachers (
  id      bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id bigint NOT NULL UNIQUE REFERENCES users,
  bio     text
);

CREATE TABLE arena_teachers (
  arena_id   bigint NOT NULL REFERENCES arenas   ON DELETE CASCADE,
  teacher_id bigint NOT NULL REFERENCES teachers ON DELETE CASCADE,
  active     boolean NOT NULL DEFAULT true,
  PRIMARY KEY (arena_id, teacher_id)
);

-- "Pertence aos dois": o vínculo do aluno com o professor existe dentro
-- de uma arena. As FKs compostas impedem misturar arenas diferentes.
CREATE TABLE teacher_students (
  arena_id   bigint NOT NULL,
  teacher_id bigint NOT NULL,
  student_id bigint NOT NULL,
  notes      text,                 -- observações visíveis só a este professor
  since      date NOT NULL DEFAULT current_date,
  ended_at   date,
  PRIMARY KEY (teacher_id, student_id),
  FOREIGN KEY (arena_id, teacher_id) REFERENCES arena_teachers (arena_id, teacher_id),
  FOREIGN KEY (student_id, arena_id) REFERENCES students (id, arena_id) ON DELETE CASCADE
);
CREATE INDEX teacher_students_student_idx ON teacher_students (student_id);

-- Reservas --------------------------------------------------------------

-- Tudo que ocupa uma quadra passa por aqui: locação, aula, bloqueio, torneio.
CREATE TABLE bookings (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  arena_id    bigint NOT NULL,
  court_id    bigint NOT NULL,
  kind        booking_kind   NOT NULL,
  status      booking_status NOT NULL DEFAULT 'pending',
  period      tstzrange NOT NULL,
  booked_by   bigint REFERENCES users,
  price_cents integer NOT NULL DEFAULT 0 CHECK (price_cents >= 0),
  expires_at  timestamptz,         -- prazo de pagamento de uma reserva pendente
  created_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (court_id, arena_id) REFERENCES courts (id, arena_id),
  UNIQUE (id, arena_id, period),
  -- [início, fim): uma reserva 18h-19h não conflita com outra 19h-20h
  CHECK (NOT isempty(period) AND lower_inc(period) AND NOT upper_inc(period)
         AND NOT lower_inf(period) AND NOT upper_inf(period)),
  CONSTRAINT bookings_no_overlap
    EXCLUDE USING gist (court_id WITH =, period WITH &&)
    WHERE (status IN ('pending', 'confirmed'))
);
CREATE INDEX bookings_pending_idx ON bookings (expires_at) WHERE status = 'pending';

-- Turmas e aulas --------------------------------------------------------

CREATE TABLE class_groups (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  arena_id         bigint   NOT NULL,
  teacher_id       bigint   NOT NULL,
  court_id         bigint   NOT NULL,
  sport_id         smallint NOT NULL REFERENCES sports,
  name             text     NOT NULL,
  min_level        smallint NOT NULL CHECK (min_level BETWEEN 1 AND 5),
  max_level        smallint NOT NULL CHECK (max_level BETWEEN 1 AND 5),
  capacity         smallint NOT NULL CHECK (capacity > 0),
  weekday          smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),
  starts_at        time     NOT NULL,
  duration_minutes smallint NOT NULL DEFAULT 60 CHECK (duration_minutes > 0),
  active           boolean  NOT NULL DEFAULT true,
  CHECK (max_level >= min_level),
  UNIQUE (id, arena_id),
  FOREIGN KEY (arena_id, teacher_id) REFERENCES arena_teachers (arena_id, teacher_id),
  FOREIGN KEY (court_id, arena_id)   REFERENCES courts (id, arena_id)
);

CREATE TABLE enrollments (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  arena_id       bigint NOT NULL,
  class_group_id bigint NOT NULL,
  student_id     bigint NOT NULL,
  plan           enrollment_plan   NOT NULL,
  status         enrollment_status NOT NULL DEFAULT 'active',
  started_on     date NOT NULL DEFAULT current_date,
  ended_on       date,
  FOREIGN KEY (class_group_id, arena_id) REFERENCES class_groups (id, arena_id),
  FOREIGN KEY (student_id, arena_id)     REFERENCES students (id, arena_id)
);
CREATE UNIQUE INDEX enrollments_current_key
  ON enrollments (class_group_id, student_id) WHERE status <> 'ended';

-- Uma aula em uma data. teacher_id e capacity são copiados da turma para
-- permitir professor substituto ou aula com lotação diferente.
CREATE TABLE class_sessions (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  arena_id       bigint NOT NULL,
  class_group_id bigint NOT NULL,
  teacher_id     bigint NOT NULL,
  booking_id     bigint NOT NULL UNIQUE,
  period         tstzrange NOT NULL,
  capacity       smallint NOT NULL CHECK (capacity > 0),
  status         session_status NOT NULL DEFAULT 'scheduled',
  UNIQUE (id, arena_id),
  FOREIGN KEY (class_group_id, arena_id) REFERENCES class_groups (id, arena_id),
  FOREIGN KEY (arena_id, teacher_id)     REFERENCES arena_teachers (arena_id, teacher_id),
  -- remarcar a reserva remarca a aula
  FOREIGN KEY (booking_id, arena_id, period)
    REFERENCES bookings (id, arena_id, period) ON UPDATE CASCADE,
  -- o professor não dá duas aulas ao mesmo tempo, nem em arenas diferentes
  CONSTRAINT sessions_teacher_no_overlap
    EXCLUDE USING gist (teacher_id WITH =, period WITH &&)
    WHERE (status = 'scheduled')
);

-- Lista da aula: alunos fixos, reposições e convidados.
CREATE TABLE attendances (
  arena_id   bigint NOT NULL,
  session_id bigint NOT NULL,
  student_id bigint NOT NULL,
  origin     attendance_origin NOT NULL,
  status     attendance_status NOT NULL DEFAULT 'expected',
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, student_id),
  FOREIGN KEY (session_id, arena_id) REFERENCES class_sessions (id, arena_id),
  FOREIGN KEY (student_id, arena_id) REFERENCES students (id, arena_id)
);
CREATE INDEX attendances_student_idx ON attendances (student_id);

-- Reposição e convites --------------------------------------------------

CREATE TABLE makeup_credits (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  arena_id          bigint NOT NULL,
  student_id        bigint NOT NULL,
  origin_session_id bigint NOT NULL,
  used_session_id   bigint,
  expires_at        timestamptz NOT NULL,
  UNIQUE (student_id, origin_session_id),  -- uma falta gera no máximo um crédito
  UNIQUE (student_id, used_session_id),    -- uma aula consome no máximo um crédito
  FOREIGN KEY (student_id, arena_id)        REFERENCES students (id, arena_id),
  FOREIGN KEY (origin_session_id, arena_id) REFERENCES class_sessions (id, arena_id),
  FOREIGN KEY (used_session_id, arena_id)   REFERENCES class_sessions (id, arena_id)
);

CREATE TABLE invitations (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  arena_id     bigint NOT NULL,
  session_id   bigint NOT NULL,
  student_id   bigint NOT NULL,
  score        smallint NOT NULL,
  reasons      text[] NOT NULL DEFAULT '{}', -- por que o aluno foi sugerido
  status       invitation_status NOT NULL DEFAULT 'pending',
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  responded_at timestamptz,
  UNIQUE (session_id, student_id),
  FOREIGN KEY (session_id, arena_id) REFERENCES class_sessions (id, arena_id),
  FOREIGN KEY (student_id, arena_id) REFERENCES students (id, arena_id)
);
CREATE INDEX invitations_pending_idx ON invitations (expires_at) WHERE status = 'pending';
CREATE INDEX invitations_student_idx ON invitations (student_id, created_at);
