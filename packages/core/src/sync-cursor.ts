import type { EventLogEntry } from '@ailora/protocol';

export interface SyncApplyResult {
  readonly accepted: readonly EventLogEntry[];
  readonly lastSeq: number;
  readonly gapDetected: boolean;
  readonly missingFromSeq: number | null;
}

export interface SyncResetInstruction {
  readonly requiresFullResync: boolean;
  readonly reason: 'cursor_expired' | 'none';
}

/**
 * Tracks monotonic `event_log.seq` cursors, deduplicates replays, and signals `410` snapshot resyncs.
 */
export class SyncCursorTracker {
  private lastSeq: number;

  constructor(initialSeq = 0) {
    if (!Number.isInteger(initialSeq) || initialSeq < 0) {
      throw new RangeError(`Invalid initial sequence number: ${initialSeq}`);
    }
    this.lastSeq = initialSeq;
  }

  get currentSeq(): number {
    return this.lastSeq;
  }

  reset(newSeq = 0): void {
    if (!Number.isInteger(newSeq) || newSeq < 0) {
      throw new RangeError(`Invalid reset sequence number: ${newSeq}`);
    }
    this.lastSeq = newSeq;
  }

  applyBatch(events: readonly EventLogEntry[]): SyncApplyResult {
    const ordered = [...events].sort((a, b) => a.seq - b.seq);
    const accepted: EventLogEntry[] = [];
    let gapDetected = false;
    let missingFromSeq: number | null = null;

    for (const event of ordered) {
      if (event.seq <= this.lastSeq) {
        continue;
      }
      if (event.seq > this.lastSeq + 1) {
        gapDetected = true;
        if (missingFromSeq === null) {
          missingFromSeq = this.lastSeq + 1;
        }
        // Hold cursor before gap so caller can fetch missing range via /api/sync/events?since_seq=N.
        break;
      }
      this.lastSeq = event.seq;
      accepted.push(event);
    }

    return {
      accepted,
      lastSeq: this.lastSeq,
      gapDetected,
      missingFromSeq,
    };
  }

  evaluateHttpStatus(status: number): SyncResetInstruction {
    if (status === 410) {
      this.lastSeq = 0;
      return { requiresFullResync: true, reason: 'cursor_expired' };
    }
    return { requiresFullResync: false, reason: 'none' };
  }
}
