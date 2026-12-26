-- 0005: two more connector kinds. Additive: widens one CHECK constraint, changes no data.
ALTER TABLE data_sources DROP CONSTRAINT IF EXISTS data_sources_kind_check;
ALTER TABLE data_sources ADD CONSTRAINT data_sources_kind_check CHECK (kind IN ('csv','rest','sql','sftp'));
