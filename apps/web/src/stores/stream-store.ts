import { create } from 'zustand';

interface StreamStoreState {
  readonly byThread: Readonly<Record<string, string>>;
  setThreadStream: (threadId: string, text: string) => void;
  startThreadStream: (threadId: string) => void;
  appendThreadDelta: (threadId: string, delta: string) => void;
  clearThreadStream: (threadId: string) => void;
  resetAllStreams: () => void;
}

/**
 * Isolated Zustand store for high-frequency (20-60 Hz) assistant token streaming (ADR-0114).
 * Root `App` subscribes only to the boolean `byThread[activeThreadId] !== undefined` so
 * streaming tokens trigger zero full-tree re-renders or listener/timer teardowns.
 */
export const useStreamStore = create<StreamStoreState>((set) => ({
  byThread: {},
  setThreadStream: (threadId, text) =>
    set((state) =>
      state.byThread[threadId] === text
        ? state
        : { byThread: { ...state.byThread, [threadId]: text } },
    ),
  startThreadStream: (threadId) =>
    set((state) =>
      state.byThread[threadId] !== undefined
        ? state
        : { byThread: { ...state.byThread, [threadId]: '' } },
    ),
  appendThreadDelta: (threadId, delta) =>
    set((state) => ({
      byThread: {
        ...state.byThread,
        [threadId]: `${state.byThread[threadId] ?? ''}${delta}`,
      },
    })),
  clearThreadStream: (threadId) =>
    set((state) => {
      if (!(threadId in state.byThread)) return state;
      const next = { ...state.byThread };
      delete next[threadId];
      return { byThread: next };
    }),
  resetAllStreams: () => set({ byThread: {} }),
}));
