-- ElimuTecH education baseline. Applies to an EMPTY, separate database. It never references the DingaSoko marketplace schema.
-- Ids are UUIDs (gen_random_uuid is built into PostgreSQL 13+, including Neon).

-- ===== Identity, sessions, audit =====================================================================
CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL,
  name text NOT NULL,
  phone text,
  password_hash text NOT NULL,
  locale text NOT NULL DEFAULT 'en' CHECK (locale IN ('en','sw')),
  email_verified_at timestamptz,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended')),
  is_platform_operator boolean NOT NULL DEFAULT false,
  totp_secret text,
  totp_enabled_at timestamptz,
  failed_attempts int NOT NULL DEFAULT 0,
  locked_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_lower ON users (lower(email));

CREATE TABLE email_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose text NOT NULL CHECK (purpose IN ('verify_email','reset_password')),
  token_hash text NOT NULL,
  attempts int NOT NULL DEFAULT 0,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX email_tokens_user ON email_tokens (user_id, purpose);

CREATE TABLE sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  csrf_token text NOT NULL,
  mfa_verified boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);
CREATE INDEX sessions_user ON sessions (user_id);

CREATE TABLE schools (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  county text,
  knec_or_moe_code text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended')),
  -- digest_enabled: school policy for weekly digests. explain_enabled: "Explain this report" shown to guardians.
  settings jsonb NOT NULL DEFAULT '{"digest_enabled": false, "explain_enabled": true, "learner_access": false}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE school_memberships (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id),
  user_id uuid NOT NULL REFERENCES users(id),
  role text NOT NULL CHECK (role IN ('school_admin','assessment_lead','teacher','guardian','learner')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
  granted_by uuid REFERENCES users(id),
  expires_at timestamptz,
  revoked_at timestamptz,
  revoked_reason text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX memberships_active_unique ON school_memberships (school_id, user_id, role) WHERE status = 'active';
CREATE INDEX memberships_user ON school_memberships (user_id) WHERE status = 'active';

CREATE TABLE invitations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id),
  email text NOT NULL,
  role text NOT NULL CHECK (role IN ('school_admin','assessment_lead','teacher','guardian','learner')),
  token_hash text NOT NULL UNIQUE,
  invited_by uuid REFERENCES users(id),
  guardian_link_id uuid,           -- set for guardian invitations: accepting also activates this verified link
  learner_id uuid,                 -- set for learner invitations
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz,
  accepted_by uuid REFERENCES users(id),
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Append-only audit trail. Updates and deletes are blocked by trigger.
CREATE TABLE audit_events (
  id bigserial PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  actor_user_id uuid,
  school_id uuid,
  action text NOT NULL,
  target_type text,
  target_id text,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX audit_school_at ON audit_events (school_id, at DESC);
CREATE FUNCTION audit_immutable() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'audit_events is append-only'; END $$ LANGUAGE plpgsql;
CREATE TRIGGER audit_no_update BEFORE UPDATE OR DELETE ON audit_events FOR EACH ROW EXECUTE FUNCTION audit_immutable();

-- Exceptional platform-support access: justified, approved by the school, time-limited, read-only, audited.
CREATE TABLE support_access_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id),
  operator_user_id uuid NOT NULL REFERENCES users(id),
  justification text NOT NULL CHECK (length(justification) >= 20),
  status text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested','approved','denied','revoked')),
  approved_by uuid REFERENCES users(id),
  approved_at timestamptz,
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE support_tickets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  school_id uuid REFERENCES schools(id),
  subject text NOT NULL,
  body text NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','answered','closed')),
  reply text,
  replied_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE data_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id),
  requester_user_id uuid NOT NULL REFERENCES users(id),
  kind text NOT NULL CHECK (kind IN ('access','correction','deletion','objection')),
  learner_id uuid,
  details text NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_progress','completed','declined')),
  resolution text,
  resolved_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz
);

-- ===== School structure ==================================================================================
CREATE TABLE academic_years (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id),
  label text NOT NULL,
  starts_on date NOT NULL,
  ends_on date NOT NULL,
  UNIQUE (school_id, label)
);
CREATE TABLE terms (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id),
  academic_year_id uuid NOT NULL REFERENCES academic_years(id),
  name text NOT NULL,
  starts_on date NOT NULL,
  ends_on date NOT NULL,
  UNIQUE (academic_year_id, name)
);
CREATE TABLE grades (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id),
  name text NOT NULL,
  grade_code text NOT NULL CHECK (grade_code ~ '^(PP1|PP2|G([1-9]|1[0-2]))$'),
  stage text NOT NULL CHECK (stage IN ('pre_primary','lower_primary','upper_primary','junior_school','senior_school')),
  UNIQUE (school_id, grade_code)
);
CREATE TABLE streams (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id),
  grade_id uuid NOT NULL REFERENCES grades(id),
  name text NOT NULL,
  pathway_code text,  -- senior school only; a school need not offer every pathway
  UNIQUE (school_id, grade_id, name)
);

