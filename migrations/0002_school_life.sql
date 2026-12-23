-- ElimuTecH 0002: exams and grading, class materials and assignments, timetable, attendance, notices, fees ledger, school pathways.
-- Additive only. Does not alter 0001 objects.

-- ---- Grading schemes: chosen by each school. Bands are lower bounds, so there are no gaps or overlaps. ----
CREATE TABLE grading_schemes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id),
  name text NOT NULL,
  preset text,                          -- 'four_level_example' | 'eight_level_reported' | NULL for custom
  source_note text NOT NULL DEFAULT '', -- where the thresholds came from; never implies official status
  is_default boolean NOT NULL DEFAULT false,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (school_id, name)
);
CREATE UNIQUE INDEX grading_default_one ON grading_schemes (school_id) WHERE is_default;
CREATE TABLE grading_bands (
  scheme_id uuid NOT NULL REFERENCES grading_schemes(id) ON DELETE CASCADE,
  level_code text NOT NULL,
  category text NOT NULL CHECK (category IN ('EE','ME','AE','BE')),
  min_pct numeric(5,2) NOT NULL CHECK (min_pct >= 0 AND min_pct <= 100),
  points int NOT NULL CHECK (points >= 0),
  PRIMARY KEY (scheme_id, level_code),
  UNIQUE (scheme_id, min_pct)
);

-- ---- Exams and marks ----
CREATE TABLE exams (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id),
  term_id uuid NOT NULL REFERENCES terms(id),
  stream_id uuid NOT NULL REFERENCES streams(id),
  learning_area_id uuid NOT NULL REFERENCES cur_learning_areas(id),
  scheme_id uuid NOT NULL REFERENCES grading_schemes(id),
  title text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('opener','cat','midterm','endterm','mock','other')),
  exam_date date,
  out_of numeric(7,2) NOT NULL CHECK (out_of > 0),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published')),
  published_by uuid REFERENCES users(id),
  published_at timestamptz,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX exams_stream_idx ON exams (school_id, stream_id, term_id);
CREATE TABLE exam_marks (
  exam_id uuid NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  learner_id uuid NOT NULL REFERENCES learners(id),
  state text NOT NULL CHECK (state IN ('scored','absent','not_sat','missing')),
  score numeric(7,2),
  remark text CHECK (remark IS NULL OR length(remark) <= 400),
  -- Frozen at publication so later scheme edits never change a published result.
  graded_level text, graded_category text, graded_points int, graded_pct numeric(6,2),
  updated_by uuid REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (exam_id, learner_id),
  CHECK ((state = 'scored') = (score IS NOT NULL)),   -- absent / not sat / missing can never carry a score or become zero
  CHECK (score IS NULL OR score >= 0)
);
CREATE TABLE exam_mark_changes (
  id bigserial PRIMARY KEY,
  exam_id uuid NOT NULL, learner_id uuid NOT NULL,
  old_state text, old_score numeric(7,2), new_state text, new_score numeric(7,2),
  reason text, changed_by uuid, at timestamptz NOT NULL DEFAULT now()
);

-- ---- Class materials: notes and assignments ----
CREATE TABLE materials (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id),
  stream_id uuid NOT NULL REFERENCES streams(id),
  learning_area_id uuid NOT NULL REFERENCES cur_learning_areas(id),
  kind text NOT NULL CHECK (kind IN ('note','assignment')),
  title text NOT NULL,
  body text NOT NULL DEFAULT '' CHECK (length(body) <= 8000),
  due_on date,
  max_score numeric(6,2),
  outcome_id uuid REFERENCES cur_outcomes(id),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','archived')),
  created_by uuid NOT NULL REFERENCES users(id),
  published_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX materials_stream_idx ON materials (school_id, stream_id, status);
CREATE TABLE material_files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  material_id uuid NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
  school_id uuid NOT NULL REFERENCES schools(id),
  storage_key text NOT NULL, original_name text NOT NULL, mime text NOT NULL, size_bytes int NOT NULL, sha256 text NOT NULL,
  scan_status text NOT NULL DEFAULT 'quarantined' CHECK (scan_status IN ('quarantined','clean','rejected')),
  uploaded_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE submissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id),
  material_id uuid NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
  learner_id uuid NOT NULL REFERENCES learners(id),
  body text NOT NULL DEFAULT '' CHECK (length(body) <= 6000),
  storage_key text, original_name text, mime text, size_bytes int, sha256 text,
  scan_status text CHECK (scan_status IN ('quarantined','clean','rejected')),
  submitted_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted','returned')),
  score numeric(6,2), feedback text CHECK (feedback IS NULL OR length(feedback) <= 800),
  returned_by uuid REFERENCES users(id), returned_at timestamptz,
  UNIQUE (material_id, learner_id)
);

