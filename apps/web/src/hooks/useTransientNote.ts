import { useCallback, useEffect, useRef, useState } from 'react';

export interface TransientNoteAction {
  readonly label: string;
  readonly onAction: () => void;
}

export interface UseTransientNoteResult {
  readonly transientNote: string | null;
  readonly transientAction: TransientNoteAction | null;
  readonly showTransientNote: (text: string, action?: TransientNoteAction | undefined) => void;
  readonly clearTransientNote: () => void;
}

export function useTransientNote(): UseTransientNoteResult {
  const [transientNote, setTransientNote] = useState<string | null>(null);
  const [transientAction, setTransientAction] = useState<TransientNoteAction | null>(null);
  const noteTimerRef = useRef<number | null>(null);

  const clearTransientNote = useCallback(() => {
    if (noteTimerRef.current !== null) {
      window.clearTimeout(noteTimerRef.current);
      noteTimerRef.current = null;
    }
    setTransientNote(null);
    setTransientAction(null);
  }, []);

  const showTransientNote = useCallback(
    (text: string, action?: TransientNoteAction | undefined) => {
      setTransientNote(text);
      setTransientAction(action ?? null);
      if (noteTimerRef.current !== null) {
        window.clearTimeout(noteTimerRef.current);
      }
      noteTimerRef.current = window.setTimeout(
        () => {
          setTransientNote(null);
          setTransientAction(null);
          noteTimerRef.current = null;
        },
        action ? 5200 : 2800,
      );
    },
    [],
  );

  useEffect(
    () => () => {
      if (noteTimerRef.current !== null) {
        window.clearTimeout(noteTimerRef.current);
        noteTimerRef.current = null;
      }
    },
    [],
  );

  return {
    transientNote,
    transientAction,
    showTransientNote,
    clearTransientNote,
  };
}