-- ===== Curriculum registry (versioned) ===================================================================
CREATE TABLE curriculum_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE,
  title text NOT NULL,
  publisher text NOT NULL,
  source_url text,
  published_on date,
  effective_from date,
  effective_to date,
  applies_to text NOT NULL,                 -- plain-language applicability, e.g. "Grade 4, 2026 cohort"
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','school_reviewed','verified','retired')),
  is_official boolean NOT NULL DEFAULT false,
  reviewer text,
  reviewed_on date,
  notes text,
  CHECK (NOT is_official OR (status = 'verified' AND source_url IS NOT NULL AND reviewer IS NOT NULL AND published_on IS NOT NULL))
);
CREATE TABLE core_competencies (
  code text PRIMARY KEY,
  name_en text NOT NULL,
  name_sw text NOT NULL,
  source_url text NOT NULL
);
CREATE TABLE rating_scales (
  code text PRIMARY KEY,
  name text NOT NULL,
  source_note text NOT NULL
);
CREATE TABLE rating_levels (
  scale_code text NOT NULL REFERENCES rating_scales(code),
  code text NOT NULL,
  rank int NOT NULL,
  label_en text NOT NULL,
  label_sw text NOT NULL,
  plain_en text NOT NULL,
  plain_sw text NOT NULL,
  PRIMARY KEY (scale_code, code)
);
CREATE TABLE cur_pathways (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  version_id uuid NOT NULL REFERENCES curriculum_versions(id),
  code text NOT NULL,
  name text NOT NULL,
  stage text NOT NULL DEFAULT 'senior_school',
  UNIQUE (version_id, code)
);
CREATE TABLE cur_learning_areas (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  version_id uuid NOT NULL REFERENCES curriculum_versions(id),
  code text NOT NULL,
  name_en text NOT NULL,
  name_sw text NOT NULL,
  stage text NOT NULL,
  grade_codes text[] NOT NULL,
  pathway_id uuid REFERENCES cur_pathways(id),
  UNIQUE (version_id, code)
);
CREATE TABLE cur_strands (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  learning_area_id uuid NOT NULL REFERENCES cur_learning_areas(id),
  code text NOT NULL,
  name_en text NOT NULL,
  name_sw text NOT NULL,
  UNIQUE (learning_area_id, code)
);
CREATE TABLE cur_substrands (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  strand_id uuid NOT NULL REFERENCES cur_strands(id),
  code text NOT NULL,
  name_en text NOT NULL,
  name_sw text NOT NULL,
  UNIQUE (strand_id, code)
);
CREATE TABLE cur_outcomes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  substrand_id uuid NOT NULL REFERENCES cur_substrands(id),
  code text NOT NULL,
  grade_code text NOT NULL,
  statement_en text NOT NULL,
  statement_sw text NOT NULL,
  UNIQUE (substrand_id, code)
);
-- Mapped only where the design supports the link; no blanket mapping.
CREATE TABLE outcome_competencies (
  outcome_id uuid NOT NULL REFERENCES cur_outcomes(id),
  competency_code text NOT NULL REFERENCES core_competencies(code),
  rationale text NOT NULL,
  PRIMARY KEY (outcome_id, competency_code)
);
CREATE TABLE cur_rubrics (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  outcome_id uuid NOT NULL REFERENCES cur_outcomes(id),
  scale_code text NOT NULL REFERENCES rating_scales(code),
  source_url text,
  UNIQUE (outcome_id)
);
CREATE TABLE cur_rubric_descriptors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rubric_id uuid NOT NULL REFERENCES cur_rubrics(id),
  level_code text NOT NULL,
  descriptor_en text NOT NULL,
  descriptor_sw text NOT NULL,
  UNIQUE (rubric_id, level_code)
);
-- School-reviewed suggestions for the home; shown with "what can we try next".
CREATE TABLE home_activities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  outcome_id uuid NOT NULL REFERENCES cur_outcomes(id),
  for_levels text[] NOT NULL DEFAULT '{AE,BE,ME,EE}',
  text_en text NOT NULL,
  text_sw text NOT NULL,
  materials_en text,
  materials_sw text,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved')),
  reviewed_by text
);