-- ---- Timetable. Clashes are impossible at the database level (unique per class and per teacher per slot). ----
CREATE TABLE timetable_periods (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id),
  idx int NOT NULL CHECK (idx BETWEEN 1 AND 20),
  label text NOT NULL,
  starts_at time NOT NULL, ends_at time NOT NULL CHECK (ends_at > starts_at),
  is_break boolean NOT NULL DEFAULT false,
  UNIQUE (school_id, idx)
);
CREATE TABLE timetable_requirements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id),
  academic_year_id uuid NOT NULL REFERENCES academic_years(id),
  stream_id uuid NOT NULL REFERENCES streams(id),
  learning_area_id uuid NOT NULL REFERENCES cur_learning_areas(id),
  lessons_per_week int NOT NULL CHECK (lessons_per_week BETWEEN 1 AND 15),
  UNIQUE (academic_year_id, stream_id, learning_area_id)
);
CREATE TABLE timetable_slots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id),
  academic_year_id uuid NOT NULL REFERENCES academic_years(id),
  stream_id uuid NOT NULL REFERENCES streams(id),
  learning_area_id uuid NOT NULL REFERENCES cur_learning_areas(id),
  teacher_user_id uuid NOT NULL REFERENCES users(id),
  day int NOT NULL CHECK (day BETWEEN 1 AND 5),
  period_id uuid NOT NULL REFERENCES timetable_periods(id),
  room text,
  UNIQUE (academic_year_id, stream_id, day, period_id),
  UNIQUE (academic_year_id, teacher_user_id, day, period_id)
);
CREATE TABLE timetable_status (
  school_id uuid NOT NULL REFERENCES schools(id),
  academic_year_id uuid NOT NULL REFERENCES academic_years(id),
  published_at timestamptz, published_by uuid REFERENCES users(id),
  PRIMARY KEY (school_id, academic_year_id)
);

-- ---- Attendance: recorded as facts, never scored ----
CREATE TABLE attendance (
  school_id uuid NOT NULL REFERENCES schools(id),
  learner_id uuid NOT NULL REFERENCES learners(id),
  on_date date NOT NULL,
  stream_id uuid NOT NULL REFERENCES streams(id),
  status text NOT NULL CHECK (status IN ('present','absent','late','excused')),
  note text CHECK (note IS NULL OR length(note) <= 200),
  recorded_by uuid REFERENCES users(id),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (learner_id, on_date)
);

-- ---- Notices ----
CREATE TABLE announcements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id),
  audience text NOT NULL CHECK (audience IN ('all','guardians','learners','staff')),
  stream_id uuid REFERENCES streams(id),
  title text NOT NULL, body text NOT NULL CHECK (length(body) <= 3000),
  expires_on date,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ---- Fees ledger: records only. No payment processing, no gateway, no card or phone-money data. ----
CREATE TABLE fee_invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id),
  learner_id uuid NOT NULL REFERENCES learners(id),
  term_id uuid REFERENCES terms(id),
  description text NOT NULL,
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE fee_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id),
  learner_id uuid NOT NULL REFERENCES learners(id),
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  method text NOT NULL CHECK (method IN ('cash','bank','mobile_money','other')),
  reference text CHECK (reference IS NULL OR length(reference) <= 60),
  received_on date NOT NULL,
  recorded_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ---- Which Senior School pathways THIS school offers (a school need not offer every pathway) ----
CREATE TABLE school_pathways (
  school_id uuid NOT NULL REFERENCES schools(id),
  pathway_code text NOT NULL CHECK (pathway_code IN ('STEM','SOCIAL_SCIENCES','ARTS_SPORTS')),
  offered boolean NOT NULL DEFAULT false,
  note text CHECK (note IS NULL OR length(note) <= 300),
  updated_by uuid REFERENCES users(id), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (school_id, pathway_code)
);
