-- 0004: one-time codes (OTP), family contacts, boarding and exeat, exam seating and invigilation, inventory and clearance,
-- clubs and duty roster, moderated communities, competency/CSL portfolio. Additive only.

-- Who the school may contact about a learner. OTP codes go ONLY to these, never to whoever is typing.
CREATE TABLE learner_contacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id),
  learner_id uuid NOT NULL REFERENCES learners(id),
  kind text NOT NULL CHECK (kind IN ('email','phone')),
  value text NOT NULL CHECK (length(value) BETWEEN 5 AND 120),
  label text CHECK (label IS NULL OR length(label) <= 40),
  created_by uuid REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX learner_contacts_unique ON learner_contacts (learner_id, kind, lower(value));

CREATE TABLE otp_challenges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  purpose text NOT NULL CHECK (purpose IN ('parent_link','student_login','student_reset')),
  school_id uuid NOT NULL REFERENCES schools(id),
  learner_id uuid NOT NULL REFERENCES learners(id),
  user_id uuid REFERENCES users(id),
  code_hash text NOT NULL,
  sent_to text[] NOT NULL DEFAULT '{}',          -- masked, for display
  expires_at timestamptz NOT NULL,
  attempts int NOT NULL DEFAULT 0,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX otp_recent ON otp_challenges (learner_id, purpose, created_at DESC);

ALTER TABLE guardian_links ADD COLUMN verified_via text CHECK (verified_via IS NULL OR verified_via IN ('admin','otp','school'));
ALTER TABLE learner_activation_codes ADD COLUMN kind text NOT NULL DEFAULT 'activate' CHECK (kind IN ('activate','reset'));

ALTER TABLE school_features DROP CONSTRAINT school_features_module_check;
ALTER TABLE school_features ADD CONSTRAINT school_features_module_check CHECK (module IN
  ('progress','exams','materials','timetable','attendance','notices','pathways','fees','letters','assistant','boarding','clubs','community','portfolio','clearance','seating'));

-- ---- Boarding roll call and exeat ----
ALTER TABLE learners ADD COLUMN boarding boolean NOT NULL DEFAULT false;
CREATE TABLE roll_calls (
  school_id uuid NOT NULL REFERENCES schools(id),
  learner_id uuid NOT NULL REFERENCES learners(id),
  on_date date NOT NULL,
  session text NOT NULL CHECK (session IN ('morning','evening','night')),
  status text NOT NULL CHECK (status IN ('present','absent','sick_bay','exeat')),
  note text CHECK (note IS NULL OR length(note) <= 200),
  recorded_by uuid REFERENCES users(id), recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (learner_id, on_date, session)
);
CREATE TABLE exeat_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id),
  learner_id uuid NOT NULL REFERENCES learners(id),
  requested_by uuid NOT NULL REFERENCES users(id),
  kind text NOT NULL DEFAULT 'exeat' CHECK (kind IN ('exeat','sick_leave','other')),
  leave_on date NOT NULL, return_by date NOT NULL,
  reason text NOT NULL CHECK (length(reason) BETWEEN 3 AND 300),
  destination text CHECK (destination IS NULL OR length(destination) <= 120),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','departed','returned','cancelled')),
  decided_by uuid REFERENCES users(id), decided_at timestamptz, decision_note text,
  departed_at timestamptz, returned_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (return_by >= leave_on)
);

-- ---- Exam seating and invigilation ----
CREATE TABLE exam_papers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id),
  term_id uuid NOT NULL REFERENCES terms(id),
  title text NOT NULL CHECK (length(title) BETWEEN 2 AND 100),
  stream_id uuid NOT NULL REFERENCES streams(id),
  learning_area_id uuid NOT NULL REFERENCES cur_learning_areas(id),
  paper_date date NOT NULL, starts_at time NOT NULL, ends_at time NOT NULL,
  CHECK (ends_at > starts_at)
);
CREATE TABLE exam_seats (
  paper_id uuid NOT NULL REFERENCES exam_papers(id) ON DELETE CASCADE,
  learner_id uuid NOT NULL REFERENCES learners(id),
  room_id uuid NOT NULL REFERENCES rooms(id),
  seat_no int NOT NULL CHECK (seat_no > 0),
  PRIMARY KEY (paper_id, learner_id),
  UNIQUE (paper_id, room_id, seat_no)
);
CREATE TABLE exam_invigilators (
  paper_id uuid NOT NULL REFERENCES exam_papers(id) ON DELETE CASCADE,
  room_id uuid NOT NULL REFERENCES rooms(id),
  teacher_user_id uuid NOT NULL REFERENCES users(id),
  PRIMARY KEY (paper_id, room_id, teacher_user_id)
);
CREATE TABLE exam_plans (
  school_id uuid NOT NULL REFERENCES schools(id), term_id uuid NOT NULL REFERENCES terms(id),
  generated_at timestamptz NOT NULL DEFAULT now(), generated_by uuid REFERENCES users(id),
  conflicts jsonb NOT NULL DEFAULT '[]'::jsonb, published_at timestamptz,
  PRIMARY KEY (school_id, term_id)
);

