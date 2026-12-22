import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname } from 'node:path';
import { Hono } from 'hono';
import { z } from 'zod';
import {
  COLOR_TOKEN_KEYS,
  auditThemeContrast,
  getThemeColors,
  isThemeId,
  type ThemeColorTokens,
} from '@ailora/design-tokens';
import { AiloraError, type SandboxRuntimeStatus } from '@ailora/protocol';
import { appendEventLog, withImmediateTx } from '../../db/index.js';
import {
  loadCharacterState,
  restoreDefaultCompanionAvatar,
  updateCharacterState,
} from '../../steward/index.js';
import { buildRangedFileResponse, resolveSafeDataPath } from '../library-fs.js';
import { parseJsonRequest, type HonoEnv, type InteractionRouteDeps } from './shared.js';

const SettingsPatchSchema = z
  .object({
    locale: z.enum(['zh-CN', 'en-US']).optional(),
    timezone: z.string().min(1).max(64).optional(),
    memory_paused: z.boolean().optional(),
    theme_id: z.string().optional(),
    custom_palette: z.record(z.string()).optional(),
    font_scale: z.enum(['small', 'compact', 'comfortable', 'large', 'xlarge']).optional(),
    motion_intensity: z.enum(['full', 'soft', 'off']).optional(),
    quiet_hours_enabled: z.boolean().optional(),
    quiet_hours_start: z
      .string()
      .regex(/^\d{2}:\d{2}$/)
      .optional(),
    quiet_hours_end: z
      .string()
      .regex(/^\d{2}:\d{2}$/)
      .optional(),
    proactive_reminders_enabled: z.boolean().optional(),
    max_proactive_per_day: z.number().int().min(0).max(999).optional(),
    heartbeat_enabled: z.boolean().optional(),
    heartbeat_checks_per_day: z.number().int().min(1).max(4).optional(),
    auto_approve_personality_edits: z.boolean().optional(),
    auto_approve_local_checkpoints: z.boolean().optional(),
    show_receipt_entry: z.boolean().optional(),
  })
  .strict();

const UiPrefsSchema = z
  .object({
    font_scale: z
      .enum(['small', 'compact', 'comfortable', 'large', 'xlarge'])
      .default('comfortable'),
    motion_intensity: z.enum(['full', 'soft', 'off']).default('full'),
    quiet_hours_enabled: z.boolean().default(true),
    quiet_hours_start: z
      .string()
      .regex(/^\d{2}:\d{2}$/)
      .default('23:00'),
    quiet_hours_end: z
      .string()
      .regex(/^\d{2}:\d{2}$/)
      .default('07:30'),
    proactive_reminders_enabled: z.boolean().default(true),
    max_proactive_per_day: z.number().int().min(0).max(999).default(3),
    heartbeat_enabled: z.boolean().default(true),
    heartbeat_checks_per_day: z.number().int().min(1).max(4).default(3),
    auto_approve_personality_edits: z.boolean().default(true),
    auto_approve_local_checkpoints: z.boolean().default(false),
    show_receipt_entry: z.boolean().default(false),
  })
  .strict();

