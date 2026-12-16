CREATE TABLE IF NOT EXISTS dataset_assets (
  dataset_id UUID NOT NULL REFERENCES datasets(id) ON DELETE CASCADE,
  version_number INTEGER NOT NULL,
  raw_object_key TEXT,
  parquet_object_key TEXT NOT NULL,
  row_count BIGINT NOT NULL DEFAULT 0,
  parquet_size_bytes BIGINT NOT NULL DEFAULT 0,
  checksum_sha256 CHAR(64),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY(dataset_id, version_number),
  FOREIGN KEY(dataset_id, version_number)
    REFERENCES dataset_versions(dataset_id, version_number) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS analytics_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  requested_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  dataset_id UUID REFERENCES datasets(id) ON DELETE CASCADE,
  source_ingestion_job_id UUID REFERENCES ingestion_jobs(id) ON DELETE SET NULL,
  job_type VARCHAR(24) NOT NULL CHECK (job_type IN ('materialize','transform','export','benchmark')),
  status VARCHAR(20) NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','processing','completed','failed')),
  file_path TEXT,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  result JSONB,
  error_message VARCHAR(1000),
  attempts SMALLINT NOT NULL DEFAULT 0,
  locked_at TIMESTAMPTZ,
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_analytics_jobs_queue
  ON analytics_jobs(status, created_at)
  WHERE status IN ('queued','processing');
CREATE INDEX IF NOT EXISTS idx_analytics_jobs_workspace_created
  ON analytics_jobs(workspace_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_analytics_jobs_active_materialize
  ON analytics_jobs(dataset_id)
  WHERE job_type='materialize' AND status IN ('queued','processing') AND dataset_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_dataset_assets_parquet
  ON dataset_assets(parquet_object_key);
