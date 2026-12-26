-- 0003: control centre. Additive only: no existing table loses a column, no existing contract changes.

-- Short code a student types with their admission number (admission numbers are only unique inside one school).
ALTER TABLE schools ADD COLUMN login_code text CHECK (login_code IS NULL OR login_code ~ '^[a-z0-9][a-z0-9-]{1,30}$');
CREATE UNIQUE INDEX schools_login_code ON schools (login_code) WHERE login_code IS NOT NULL;

-- One-time codes the school hands to a learner so they can set their own password (admission-number login).
CREATE TABLE learner_activation_codes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id),
  learner_id uuid NOT NULL REFERENCES learners(id),
  code_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  attempts int NOT NULL DEFAULT 0,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX activation_open ON learner_activation_codes (learner_id) WHERE used_at IS NULL;

-- A parent asks to be linked. Nothing is visible until a school administrator approves.
CREATE TABLE link_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id),
  learner_id uuid NOT NULL REFERENCES learners(id),
  guardian_user_id uuid NOT NULL REFERENCES users(id),
  relationship text NOT NULL CHECK (length(relationship) BETWEEN 2 AND 40),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','withdrawn')),
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_by uuid REFERENCES users(id), decided_at timestamptz, decision_note text
);
CREATE UNIQUE INDEX link_requests_open ON link_requests (learner_id, guardian_user_id) WHERE status = 'pending';

-- Admin switches for what each dashboard shows. A missing row means "on".
CREATE TABLE school_features (
  school_id uuid NOT NULL REFERENCES schools(id),
  audience text NOT NULL CHECK (audience IN ('parent','learner','teacher')),
  module text NOT NULL CHECK (module IN ('progress','exams','materials','timetable','attendance','notices','pathways','fees','letters','assistant')),
  enabled boolean NOT NULL,
  updated_by uuid REFERENCES users(id), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (school_id, audience, module)
);

-- Fee promises ("pledges"). Records only; no money moves through ElimuTecH.
CREATE TABLE fee_pledges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id),
  learner_id uuid NOT NULL REFERENCES learners(id),
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  promised_on date NOT NULL,
  note text CHECK (note IS NULL OR length(note) <= 300),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','kept','missed','cancelled')),
  created_by uuid REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now()
);

-- Letters from the school or a teacher, to one learner's family or a whole class.
CREATE TABLE letters (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id),
  learner_id uuid REFERENCES learners(id),
  stream_id uuid REFERENCES streams(id),
  title text NOT NULL CHECK (length(title) BETWEEN 3 AND 120),
  body text NOT NULL CHECK (length(body) BETWEEN 3 AND 4000),
  signed_by text NOT NULL,
  created_by uuid REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((learner_id IS NOT NULL) <> (stream_id IS NOT NULL))
);

-- Timetable engine inputs.
CREATE TABLE teacher_profiles (
  school_id uuid NOT NULL REFERENCES schools(id), user_id uuid NOT NULL REFERENCES users(id),
  max_lessons_per_week int NOT NULL DEFAULT 30 CHECK (max_lessons_per_week BETWEEN 1 AND 60),
  PRIMARY KEY (school_id, user_id)
);
CREATE TABLE teacher_qualifications (
  school_id uuid NOT NULL REFERENCES schools(id), teacher_user_id uuid NOT NULL REFERENCES users(id),
  learning_area_id uuid NOT NULL REFERENCES cur_learning_areas(id),
  PRIMARY KEY (school_id, teacher_user_id, learning_area_id)
);
-- Rows are the times a teacher can NOT teach. No row means available.
CREATE TABLE teacher_unavailable (
  school_id uuid NOT NULL REFERENCES schools(id), teacher_user_id uuid NOT NULL REFERENCES users(id),
  day int NOT NULL CHECK (day BETWEEN 1 AND 5), period_id uuid NOT NULL REFERENCES timetable_periods(id) ON DELETE CASCADE,
  PRIMARY KEY (school_id, teacher_user_id, day, period_id)
);
CREATE TABLE rooms (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 30), capacity int CHECK (capacity IS NULL OR capacity > 0),
  UNIQUE (school_id, name)
);
ALTER TABLE timetable_slots ADD COLUMN pinned boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX timetable_room_unique ON timetable_slots (academic_year_id, room, day, period_id) WHERE room IS NOT NULL;

-- Review of corrections made after results were published.
ALTER TABLE exam_mark_changes ADD COLUMN review_status text NOT NULL DEFAULT 'pending' CHECK (review_status IN ('pending','approved','reverted'));
ALTER TABLE exam_mark_changes ADD COLUMN reviewed_by uuid, ADD COLUMN reviewed_at timestamptz, ADD COLUMN review_note text;

-- School database connector: where data comes from, and an honest log of each run.
CREATE TABLE data_sources (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id),
  name text NOT NULL CHECK (length(name) BETWEEN 2 AND 60),
  kind text NOT NULL CHECK (kind IN ('csv','rest')),
  mapping jsonb NOT NULL DEFAULT '{}'::jsonb,   -- target field -> source column / JSON key
  config jsonb NOT NULL DEFAULT '{}'::jsonb,    -- never holds secrets; REST tokens come from environment variables named here
  created_by uuid REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (school_id, name)
);
CREATE TABLE sync_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id),
  source_id uuid REFERENCES data_sources(id),
  mode text NOT NULL CHECK (mode IN ('dry_run','apply')),
  status text NOT NULL CHECK (status IN ('ok','failed')),
  stats jsonb NOT NULL DEFAULT '{}'::jsonb, error text,
  started_by uuid REFERENCES users(id), started_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz
);
