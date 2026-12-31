import type { AgentProfileCard } from '@ailora/protocol';
import { WORKER_ADAPTER_LABELS } from '@ailora/protocol';
import type { InteractionToolsContext } from './shared.js';

export interface DelegateRuntimeSelectionInput {
  readonly worker_profile?:
    'builtin' | 'codex' | 'claude_code' | 'acp' | 'http_agent' | 'a2a' | undefined;
  readonly runtime_backend?: 'builtin' | 'acp' | 'a2a' | undefined;
  readonly target_agent?: string | undefined;
}

export interface DelegateRuntimeSelection {
  readonly backend: 'builtin' | 'acp' | 'a2a';
  readonly target_agent: string | null;
  readonly profile_id: string | null;
  readonly display_name: string | null;
  readonly runner_device_id: string | null;
  readonly runner_device_name: string | null;
  readonly reason: 'default_builtin' | 'user_named' | 'auto_profile';
}

export type DelegateRuntimeSelectionResult =
  | { readonly ok: true; readonly selection: DelegateRuntimeSelection }
  | { readonly ok: false; readonly error_code: string; readonly error: string };

/**
 * ADR-0071 deterministic runtime selection: hard-filter by online/eligible profile,
 * user-named `target_agent` always wins, otherwise pick the deterministic best thin
 * `AgentProfileCard`. Failures are structured and never silently fall back to builtin.
 */
export async function resolveDelegateRuntimeSelection(
  ctx: Pick<InteractionToolsContext, 'runtimeProfiles'>,
  input: DelegateRuntimeSelectionInput,
): Promise<DelegateRuntimeSelectionResult> {
  const defaultSelection: DelegateRuntimeSelection = {
    backend: 'builtin',
    target_agent: null,
    profile_id: 'builtin:ailora',
    display_name: WORKER_ADAPTER_LABELS.builtin,
    runner_device_id: null,
    runner_device_name: null,
    reason: 'default_builtin',
  };
  if (
    input.worker_profile === 'codex' ||
    input.worker_profile === 'claude_code' ||
    input.worker_profile === 'http_agent'
  ) {
    return {
      ok: false,
      error_code: 'ERR_VALIDATION',
      error:
        'Legacy external adapter profiles (codex/claude_code/http_agent) are read-only historical metadata and cannot dispatch new runs; use builtin, acp, or a2a.',
    };
  }
  if (
    input.worker_profile !== 'builtin' &&
    input.runtime_backend &&
    input.worker_profile !== input.runtime_backend
  ) {
    return {
      ok: false,
      error_code: 'ERR_VALIDATION',
      error: `worker_profile "${input.worker_profile}" conflicts with runtime_backend "${input.runtime_backend}".`,
    };
  }
  const explicitBackend =
    input.runtime_backend ??
    (input.worker_profile !== 'builtin' ? (input.worker_profile as 'acp' | 'a2a') : undefined);
  const targetAgent = input.target_agent?.trim() || undefined;
  if ((!explicitBackend || explicitBackend === 'builtin') && !targetAgent) {
    return { ok: true, selection: defaultSelection };
  }
  let profiles: readonly AgentProfileCard[] = [];
  try {
    profiles = ctx.runtimeProfiles ? await ctx.runtimeProfiles() : [];
  } catch {
    profiles = [];
  }
  const eligible = profiles.filter(
    (profile) =>
      profile.online &&
      profile.health !== 'offline' &&
      (explicitBackend ? profile.runtime_kind === explicitBackend : true),
  );
  let selected: AgentProfileCard | undefined;
  if (targetAgent) {
    const lowered = targetAgent.toLowerCase();
    const matches = [...eligible]
      .filter(
        (profile) =>
          profile.id === targetAgent ||
          profile.id.toLowerCase() === lowered ||
          profile.display_name.toLowerCase() === lowered,
      )
      .sort(
        (a, b) =>
          a.id.localeCompare(b.id) ||
          a.display_name.localeCompare(b.display_name) ||
          (a.runner_device_id ?? '').localeCompare(b.runner_device_id ?? ''),
      );
    const matchingDevices = new Set(
      matches.map((profile) => profile.runner_device_id).filter((id): id is string => Boolean(id)),
    );
    if (matchingDevices.size > 1) {
      return {
        ok: false,
        error_code: 'ERR_AGENT_NOT_FOUND',
        error: `Agent "${targetAgent}" matches profiles on multiple paired runner devices; select a unique agent first.`,
      };
    }
    selected = matches[0];
    if (!selected) {
      return {
        ok: false,
        error_code: 'ERR_AGENT_NOT_FOUND',
        error: explicitBackend
          ? `No online ${explicitBackend} agent matches "${targetAgent}".`
          : `没有找到可用的代理「${targetAgent}」。`,
      };
    }
  } else if (explicitBackend && explicitBackend !== 'builtin') {
    selected = [...eligible].sort(
      (a, b) =>
        a.id.localeCompare(b.id) ||
        a.display_name.localeCompare(b.display_name) ||
        (a.runner_device_id ?? '').localeCompare(b.runner_device_id ?? ''),
    )[0];
    if (!selected) {
      return {
        ok: false,
        error_code: explicitBackend === 'acp' ? 'ERR_RUNNER_UNAVAILABLE' : 'ERR_AGENT_NOT_FOUND',
        error:
          explicitBackend === 'acp'
            ? '没有在线的 ailora-runner 代理可用。'
            : '没有可用的 A2A 代理配置。',
      };
    }
  }
  if (!selected) return { ok: true, selection: defaultSelection };
  return {
    ok: true,
    selection: {
      backend: selected.runtime_kind,
      target_agent: selected.id,
      profile_id: selected.id,
      display_name: selected.display_name,
      runner_device_id: selected.runner_device_id ?? null,
      runner_device_name: selected.runner_device_name ?? null,
      reason: targetAgent ? 'user_named' : 'auto_profile',
    },
  };
}