-- ===== Learners, enrolment, guardians ====================================================================
CREATE TABLE learners (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id),
  admission_no text NOT NULL,
  first_name text NOT NULL,
  last_name text NOT NULL,
  date_of_birth date,
  user_id uuid REFERENCES users(id),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','transferred','left')),
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (school_id, admission_no)
);
CREATE TABLE enrolments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id),
  learner_id uuid NOT NULL REFERENCES learners(id),
  academic_year_id uuid NOT NULL REFERENCES academic_years(id),
  grade_id uuid NOT NULL REFERENCES grades(id),
  stream_id uuid NOT NULL REFERENCES streams(id),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','ended')),
  UNIQUE (learner_id, academic_year_id)
);
CREATE TABLE subject_assignments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id),
  teacher_user_id uuid NOT NULL REFERENCES users(id),
  stream_id uuid NOT NULL REFERENCES streams(id),
  learning_area_id uuid NOT NULL REFERENCES cur_learning_areas(id),
  academic_year_id uuid NOT NULL REFERENCES academic_years(id),
  can_enrol boolean NOT NULL DEFAULT false,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX assignments_unique ON subject_assignments (teacher_user_id, stream_id, learning_area_id, academic_year_id) WHERE revoked_at IS NULL;

-- A parent can never claim a child by admission number. The school proposes, a school administrator verifies,
-- and the guardian accepts through an emailed invitation bound to the same email address.
CREATE TABLE guardian_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id),
  learner_id uuid NOT NULL REFERENCES learners(id),
  guardian_email text NOT NULL,
  guardian_user_id uuid REFERENCES users(id),
  relationship text NOT NULL,
  status text NOT NULL DEFAULT 'pending_verification' CHECK (status IN ('pending_verification','verified','rejected','revoked')),
  proposed_by uuid NOT NULL REFERENCES users(id),
  verified_by uuid REFERENCES users(id),
  verified_at timestamptz,
  accepted_at timestamptz,
  expires_at timestamptz,
  revoked_by uuid REFERENCES users(id),
  revoked_at timestamptz,
  revoke_reason text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX guardian_link_open ON guardian_links (learner_id, lower(guardian_email)) WHERE status IN ('pending_verification','verified');
CREATE INDEX guardian_links_user ON guardian_links (guardian_user_id) WHERE status = 'verified';

CREATE TABLE guardian_preferences (
  user_id uuid NOT NULL REFERENCES users(id),
  school_id uuid NOT NULL REFERENCES schools(id),
  digest_enabled boolean NOT NULL DEFAULT false,
  channel text NOT NULL DEFAULT 'email' CHECK (channel IN ('email','sms')),
  PRIMARY KEY (user_id, school_id)
);
CREATE TABLE notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  school_id uuid NOT NULL REFERENCES schools(id),
  kind text NOT NULL,
  channel text NOT NULL,
  status text NOT NULL CHECK (status IN ('sent','skipped','failed')),
  reason text,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ===== Assessment =======================================================================================
CREATE TABLE assessment_tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id),
  term_id uuid NOT NULL REFERENCES terms(id),
  stream_id uuid NOT NULL REFERENCES streams(id),
  learning_area_id uuid NOT NULL REFERENCES cur_learning_areas(id),
  title text NOT NULL,
  task_type text NOT NULL CHECK (task_type IN ('observation','project','practical','portfolio','written')),
  description text,
  due_on date,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE task_outcomes (
  task_id uuid NOT NULL REFERENCES assessment_tasks(id) ON DELETE CASCADE,
  outcome_id uuid NOT NULL REFERENCES cur_outcomes(id),
  PRIMARY KEY (task_id, outcome_id)
);
-- A judgement is one learner, one task, one outcome. "missing", "not_assessed" and "absent" are states of their own:
-- they are never stored as a level and never counted as low performance.
CREATE TABLE judgements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id),
  task_id uuid NOT NULL REFERENCES assessment_tasks(id),
  learner_id uuid NOT NULL REFERENCES learners(id),
  outcome_id uuid NOT NULL REFERENCES cur_outcomes(id),
  state text NOT NULL CHECK (state IN ('rated','missing','not_assessed','absent')),
  level_code text,
  feedback text,
  teacher_note text,        -- private to staff, never shown to guardians
  evidence_date date,
  recorded_by uuid NOT NULL REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (task_id, learner_id, outcome_id),
  CHECK ((state = 'rated') = (level_code IS NOT NULL))
);
-- Learner evidence (portfolio). Separate from the teacher library by design.
CREATE TABLE evidence_files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id),
  learner_id uuid NOT NULL REFERENCES learners(id),
  task_id uuid REFERENCES assessment_tasks(id),
  storage_key text NOT NULL,
  original_name text NOT NULL,
  mime text NOT NULL,
  size_bytes int NOT NULL,
  sha256 text NOT NULL,
  scan_status text NOT NULL DEFAULT 'quarantined' CHECK (scan_status IN ('quarantined','clean','rejected')),
  uploaded_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE csv_imports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id),
  kind text NOT NULL CHECK (kind IN ('learners','judgements')),
  status text NOT NULL DEFAULT 'previewed' CHECK (status IN ('previewed','committed','discarded')),
  content_hash text NOT NULL,
  context jsonb NOT NULL DEFAULT '{}'::jsonb,
  rows jsonb NOT NULL,
  valid_count int NOT NULL,
  error_count int NOT NULL,
  duplicate_of_import uuid,
  created_by uuid NOT NULL REFERENCES users(id),
  committed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ===== Reports: draft -> in_review -> published (corrections create a new version) =======================
