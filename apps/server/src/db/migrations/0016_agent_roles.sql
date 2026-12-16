-- ADR-0040: persist the role profile for every durable Run (subagent roles only).
-- Legacy runs are normalized to the worker role, which holds no subagent dispatch capability.
ALTER TABLE runs
  ADD COLUMN agent_role TEXT NOT NULL DEFAULT 'worker'
  CHECK (agent_role IN ('worker', 'coordinator', 'verifier'));
