import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ThemeId } from '@ailora/design-tokens';
import type { AppDeclaredAction, BoardBridgeEnvelope } from '@ailora/protocol';
import { ailoraApi } from '../../lib/api.js';
import { buildSandboxedBoardDocument, verifyBoardBridgeMessage } from '../../lib/board-bridge.js';
import type { CopyBundle } from '../../lib/i18n.js';
import type { AppIconSpec, BoardRecord, ComposerContextRef } from '../../lib/types.js';
import { parseBoardConfig, parseDeclaredActions } from '../collection-helpers.js';

export interface UseCollectionBoardBridgeOptions {
  readonly copy: CopyBundle;
  readonly resolvedTheme: ThemeId;
  readonly boards: readonly BoardRecord[];
  readonly selectedBoardId: string | null;
  readonly selectedItemId: string | null;
  readonly iframeRef: React.RefObject<HTMLIFrameElement | null>;
  readonly onCiteToChat: (seed: string | ComposerContextRef) => void;
  readonly onPatchBoard: (
    id: string,
    input: {
      title?: string | undefined;
      icon?: string | undefined;
      app_icon?: AppIconSpec | null | undefined;
      pinned_to_rail?: boolean | undefined;
      archived_to_home_at?: string | null | undefined;
      state?: Record<string, unknown> | undefined;
      state_replace?: boolean | undefined;
      delete_keys?: readonly string[] | undefined;
    },
  ) => Promise<void>;
  readonly onSetActionError: (msg: string | null) => void;
}