CREATE TABLE reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id),
  learner_id uuid NOT NULL REFERENCES learners(id),
  term_id uuid NOT NULL REFERENCES terms(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (learner_id, term_id)
);
CREATE TABLE report_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  report_id uuid NOT NULL REFERENCES reports(id),
  school_id uuid NOT NULL REFERENCES schools(id),
  version_no int NOT NULL,
  state text NOT NULL CHECK (state IN ('draft','in_review','published','superseded')),
  content jsonb NOT NULL,              -- snapshot of judgements at generation time; the guardian sees this, not live rows
  teacher_summary text,
  correction_reason text,
  release_to_learner boolean NOT NULL DEFAULT false,
  created_by uuid NOT NULL REFERENCES users(id),
  submitted_by uuid REFERENCES users(id),
  reviewed_by uuid REFERENCES users(id),
  review_note text,
  published_by uuid REFERENCES users(id),
  published_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (report_id, version_no),
  CHECK (version_no = 1 OR correction_reason IS NOT NULL)
);
CREATE UNIQUE INDEX one_published_version ON report_versions (report_id) WHERE state = 'published';
CREATE FUNCTION published_content_immutable() RETURNS trigger AS $$
BEGIN
  IF OLD.state IN ('published','superseded') AND (NEW.content IS DISTINCT FROM OLD.content OR NEW.teacher_summary IS DISTINCT FROM OLD.teacher_summary) THEN
    RAISE EXCEPTION 'published report content cannot be edited; create a correction';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER report_content_lock BEFORE UPDATE ON report_versions FOR EACH ROW EXECUTE FUNCTION published_content_immutable();

CREATE TABLE explain_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid REFERENCES schools(id),
  kind text NOT NULL CHECK (kind IN ('meaning','next','limits','teacher_questions')),
  level_code text,
  lang text NOT NULL CHECK (lang IN ('en','sw')),
  body text NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved')),
  reviewed_by text
);

-- A school approves the wording and home activities it is willing to show its own guardians.
CREATE TABLE content_approvals (
  school_id uuid NOT NULL REFERENCES schools(id),
  kind text NOT NULL CHECK (kind IN ('template','home_activity')),
  content_id uuid NOT NULL,
  approved_by uuid NOT NULL REFERENCES users(id),
  approved_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (school_id, kind, content_id)
);

-- ===== Messages (guardian <-> school staff, per learner) =================================================
CREATE TABLE message_threads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id),
  learner_id uuid NOT NULL REFERENCES learners(id),
  subject text NOT NULL,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  thread_id uuid NOT NULL REFERENCES message_threads(id),
  sender_user_id uuid NOT NULL REFERENCES users(id),
  body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ===== Parent guide knowledge base (approved sources only) ===============================================
CREATE TABLE kb_sources (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title text NOT NULL,
  publisher text NOT NULL CHECK (publisher IN ('KICD','KNEC','Ministry of Education')),
  url text NOT NULL,
  published_on date,
  applicability text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','retired')),
  approved_by text,
  approved_on date,
  educator_evaluation text NOT NULL DEFAULT 'not_evaluated' CHECK (educator_evaluation IN ('not_evaluated','in_progress','passed'))
);
CREATE TABLE kb_chunks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id uuid NOT NULL REFERENCES kb_sources(id),
  lang text NOT NULL CHECK (lang IN ('en','sw')),
  locator text,                        -- section or page only where it is actually known
  topic text NOT NULL,
  body text NOT NULL,
  flagged boolean NOT NULL DEFAULT false,   -- set at ingest when text looks like an instruction to a model
  tsv tsvector GENERATED ALWAYS AS (to_tsvector('simple', topic || ' ' || body)) STORED
);
CREATE INDEX kb_chunks_tsv ON kb_chunks USING gin (tsv);
CREATE TABLE faq_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lang text NOT NULL CHECK (lang IN ('en','sw')),
  question text NOT NULL,
  answer text NOT NULL,
  chunk_id uuid NOT NULL REFERENCES kb_chunks(id),
  tsv tsvector GENERATED ALWAYS AS (to_tsvector('simple', question || ' ' || answer)) STORED
);
CREATE INDEX faq_tsv ON faq_entries USING gin (tsv);
-- No question text is stored. Only counts, so educators can see where the guide abstains.
CREATE TABLE guide_log (
  id bigserial PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  lang text NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('answered','abstained','refused')),
  source_id uuid
);

