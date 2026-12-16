ALTER TABLE datasets ADD COLUMN IF NOT EXISTS current_version INTEGER NOT NULL DEFAULT 1;

CREATE TABLE IF NOT EXISTS dataset_versions (
  dataset_id UUID NOT NULL REFERENCES datasets(id) ON DELETE CASCADE,
  version_number INTEGER NOT NULL,
  parent_version INTEGER,
  columns JSONB NOT NULL,
  row_count INTEGER NOT NULL,
  description VARCHAR(240) NOT NULL,
  transformations JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY(dataset_id, version_number),
  FOREIGN KEY(dataset_id, parent_version)
    REFERENCES dataset_versions(dataset_id, version_number) ON DELETE CASCADE
    DEFERRABLE INITIALLY DEFERRED
);

INSERT INTO dataset_versions(dataset_id,version_number,parent_version,columns,row_count,description,created_by)
SELECT id,1,NULL,columns,row_count,'Importação inicial',created_by
FROM datasets
ON CONFLICT(dataset_id,version_number) DO NOTHING;

ALTER TABLE dataset_rows ADD COLUMN IF NOT EXISTS version_number INTEGER NOT NULL DEFAULT 1;
ALTER TABLE dataset_rows DROP CONSTRAINT IF EXISTS dataset_rows_dataset_id_row_index_key;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname='dataset_rows_dataset_version_row_unique'
  ) THEN
    ALTER TABLE dataset_rows ADD CONSTRAINT dataset_rows_dataset_version_row_unique
      UNIQUE(dataset_id,version_number,row_index);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname='dataset_rows_version_fk'
  ) THEN
    ALTER TABLE dataset_rows ADD CONSTRAINT dataset_rows_version_fk
      FOREIGN KEY(dataset_id,version_number)
      REFERENCES dataset_versions(dataset_id,version_number) ON DELETE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_dataset_rows_version_row
  ON dataset_rows(dataset_id,version_number,row_index);