export function registerSettingsCharRoutes(app: Hono<HonoEnv>, deps: InteractionRouteDeps): void {
  const workspaceDataDir = deps.workspaceDataDir;
  app.get('/api/settings', (c) => {
    const state = deps.db
      .prepare('SELECT timezone, locale, memory_paused FROM user_state WHERE id = 1')
      .get();
    const themeMeta = deps.db
      .prepare("SELECT value FROM system_meta WHERE key = 'theme_id'")
      .get() as { value: string } | undefined;
    const prefsRow = deps.db
      .prepare("SELECT value FROM system_meta WHERE key = 'ui_prefs_v1'")
      .get() as { value: string } | undefined;
    const uiPrefs = prefsRow
      ? (() => {
          try {
            return UiPrefsSchema.parse(JSON.parse(prefsRow.value));
          } catch {
            return UiPrefsSchema.parse({});
          }
        })()
      : UiPrefsSchema.parse({});
    const runtime: SandboxRuntimeStatus = deps.sandboxStatus?.() ?? {
      configured: deps.sandboxReady === true,
      sandbox_ready: deps.sandboxReady === true,
      broker_status: deps.sandboxReady === true ? 'ready' : 'not_configured',
      docker_ready: null,
      sandbox_image_present: null,
      degraded_reasons: [],
      package_profile: null,
      last_checked_at: null,
    };
    return c.json({
      user_state: state,
      theme_id: themeMeta?.value ?? 'cotton-paper',
      ui_prefs: uiPrefs,
      runtime,
    });
  });

  app.patch('/api/settings', async (c) => {
    const body = await parseJsonRequest(c, SettingsPatchSchema);
    const nowIso = new Date().toISOString();

    if (body.theme_id !== undefined && body.theme_id !== 'system' && !isThemeId(body.theme_id)) {
      throw new AiloraError('ERR_VALIDATION', `Unknown theme_id "${body.theme_id}"`);
    }

    if (body.custom_palette !== undefined) {
      const base = getThemeColors('cotton-paper');
      const merged: Record<string, string> = { ...base };
      for (const key of COLOR_TOKEN_KEYS) {
        if (body.custom_palette[key] !== undefined) {
          merged[key] = body.custom_palette[key];
        }
      }
      const audit = auditThemeContrast(merged as unknown as ThemeColorTokens);
      if (!audit.ok) {
        throw new AiloraError(
          'ERR_VALIDATION',
          'Custom DTCG palette failed WCAG 2.1 AA contrast validation',
          { details: { failures: audit.failures } },
        );
      }
    }

    const prefsRow = deps.db
      .prepare("SELECT value FROM system_meta WHERE key = 'ui_prefs_v1'")
      .get() as { value: string } | undefined;
    const currentPrefs = prefsRow
      ? (() => {
          try {
            return UiPrefsSchema.parse(JSON.parse(prefsRow.value));
          } catch {
            return UiPrefsSchema.parse({});
          }
        })()
      : UiPrefsSchema.parse({});

    const nextPrefs = UiPrefsSchema.parse({
      ...currentPrefs,
      ...(body.font_scale !== undefined ? { font_scale: body.font_scale } : {}),
      ...(body.motion_intensity !== undefined ? { motion_intensity: body.motion_intensity } : {}),
      ...(body.quiet_hours_enabled !== undefined
        ? { quiet_hours_enabled: body.quiet_hours_enabled }
        : {}),
      ...(body.quiet_hours_start !== undefined
        ? { quiet_hours_start: body.quiet_hours_start }
        : {}),
      ...(body.quiet_hours_end !== undefined ? { quiet_hours_end: body.quiet_hours_end } : {}),
      ...(body.proactive_reminders_enabled !== undefined
        ? { proactive_reminders_enabled: body.proactive_reminders_enabled }
        : {}),
      ...(body.max_proactive_per_day !== undefined
        ? { max_proactive_per_day: body.max_proactive_per_day }
        : {}),
      ...(body.heartbeat_enabled !== undefined
        ? { heartbeat_enabled: body.heartbeat_enabled }
        : {}),
      ...(body.heartbeat_checks_per_day !== undefined
        ? { heartbeat_checks_per_day: body.heartbeat_checks_per_day }
        : {}),
      ...(body.auto_approve_personality_edits !== undefined
        ? { auto_approve_personality_edits: body.auto_approve_personality_edits }
        : {}),
      ...(body.auto_approve_local_checkpoints !== undefined
        ? { auto_approve_local_checkpoints: body.auto_approve_local_checkpoints }
        : {}),
      ...(body.show_receipt_entry !== undefined
        ? { show_receipt_entry: body.show_receipt_entry }
        : {}),
    });

    withImmediateTx(deps.db, () => {
      if (body.locale !== undefined) {
        deps.db
          .prepare('UPDATE user_state SET locale = ?, updated_at = ? WHERE id = 1')
          .run(body.locale, nowIso);
      }
      if (body.timezone !== undefined) {
        deps.db
          .prepare('UPDATE user_state SET timezone = ?, updated_at = ? WHERE id = 1')
          .run(body.timezone, nowIso);
      }
      if (body.memory_paused !== undefined) {
        deps.db
          .prepare('UPDATE user_state SET memory_paused = ?, updated_at = ? WHERE id = 1')
          .run(body.memory_paused ? 1 : 0, nowIso);
      }
      if (body.theme_id !== undefined) {
        deps.db
          .prepare(
            `INSERT INTO system_meta (key, value, updated_at) VALUES ('theme_id', ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
          )
          .run(body.theme_id, nowIso);
      }
      if (
        body.font_scale !== undefined ||
        body.motion_intensity !== undefined ||
        body.quiet_hours_enabled !== undefined ||
        body.quiet_hours_start !== undefined ||
        body.quiet_hours_end !== undefined ||
        body.proactive_reminders_enabled !== undefined ||
        body.max_proactive_per_day !== undefined ||
        body.heartbeat_enabled !== undefined ||
        body.heartbeat_checks_per_day !== undefined ||
        body.auto_approve_personality_edits !== undefined ||
        body.auto_approve_local_checkpoints !== undefined ||
        body.show_receipt_entry !== undefined
      ) {
        deps.db
          .prepare(
            `INSERT INTO system_meta (key, value, updated_at) VALUES ('ui_prefs_v1', ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
          )
          .run(JSON.stringify(nextPrefs), nowIso);
      }
      appendEventLog(deps.db, {
        eventType: 'settings.updated',
        entityType: 'user_state',
        entityId: '1',
        payload: { ...body },
        createdAt: nowIso,
      });
    });
    if (body.heartbeat_enabled !== undefined || body.heartbeat_checks_per_day !== undefined) {
      deps.onHeartbeatSettingsChanged?.();
    }
    deps.wsHub.flushPendingEvents();
    return c.json({ ok: true, updated_at: nowIso, ui_prefs: nextPrefs });
  });

  app.get('/api/character', (c) => c.json(loadCharacterState(deps.db)));

  app.get('/api/character/avatar/:packId/:filename', (c) => {
    const packId = c.req.param('packId');
    const filename = c.req.param('filename');
    if (
      !/^[a-z0-9_-]{1,36}$/i.test(packId) ||
      !/^[a-z0-9_.-]+\.(?:png|jpg|jpeg|webp|mp4|webm|svg)$/i.test(filename)
    ) {
      throw new AiloraError('ERR_VALIDATION', 'Invalid avatar asset path');
    }
    const safe = resolveSafeDataPath(workspaceDataDir, `library/avatars/${packId}/${filename}`);
    if (!existsSync(safe.absPath) || !statSync(safe.absPath).isFile()) {
      throw new AiloraError('ERR_NOT_FOUND', 'Avatar asset not found');
    }
    const lower = filename.toLowerCase();
    if (lower.endsWith('.svg')) {
      const svgBytes = readFileSync(safe.absPath);
      return new Response(svgBytes, {
        status: 200,
        headers: {
          'content-type': 'image/svg+xml; charset=utf-8',
          'cache-control': 'no-cache',
          // Non-micro_card CSP: this is a settings/character SVG asset response, not the
          // interactive board policy. Keep separate from the micro_card source of truth (ADR-0069).
          'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
          'x-content-type-options': 'nosniff',
        },
      });
    }
    const mimeMap: Record<string, string> = {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.webp': 'image/webp',
      '.mp4': 'video/mp4',
      '.webm': 'video/webm',
    };
    const ext = extname(lower);
    return buildRangedFileResponse(
      safe.absPath,
      mimeMap[ext] ?? 'application/octet-stream',
      c.req.header('range'),
    );
  });

  app.patch('/api/character', async (c) => {
    const body = await parseJsonRequest(
      c,
      z
        .object({
          display_name: z.string().min(1).max(40).optional(),
          preset_id: z.enum(['companion', 'orb', 'cat', 'bot', 'fox', 'moon']).optional(),
          restore_default_avatar: z.boolean().optional(),
          video_companion_enabled: z.boolean().optional(),
          style_note: z.string().max(400).optional(),
          locale: z.enum(['zh-CN', 'en-US']).optional(),
        })
        .strict(),
    );
    let updated = loadCharacterState(deps.db);
    if (body.restore_default_avatar) {
      updated = restoreDefaultCompanionAvatar(deps.db);
    }
    if (
      body.display_name !== undefined ||
      body.preset_id !== undefined ||
      body.video_companion_enabled !== undefined ||
      body.style_note !== undefined ||
      body.locale !== undefined
    ) {
      updated = updateCharacterState(deps.db, body);
    }
    if (body.display_name !== undefined) {
      deps.projector.syncIdentityDocs({ displayName: body.display_name });
    }
    deps.wsHub.flushPendingEvents();
    return c.json(updated);
  });
}
