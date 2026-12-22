-- ADR-0075 Phase 2: cache/usage observability attribution without altering existing rows.
-- Nullable additive column; legacy rows remain NULL and are reported as unknown.
ALTER TABLE model_usage ADD COLUMN usage_scope TEXT;
