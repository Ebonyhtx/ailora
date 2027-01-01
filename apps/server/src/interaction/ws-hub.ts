import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  safeJsonParse,
  type AgentMessageKind,
  type AgentMessageRole,
  type EventLogEntry,
  type PresenceState,
  type ProgressState,
  type RunLane,
  type RunLiveActivity,
  type RunStatus,
  type SubagentPausedReason,
  type SubagentTemplate,
  type ThreadInboxKind,
  type ThreadInboxStatus,
  type WsServerFrame,
} from '@ailora/protocol';

export interface WsSendSink {
  send(data: string): void;
  close?(code?: number, reason?: string): void;
  readonly readyState: number;
}

const WS_READY_STATE_OPEN = 1;
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

interface RawEventRow {
  readonly seq: number;
  readonly event_type: EventLogEntry['event_type'];
  readonly entity_type: string;
  readonly entity_id: string;
  readonly payload_json: string;
  readonly is_tombstone: number;
  readonly created_at: string;
}

/**
 * Manages live WebSocket subscribers, monotonic SQLite `event_log` catchup,
 * ephemeral presence/stream deltas, and 30-day cursor expiration detection.
 */
export class RealtimeWsHub {
  private readonly clients = new Set<WsSendSink>();
  private lastBroadcastSeq = 0;
  private runLiveActivityProvider: ((runId: string) => RunLiveActivity | null) | null = null;
  private progressFrame: Extract<WsServerFrame, { kind: 'progress.state' }> = {
    kind: 'progress.state',
    state: 'idle',
    updated_at: new Date().toISOString(),
    active_run_id: null,
  };

  constructor(private readonly db: DatabaseSync) {
    const maxRow = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM event_log')
      .get() as {
      max_seq: number;
    };
    this.lastBroadcastSeq = maxRow.max_seq;
  }

  addClient(ws: WsSendSink): void {
    this.clients.add(ws);
  }

  removeClient(ws: WsSendSink): void {
    this.clients.delete(ws);
  }

  get clientCount(): number {
    return this.clients.size;
  }