export function useCollectionBoardBridge({
  copy,
  resolvedTheme,
  boards,
  selectedBoardId,
  selectedItemId,
  iframeRef,
  onCiteToChat,
  onPatchBoard,
  onSetActionError,
}: UseCollectionBoardBridgeOptions) {
  const [pendingBoardActionId, setPendingBoardActionId] = useState<string | null>(null);
  const [busyBoardActionId, setBusyBoardActionId] = useState<string | null>(null);
  const pendingActionAckRef = useRef<((ok: boolean) => void) | null>(null);
  const [boardActionNotice, setBoardActionNotice] = useState<string | null>(null);

  const activeBoard =
    (selectedBoardId ? boards.find((b) => b.id === selectedBoardId) : null) ??
    (selectedItemId ? boards.find((b) => b.entry_library_item_id === selectedItemId) : null) ??
    null;
  const activeBoardCfg = useMemo(
    () => (activeBoard ? parseBoardConfig(activeBoard.config_json) : null),
    [activeBoard],
  );
  const activeBoardIsBundle = activeBoardCfg?.presentation_surface === 'app_bundle';
  const activeBoardHtml =
    activeBoardCfg?.html ?? (activeBoard ? `<p>${activeBoard.title}</p>` : '');
  const activeBoardActions = useMemo(
    () => (activeBoardCfg ? parseDeclaredActions(activeBoardCfg) : []),
    [activeBoardCfg],
  );
  const boardActionsKey = useMemo(() => JSON.stringify(activeBoardActions), [activeBoardActions]);

  const initialBoardStateRef = useRef<{
    readonly key: string;
    readonly state: Record<string, unknown>;
  }>({ key: '', state: {} });
  const boardRenderKey = activeBoard
    ? `${activeBoard.id}:${activeBoard.title}:${resolvedTheme}:${activeBoardHtml}:${boardActionsKey}`
    : '';
  if (!activeBoard) {
    if (initialBoardStateRef.current.key !== '') {
      initialBoardStateRef.current = { key: '', state: {} };
    }
  } else if (initialBoardStateRef.current.key !== boardRenderKey) {
    initialBoardStateRef.current = {
      key: boardRenderKey,
      state: activeBoardCfg?.state ?? {},
    };
  }

  const stableBoardSrcDoc = useMemo(() => {
    if (!activeBoard) return '';
    return buildSandboxedBoardDocument(
      activeBoard.id,
      activeBoard.title,
      activeBoardHtml,
      resolvedTheme,
      initialBoardStateRef.current.state,
      activeBoardActions,
    );
  }, [activeBoard?.id, activeBoard?.title, activeBoardHtml, resolvedTheme, activeBoardActions]);

  const resolvePendingActionAck = useCallback((ok: boolean) => {
    const ack = pendingActionAckRef.current;
    pendingActionAckRef.current = null;
    ack?.(ok);
  }, []);

  useEffect(() => () => resolvePendingActionAck(false), [resolvePendingActionAck]);

  const requestBoardAction = useCallback(
    async (action: AppDeclaredAction, skipConfirm = false): Promise<boolean> => {
      if (!activeBoard) return false;
      const needsConfirm = action.kind === 'external' || action.required_approval_class !== 'none';
      if (needsConfirm && !skipConfirm) {
        resolvePendingActionAck(false);
        setPendingBoardActionId(action.id);
        setBoardActionNotice(null);
        onSetActionError(null);
        return false;
      }
      if (!needsConfirm) resolvePendingActionAck(false);
      setPendingBoardActionId(null);
      onSetActionError(null);
      setBoardActionNotice(null);
      setBusyBoardActionId(action.id);
      try {
        await ailoraApi.triggerBoardAction(activeBoard.id, action.id);
        setBoardActionNotice(copy.collection.appActionStarted(action.label));
        return true;
      } catch {
        onSetActionError(copy.collectionActionFailed);
        return false;
      } finally {
        setBusyBoardActionId(null);
      }
    },
    [activeBoard, copy, onSetActionError, resolvePendingActionAck],
  );

  const activeBoardId = activeBoard?.id ?? null;

  useEffect(() => {
    if (activeBoardId) {
      resolvePendingActionAck(false);
      setPendingBoardActionId(null);
      setBusyBoardActionId(null);
      setBoardActionNotice(null);
    }
  }, [activeBoardId, resolvePendingActionAck]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const iframeWindow = iframeRef.current?.contentWindow ?? null;
      const envelope: BoardBridgeEnvelope | null = verifyBoardBridgeMessage(event, iframeWindow);
      if (!envelope) return;
      const ack = (ok: boolean) => {
        try {
          iframeWindow?.postMessage(
            { channel: 'ailora-board-v1-ack', request_id: envelope.request_id, ok },
            '*',
          );
        } catch {
          // Ignore postMessage ack errors if iframe navigated
        }
      };

      if (envelope.action === 'quote_to_chat') {
        const text = typeof envelope.payload?.text === 'string' ? envelope.payload.text : '';
        if (text) onCiteToChat(text);
        ack(true);
        return;
      }
      if (!activeBoard) return;
      if (envelope.action === 'app_action') {
        const actionId =
          typeof envelope.payload?.action_id === 'string' ? envelope.payload.action_id : '';
        const declared = activeBoardActions.find((action) => action.id === actionId);
        if (!declared) {
          ack(false);
          return;
        }
        const needsConfirm =
          declared.kind === 'external' || declared.required_approval_class !== 'none';
        if (needsConfirm) {
          resolvePendingActionAck(false);
          pendingActionAckRef.current = ack;
          setPendingBoardActionId(declared.id);
          setBoardActionNotice(null);
          onSetActionError(null);
          return;
        }
        void requestBoardAction(declared, true).then((accepted) => ack(accepted));
        return;
      }
      if (envelope.action === 'update_board_state') {
        void onPatchBoard(activeBoard.id, { state: envelope.payload ?? {} })
          .then(() => ack(true))
          .catch(() => ack(false));
        return;
      }
      if (envelope.action === 'kv_set') {
        const key = typeof envelope.payload?.key === 'string' ? envelope.payload.key.trim() : '';
        if (key) {
          void onPatchBoard(activeBoard.id, {
            state: { [key]: envelope.payload?.value ?? null },
          })
            .then(() => ack(true))
            .catch(() => ack(false));
        }
        return;
      }
      if (envelope.action === 'kv_delete') {
        const key = typeof envelope.payload?.key === 'string' ? envelope.payload.key.trim() : '';
        if (key) {
          void onPatchBoard(activeBoard.id, { delete_keys: [key] })
            .then(() => ack(true))
            .catch(() => ack(false));
        }
        return;
      }
      if (envelope.action === 'kv_clear') {
        void onPatchBoard(activeBoard.id, { state_replace: true, state: {} })
          .then(() => ack(true))
          .catch(() => ack(false));
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [
    activeBoard,
    activeBoardActions,
    iframeRef,
    onCiteToChat,
    onPatchBoard,
    onSetActionError,
    requestBoardAction,
    resolvePendingActionAck,
  ]);

  const pendingBoardAction = pendingBoardActionId
    ? (activeBoardActions.find((action) => action.id === pendingBoardActionId) ?? null)
    : null;

  const cancelPendingBoardAction = useCallback(() => {
    resolvePendingActionAck(false);
    setPendingBoardActionId(null);
  }, [resolvePendingActionAck]);

  const confirmPendingBoardAction = useCallback(
    (action: AppDeclaredAction) => {
      const pendingAck = pendingActionAckRef.current;
      pendingActionAckRef.current = null;
      void requestBoardAction(action, true).then((accepted) => pendingAck?.(accepted));
    },
    [requestBoardAction],
  );

  return {
    activeBoard,
    activeBoardId,
    activeBoardCfg,
    activeBoardIsBundle,
    activeBoardActions,
    stableBoardSrcDoc,
    pendingBoardAction,
    busyBoardActionId,
    boardActionNotice,
    requestBoardAction,
    cancelPendingBoardAction,
    confirmPendingBoardAction,
  };
}