-- ===== Teacher research & resource hub ==================================================================
CREATE TABLE resources (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid REFERENCES schools(id),         -- NULL = official reference visible to all schools
  owner_user_id uuid REFERENCES users(id),
  kind text NOT NULL CHECK (kind IN ('lesson_plan','worksheet','project','rubric','research_note','reference_link')),
  origin text NOT NULL CHECK (origin IN ('official','teacher_created','licensed_third_party')),
  title text NOT NULL,
  description text NOT NULL DEFAULT '',
  body text NOT NULL DEFAULT '',
  language text NOT NULL CHECK (language IN ('en','sw','both')),
  licence text NOT NULL CHECK (licence IN ('official_link_only','school_owned','cc_by','cc_by_sa','cc_by_nc','permission_granted','all_rights_reserved_link_only')),
  rights_confirmed boolean NOT NULL DEFAULT false,
  rights_notes text,
  source_url text,
  grade_code text,
  learning_area_id uuid REFERENCES cur_learning_areas(id),
  strand_id uuid REFERENCES cur_strands(id),
  outcome_id uuid REFERENCES cur_outcomes(id),
  state text NOT NULL DEFAULT 'draft' CHECK (state IN ('draft','submitted','approved','published','withdrawn')),
  version_no int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  tsv tsvector GENERATED ALWAYS AS (to_tsvector('simple', title || ' ' || description || ' ' || body)) STORED,
  CHECK (owner_user_id IS NOT NULL OR origin = 'official'),
  CHECK (origin <> 'official' OR school_id IS NULL),
  CHECK (kind <> 'reference_link' OR source_url IS NOT NULL)
);
CREATE INDEX resources_tsv ON resources USING gin (tsv);
CREATE INDEX resources_filters ON resources (state, grade_code, learning_area_id);
CREATE TABLE resource_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  resource_id uuid NOT NULL REFERENCES resources(id),
  version_no int NOT NULL,
  snapshot jsonb NOT NULL,
  change_note text,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (resource_id, version_no)
);
CREATE TABLE resource_files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  resource_id uuid NOT NULL REFERENCES resources(id),
  storage_key text NOT NULL,
  original_name text NOT NULL,
  mime text NOT NULL,
  size_bytes int NOT NULL,
  sha256 text NOT NULL,
  scan_status text NOT NULL DEFAULT 'quarantined' CHECK (scan_status IN ('quarantined','clean','rejected')),
  uploaded_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE resource_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  resource_id uuid NOT NULL REFERENCES resources(id),
  version_no int NOT NULL,
  reviewer_id uuid NOT NULL REFERENCES users(id),
  decision text NOT NULL CHECK (decision IN ('approve','request_changes','reject')),
  feedback text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE takedown_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  resource_id uuid NOT NULL REFERENCES resources(id),
  requester_name text NOT NULL,
  requester_email text NOT NULL,
  claim text NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','upheld','dismissed')),
  resolved_by uuid REFERENCES users(id),
  resolution_note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz
);
CREATE TABLE collections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id uuid NOT NULL REFERENCES users(id),
  school_id uuid REFERENCES schools(id),
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE collection_items (
  collection_id uuid NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
  resource_id uuid NOT NULL REFERENCES resources(id),
  annotation text NOT NULL DEFAULT '',
  PRIMARY KEY (collection_id, resource_id)
);
CREATE TABLE task_resources (
  task_id uuid NOT NULL REFERENCES assessment_tasks(id) ON DELETE CASCADE,
  resource_id uuid NOT NULL REFERENCES resources(id),
  PRIMARY KEY (task_id, resource_id)
);

-- ===== Later-phase (feature flag "followups"): teacher-assigned follow-up actions ========================
CREATE TABLE follow_up_actions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id),
  learner_id uuid NOT NULL REFERENCES learners(id),
  report_id uuid REFERENCES reports(id),
  description text NOT NULL,
  check_in_on date NOT NULL,
  completed_at timestamptz,
  completion_note text,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