  /** Returns the current monotonic `event_log` high-water sequence number in O(1). */
  getLatestSeq(): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM event_log').get() as
      { max_seq: number } | undefined;
    return row?.max_seq ?? 0;
  }

  /**
   * Replays events strictly after `sinceSeq`, enforcing 410 `ERR_SYNC_CURSOR_EXPIRED` when
   * client cursor predates the 30-day delta window or retained `event_log` floor.
   */
  readEventsSince(
    sinceSeq: number,
    options: { readonly limit?: number | undefined; readonly nowMs?: number | undefined } = {},
  ): readonly EventLogEntry[] {
    if (!Number.isInteger(sinceSeq) || sinceSeq < 0) {
      throw new AiloraError('ERR_VALIDATION', 'since_seq must be a non-negative integer');
    }

    const nowMs = options.nowMs ?? Date.now();
    const limit = Math.min(500, Math.max(1, options.limit ?? 200));

    if (sinceSeq > 0) {
      const bounds = this.db
        .prepare('SELECT MIN(seq) AS min_seq, MAX(seq) AS max_seq FROM event_log')
        .get() as { min_seq: number | null; max_seq: number | null };

      if (bounds.min_seq !== null && sinceSeq < bounds.min_seq - 1) {
        throw new AiloraError(
          'ERR_SYNC_CURSOR_EXPIRED',
          `Sync cursor ${sinceSeq} predates retained event floor (${bounds.min_seq}); full snapshot resync required`,
        );
      }

      // If the client is already at the exact high-water head, zero events were missed even if
      // the instance was idle for >30 days (avoids infinite 4410 loop after fresh bootstrap).
      if (bounds.max_seq !== null && sinceSeq === bounds.max_seq) {
        return [];
      }

      const cursorRow = this.db
        .prepare('SELECT created_at FROM event_log WHERE seq = ?')
        .get(sinceSeq) as { created_at: string } | undefined;
      if (cursorRow) {
        const cursorAge = nowMs - Date.parse(cursorRow.created_at);
        if (Number.isFinite(cursorAge) && cursorAge > THIRTY_DAYS_MS) {
          throw new AiloraError(
            'ERR_SYNC_CURSOR_EXPIRED',
            'Sync cursor older than 30 days; full snapshot resync required',
          );
        }
      }
    }

    const rows = this.db
      .prepare(
        `SELECT seq, event_type, entity_type, entity_id, payload_json, is_tombstone, created_at
         FROM event_log
         WHERE seq > ?
         ORDER BY seq ASC
         LIMIT ?`,
      )
      .all(sinceSeq, limit) as unknown as RawEventRow[];

    return rows.map((row) => ({
      seq: row.seq,
      event_type: row.event_type,
      entity_type: row.entity_type,
      entity_id: row.entity_id,
      payload: safeJsonParse<Record<string, unknown>>(row.payload_json),
      is_tombstone: row.is_tombstone === 1,
      created_at: row.created_at,
    }));
  }

  broadcastFrame(frame: WsServerFrame): void {
    const encoded = JSON.stringify(frame);
    for (const client of this.clients) {
      if (client.readyState !== WS_READY_STATE_OPEN) continue;
      try {
        client.send(encoded);
      } catch {
        this.clients.delete(client);
      }
    }
  }

  emitPresence(state: PresenceState, nowIso = new Date().toISOString()): void {
    this.broadcastFrame({
      kind: 'presence.state',
      state,
      updated_at: nowIso,
    });
  }

  emitProgress(
    state: ProgressState,
    nowIso = new Date().toISOString(),
    activeRunId: string | null = null,
  ): void {
    this.progressFrame = {
      kind: 'progress.state',
      state,
      updated_at: nowIso,
      active_run_id: activeRunId,
    };
    this.broadcastFrame(this.progressFrame);
  }

  getProgressFrame(): Extract<WsServerFrame, { kind: 'progress.state' }> {
    return { ...this.progressFrame };
  }

  broadcastRunActivity(activity: RunLiveActivity): void {
    this.broadcastFrame({
      kind: 'run.activity',
      activity,
    });
  }

  emitInboxUpdated(input: {
    readonly threadId: string;
    readonly inboxItemId: string;
    readonly inboxKind: ThreadInboxKind;
    readonly status: ThreadInboxStatus;
    readonly pendingCount: number;
    readonly updatedAt?: string | undefined;
  }): void {
    this.broadcastFrame({
      kind: 'inbox.updated',
      thread_id: input.threadId,
      inbox_item_id: input.inboxItemId,
      inbox_kind: input.inboxKind,
      status: input.status,
      pending_count: Math.max(0, Math.trunc(input.pendingCount)),
      updated_at: input.updatedAt ?? new Date().toISOString(),
    });
  }

  emitSubagentStatus(input: {
    readonly threadId: string;
    readonly runId: string;
    readonly subagentName?: string | null | undefined;
    readonly template?: SubagentTemplate | null | undefined;
    readonly lane?: RunLane | undefined;
    readonly status: RunStatus;
    readonly pausedReason?: SubagentPausedReason | null | undefined;
    readonly cumulativeSteps?: number | undefined;
    readonly resumeSegments?: number | undefined;
    readonly stepBudgetSegment?: number | undefined;
    readonly activeCount: number;
    readonly errorSummary?: string | undefined;
    readonly updatedAt?: string | undefined;
  }): void {
    const errorSummary =
      typeof input.errorSummary === 'string' && input.errorSummary.trim().length > 0
        ? input.errorSummary.trim().slice(0, 400)
        : undefined;
    this.broadcastFrame({
      kind: 'subagent.status',
      thread_id: input.threadId,
      run_id: input.runId,
      ...(input.subagentName !== undefined ? { subagent_name: input.subagentName } : {}),
      ...(input.template !== undefined ? { template: input.template } : {}),
      ...(input.lane !== undefined ? { lane: input.lane } : {}),
      status: input.status,
      ...(input.pausedReason !== undefined ? { paused_reason: input.pausedReason } : {}),
      ...(input.cumulativeSteps !== undefined
        ? { cumulative_steps: Math.max(0, Math.trunc(input.cumulativeSteps)) }
        : {}),
      ...(input.resumeSegments !== undefined
        ? { resume_segments: Math.max(0, Math.trunc(input.resumeSegments)) }
        : {}),
      ...(input.stepBudgetSegment !== undefined
        ? { step_budget_segment: Math.max(1, Math.trunc(input.stepBudgetSegment)) }
        : {}),
      active_count: Math.max(0, Math.trunc(input.activeCount)),
      ...(errorSummary !== undefined ? { error_summary: errorSummary } : {}),
      updated_at: input.updatedAt ?? new Date().toISOString(),
    });
  }

  emitSubagentMessage(input: {
    readonly threadId: string;
    readonly runId: string;
    readonly messageId: string;
    readonly subagentName?: string | null | undefined;
    readonly fromRole: AgentMessageRole;
    readonly toRole: AgentMessageRole;
    readonly messageKind: AgentMessageKind;
    readonly summaryPreview?: string | undefined;
    readonly createdAt?: string | undefined;
  }): void {
    const summaryPreview =
      typeof input.summaryPreview === 'string' && input.summaryPreview.trim().length > 0
        ? input.summaryPreview.trim().slice(0, 400)
        : undefined;
    this.broadcastFrame({
      kind: 'subagent.message',
      thread_id: input.threadId,
      run_id: input.runId,
      message_id: input.messageId,
      ...(input.subagentName !== undefined ? { subagent_name: input.subagentName } : {}),
      from_role: input.fromRole,
      to_role: input.toRole,
      message_kind: input.messageKind,
      ...(summaryPreview !== undefined ? { summary_preview: summaryPreview } : {}),
      created_at: input.createdAt ?? new Date().toISOString(),
    });
  }

  setRunLiveActivityProvider(provider: ((runId: string) => RunLiveActivity | null) | null): void {
    this.runLiveActivityProvider = provider;
  }

  getRunLiveActivity(runId: string): RunLiveActivity | null {
    try {
      return this.runLiveActivityProvider?.(runId) ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Flushes any new `event_log` rows written since the last pump sequentially to connected clients.
   * Uses direct internal catchup (no external-client 30-day cursor expiration) and clamps forward
   * if `event_log` pruning advanced `MIN(seq)` past `lastBroadcastSeq` (ADR-0111).
   */
  flushPendingEvents(): number {
    const bounds = this.db
      .prepare('SELECT MIN(seq) AS min_seq, MAX(seq) AS max_seq FROM event_log')
      .get() as { min_seq: number | null; max_seq: number | null } | undefined;
    const minSeq = bounds?.min_seq ?? null;
    const maxSeq = bounds?.max_seq ?? null;
    if (maxSeq === null || maxSeq <= this.lastBroadcastSeq) {
      return 0;
    }
    if (minSeq !== null && this.lastBroadcastSeq < minSeq - 1) {
      this.lastBroadcastSeq = minSeq - 1;
    }

    const batchSize = 200;
    const maxBatchesPerFlush = 25;
    let totalSent = 0;
    const stmt = this.db.prepare(
      `SELECT seq, event_type, entity_type, entity_id, payload_json, is_tombstone, created_at
       FROM event_log
       WHERE seq > ?
       ORDER BY seq ASC
       LIMIT ?`,
    );

    for (let batch = 0; batch < maxBatchesPerFlush; batch += 1) {
      const rows = stmt.all(this.lastBroadcastSeq, batchSize) as unknown as RawEventRow[];
      if (rows.length === 0) break;
      for (const row of rows) {
        const event: EventLogEntry = {
          seq: row.seq,
          event_type: row.event_type,
          entity_type: row.entity_type,
          entity_id: row.entity_id,
          payload: safeJsonParse<Record<string, unknown>>(row.payload_json),
          is_tombstone: row.is_tombstone === 1,
          created_at: row.created_at,
        };
        this.broadcastFrame({ kind: 'event', event });
        this.lastBroadcastSeq = event.seq;
        totalSent += 1;
      }
      if (rows.length < batchSize) break;
    }
    return totalSent;
  }

  pingAll(nowMs = Date.now()): void {
    this.broadcastFrame({ kind: 'pong', ts: nowMs });
  }

  /** Closes all live WebSocket clients cleanly during graceful server shutdown (ADR-0111). */
  closeAll(code = 1001, reason = 'Server shutting down'): void {
    for (const client of [...this.clients]) {
      try {
        client.close?.(code, reason);
      } catch {
        // Ignore sockets already closed.
      }
      this.clients.delete(client);
    }
  }
}
