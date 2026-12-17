-- Ailora SQLite Forward Migration (0030_role_layers.sql)
-- A18: converge model_usage.layer from the legacy five-layer labels to role attribution
-- (main | worker | verifier | steward). Existing rows are mapped in-place; legacy backups
-- restored later are normalized on read by ModelGateway.getUsageBreakdown as well.
-- @requires-foreign-keys-off

CREATE TABLE model_usage_new (
  id TEXT PRIMARY KEY,
  run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
  plane TEXT NOT NULL CHECK (plane IN ('interaction', 'orchestrator', 'capabilities', 'steward')),
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL,
  cost_usd REAL NOT NULL,
  created_at TEXT NOT NULL,
  layer TEXT NOT NULL DEFAULT 'main' CHECK (layer IN ('main', 'worker', 'verifier', 'steward')),
  cache_status TEXT NOT NULL DEFAULT 'unknown' CHECK (cache_status IN ('hit', 'miss', 'unknown')),
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  thinking_tokens INTEGER NOT NULL DEFAULT 0,
  cache_break_reason TEXT,
  reasoning_effort TEXT
) STRICT;

INSERT INTO model_usage_new (
  id, run_id, plane, provider, model, input_tokens, output_tokens, cache_read_tokens,
  latency_ms, cost_usd, created_at, layer, cache_status, cache_write_tokens,
  thinking_tokens, cache_break_reason, reasoning_effort
)
SELECT
  id, run_id, plane, provider, model, input_tokens, output_tokens, cache_read_tokens,
  latency_ms, cost_usd, created_at,
  CASE layer
    WHEN 'chat' THEN 'main'
    WHEN 'router' THEN 'main'
    WHEN 'worker' THEN 'worker'
    WHEN 'watch' THEN 'steward'
    WHEN 'attention' THEN 'steward'
    WHEN 'main' THEN 'main'
    WHEN 'verifier' THEN 'verifier'
    WHEN 'steward' THEN 'steward'
    ELSE 'steward'
  END,
  cache_status, cache_write_tokens, thinking_tokens, cache_break_reason, reasoning_effort
FROM model_usage;

DROP VIEW IF EXISTS v_run_cost;
DROP TABLE model_usage;
ALTER TABLE model_usage_new RENAME TO model_usage;

CREATE INDEX IF NOT EXISTS idx_usage_created ON model_usage(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_usage_layer_created ON model_usage(layer, created_at DESC);

CREATE VIEW v_run_cost AS
SELECT
  run_id,
  COUNT(*) AS call_count,
  COALESCE(SUM(input_tokens), 0) AS total_input_tokens,
  COALESCE(SUM(output_tokens), 0) AS total_output_tokens,
  COALESCE(SUM(cache_read_tokens), 0) AS total_cache_read_tokens,
  COALESCE(SUM(cache_write_tokens), 0) AS total_cache_write_tokens,
  COALESCE(SUM(thinking_tokens), 0) AS total_thinking_tokens,
  COALESCE(SUM(cost_usd), 0.0) AS total_cost_usd,
  MAX(created_at) AS last_usage_at
FROM model_usage
WHERE run_id IS NOT NULL
GROUP BY run_id;