-- ---- Inventory and clearance ----
CREATE TABLE inventory_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id),
  kind text NOT NULL CHECK (kind IN ('textbook','lab','library','other')),
  title text NOT NULL CHECK (length(title) BETWEEN 2 AND 120),
  code text CHECK (code IS NULL OR length(code) <= 40),
  total_qty int NOT NULL CHECK (total_qty >= 0),
  replacement_cents bigint CHECK (replacement_cents IS NULL OR replacement_cents >= 0),
  UNIQUE (school_id, title)
);
CREATE TABLE inventory_loans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id),
  item_id uuid NOT NULL REFERENCES inventory_items(id),
  learner_id uuid NOT NULL REFERENCES learners(id),
  qty int NOT NULL DEFAULT 1 CHECK (qty > 0),
  issued_on date NOT NULL, due_on date,
  returned_on date, condition_note text CHECK (condition_note IS NULL OR length(condition_note) <= 200),
  issued_by uuid REFERENCES users(id), received_by uuid REFERENCES users(id),
  CHECK (returned_on IS NULL OR returned_on >= issued_on)
);
CREATE INDEX loans_open ON inventory_loans (learner_id) WHERE returned_on IS NULL;

-- ---- Clubs and duty roster ----
CREATE TABLE clubs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id),
  name text NOT NULL CHECK (length(name) BETWEEN 2 AND 80),
  kind text NOT NULL DEFAULT 'club' CHECK (kind IN ('club','sport','house','other')),
  patron_user_id uuid REFERENCES users(id), meets text CHECK (meets IS NULL OR length(meets) <= 120),
  UNIQUE (school_id, name)
);
CREATE TABLE club_members (
  club_id uuid NOT NULL REFERENCES clubs(id) ON DELETE CASCADE,
  learner_id uuid NOT NULL REFERENCES learners(id),
  role text NOT NULL DEFAULT 'member' CHECK (length(role) <= 30),
  joined_on date NOT NULL DEFAULT current_date,
  PRIMARY KEY (club_id, learner_id)
);
CREATE TABLE duty_roster (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id),
  duty_date date NOT NULL,
  duty text NOT NULL CHECK (length(duty) BETWEEN 2 AND 60),
  teacher_user_id uuid NOT NULL REFERENCES users(id),
  note text CHECK (note IS NULL OR length(note) <= 200),
  UNIQUE (school_id, duty_date, duty)
);

-- ---- Moderated communities ----
CREATE TABLE community_spaces (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id),
  kind text NOT NULL CHECK (kind IN ('class_parents','teachers')),
  stream_id uuid REFERENCES streams(id),
  name text NOT NULL CHECK (length(name) BETWEEN 2 AND 80),
  locked boolean NOT NULL DEFAULT false,
  CHECK ((kind = 'class_parents') = (stream_id IS NOT NULL))
);
CREATE UNIQUE INDEX community_one_per_class ON community_spaces (stream_id) WHERE stream_id IS NOT NULL;
CREATE UNIQUE INDEX community_one_teachers ON community_spaces (school_id) WHERE kind = 'teachers';
CREATE TABLE community_posts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  space_id uuid NOT NULL REFERENCES community_spaces(id) ON DELETE CASCADE,
  author_user_id uuid NOT NULL REFERENCES users(id),
  body text NOT NULL CHECK (length(body) BETWEEN 1 AND 1000),
  status text NOT NULL DEFAULT 'visible' CHECK (status IN ('visible','hidden')),
  hidden_by uuid REFERENCES users(id), hidden_reason text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX community_posts_space ON community_posts (space_id, created_at DESC);
CREATE TABLE community_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  post_id uuid NOT NULL REFERENCES community_posts(id) ON DELETE CASCADE,
  reporter_user_id uuid NOT NULL REFERENCES users(id),
  reason text NOT NULL CHECK (length(reason) BETWEEN 3 AND 200),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (post_id, reporter_user_id)
);
CREATE TABLE community_mutes (
  space_id uuid NOT NULL REFERENCES community_spaces(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id),
  until timestamptz NOT NULL, reason text, muted_by uuid REFERENCES users(id),
  PRIMARY KEY (space_id, user_id)
);

-- ---- Competency / CSL portfolio ----
CREATE TABLE portfolio_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id),
  learner_id uuid NOT NULL REFERENCES learners(id),
  kind text NOT NULL CHECK (kind IN ('csl_project','competency_evidence','reflection')),
  title text NOT NULL CHECK (length(title) BETWEEN 2 AND 120),
  body text NOT NULL DEFAULT '' CHECK (length(body) <= 6000),
  learning_area_id uuid REFERENCES cur_learning_areas(id),
  competency text CHECK (competency IS NULL OR length(competency) <= 60),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','submitted','reviewed')),
  teacher_feedback text CHECK (teacher_feedback IS NULL OR length(teacher_feedback) <= 1000),
  reviewed_by uuid REFERENCES users(id), reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
