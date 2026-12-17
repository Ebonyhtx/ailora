-- Ailora SQLite Forward Migration (0032_steering_convergence.sql)
-- Steering, watch and attention convergence (ADR-0059):
-- 1. `router_signals` is the sole durable steering transport (`worker.steer`); historical
--    pending non-steer advisory signals (`watch.*`, `run.dispatch`, `worker.cancel`, ...)
--    have no runtime consumer and are closed so no dead pending rows remain.
--    `attention.run_completed` rows are left untouched here because the ADR-0043 N+1
--    compatibility cutover archives them verbatim before marking them done.
-- 2. `run_steers` was created as a scaffolded steering inbox in migration 0005 and never
--    received a runtime reader/writer. Drop the empty table now that checkpoint recovery
--    reuses `router_signals(worker.steer)`.

UPDATE router_signals
SET status = 'done',
    processed_at = COALESCE(processed_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE status IN ('pending', 'processing')
  AND signal_type NOT IN ('worker.steer', 'attention.run_completed');

DROP TABLE IF EXISTS run_steers;
