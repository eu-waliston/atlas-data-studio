ALTER TABLE dataset_versions
  ADD COLUMN IF NOT EXISTS raw_object_key TEXT,
  ADD COLUMN IF NOT EXISTS storage_object_key TEXT,
  ADD COLUMN IF NOT EXISTS storage_format VARCHAR(20);
CREATE INDEX IF NOT EXISTS idx_dataset_versions_storage ON dataset_versions(dataset_id,version_number) WHERE storage_object_key IS NOT NULL;
CREATE TABLE IF NOT EXISTS dataset_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  dataset_id UUID NOT NULL REFERENCES datasets(id) ON DELETE CASCADE,
  requested_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  job_type VARCHAR(20) NOT NULL CHECK(job_type IN ('transform','export')),
  version_number INTEGER NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  status VARCHAR(20) NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','processing','completed','failed')),
  result_object_key TEXT,
  result_filename VARCHAR(255),
  processed_rows BIGINT NOT NULL DEFAULT 0,
  error_message VARCHAR(1000),
  attempts SMALLINT NOT NULL DEFAULT 0,
  locked_at TIMESTAMPTZ,
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_dataset_jobs_queue ON dataset_jobs(status,created_at) WHERE status IN ('queued','processing');
CREATE INDEX IF NOT EXISTS idx_dataset_jobs_workspace_created ON dataset_jobs(workspace_id,created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_dataset_jobs_one_active_per_dataset
  ON dataset_jobs(dataset_id)
  WHERE status IN ('queued','processing');
