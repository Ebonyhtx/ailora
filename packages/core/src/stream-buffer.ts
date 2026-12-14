export type StreamLifecycleStatus = 'streaming' | 'completed' | 'stopped';

export interface StreamChunk {
  readonly streamId: string;
  readonly threadId: string;
  readonly chunkSeq: number;
  readonly text: string;
  readonly done: boolean;
  readonly replace?: boolean;
}

export interface StreamSnapshot {
  readonly streamId: string;
  readonly threadId: string;
  readonly status: StreamLifecycleStatus;
  readonly text: string;
  readonly nextExpectedChunkSeq: number;
}

interface MutableStreamState {
  readonly streamId: string;
  readonly threadId: string;
  status: StreamLifecycleStatus;
  text: string;
  nextExpectedChunkSeq: number;
  readonly buffered: Map<number, { text: string; done: boolean; replace: boolean }>;
  eofChunkSeq: number | null;
}

/**
 * Reassembles chunked direct-turn streams cleanly across WebSocket disconnects and reconnects.
 */
export class ResumableStreamAssembler {
  private readonly streams = new Map<string, MutableStreamState>();

  push(chunk: StreamChunk): StreamSnapshot {
    let state = this.streams.get(chunk.streamId);
    if (!state) {
      state = {
        streamId: chunk.streamId,
        threadId: chunk.threadId,
        status: 'streaming',
        text: '',
        nextExpectedChunkSeq: 0,
        buffered: new Map(),
        eofChunkSeq: null,
      };
      this.streams.set(chunk.streamId, state);
    }

    if (state.status !== 'streaming') {
      return this.toSnapshot(state);
    }

    if (chunk.chunkSeq < state.nextExpectedChunkSeq) {
      return this.toSnapshot(state);
    }

    if (chunk.done) {
      state.eofChunkSeq = chunk.chunkSeq;
    }

    if (!state.buffered.has(chunk.chunkSeq)) {
      state.buffered.set(chunk.chunkSeq, {
        text: chunk.text,
        done: chunk.done,
        replace: chunk.replace === true,
      });
    }

    while (state.buffered.has(state.nextExpectedChunkSeq)) {
      const next = state.buffered.get(state.nextExpectedChunkSeq);
      if (!next) break;
      state.buffered.delete(state.nextExpectedChunkSeq);
      state.text = next.replace ? next.text : state.text + next.text;
      if (next.done || state.eofChunkSeq === state.nextExpectedChunkSeq) {
        state.status = 'completed';
      }
      state.nextExpectedChunkSeq += 1;
      if (state.status !== 'streaming') {
        break;
      }
    }

    return this.toSnapshot(state);
  }

  markStopped(streamId: string): StreamSnapshot | null {
    const state = this.streams.get(streamId);
    if (!state) return null;
    if (state.status === 'streaming') {
      state.status = 'stopped';
      state.buffered.clear();
    }
    return this.toSnapshot(state);
  }

  get(streamId: string): StreamSnapshot | null {
    const state = this.streams.get(streamId);
    return state ? this.toSnapshot(state) : null;
  }

  private toSnapshot(state: MutableStreamState): StreamSnapshot {
    return {
      streamId: state.streamId,
      threadId: state.threadId,
      status: state.status,
      text: state.text,
      nextExpectedChunkSeq: state.nextExpectedChunkSeq,
    };
  }
}
