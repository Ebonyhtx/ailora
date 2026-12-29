/**
 * Typed Drizzle ORM SQLite table definitions over Ailora's existing `node:sqlite` schema
 * (ADR-0001 / ADR-0115). Migrations in `apps/server/src/db/migrations/` remain the sole DDL
 * authority; this schema provides compile-time type safety for queries without altering tables.
 */
import { integer, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const systemMetaTable = sqliteTable('system_meta', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updated_at: text('updated_at').notNull(),
});

export const userStateTable = sqliteTable('user_state', {
  id: integer('id').primaryKey(),
  timezone: text('timezone').notNull(),
  locale: text('locale').notNull(),
  memory_paused: integer('memory_paused').notNull(),
  updated_at: text('updated_at').notNull(),
});

export const threadsTable = sqliteTable('threads', {
  id: text('id').primaryKey(),
  kind: text('kind').notNull(),
  title: text('title').notNull(),
  parent_thread_id: text('parent_thread_id'),
  parent_message_id: text('parent_message_id'),
  pinned: integer('pinned').notNull(),
  archived_at: text('archived_at'),
  created_at: text('created_at').notNull(),
  updated_at: text('updated_at').notNull(),
});

export const messagesTable = sqliteTable('messages', {
  id: text('id').primaryKey(),
  thread_id: text('thread_id').notNull(),
  role: text('role').notNull(),
  content_json: text('content_json').notNull(),
  client_mutation_id: text('client_mutation_id'),
  run_id: text('run_id'),
  unread: integer('unread').notNull(),
  created_at: text('created_at').notNull(),
  cited_claim_ids_json: text('cited_claim_ids_json').notNull(),
});

export const runsTable = sqliteTable('runs', {
  id: text('id').primaryKey(),
  thread_id: text('thread_id').notNull(),
  idempotency_key: text('idempotency_key').notNull(),
  trace_id: text('trace_id').notNull(),
  title: text('title').notNull(),
  mode: text('mode').notNull(),
  sop_id: text('sop_id'),
  status: text('status').notNull(),
  current_round: integer('current_round').notNull(),
  max_rounds: integer('max_rounds').notNull(),
  max_cost_usd: real('max_cost_usd').notNull(),
  timeout_ms: integer('timeout_ms').notNull(),
  durability: text('durability').notNull(),
  parent_run_id: text('parent_run_id'),
  created_at: text('created_at').notNull(),
  updated_at: text('updated_at').notNull(),
  completed_at: text('completed_at'),
  worker_adapter: text('worker_adapter').notNull(),
  agent_role: text('agent_role').notNull(),
  acceptance_status: text('acceptance_status').notNull(),
  verification_route: text('verification_route').notNull(),
  routine_id: text('routine_id'),
  goal_id: text('goal_id'),
  brief_version: integer('brief_version').notNull(),
});

export const routinesTable = sqliteTable('routines', {
  id: text('id').primaryKey(),
  title: text('title').notNull(),
  cron_expr: text('cron_expr').notNull(),
  sop_id: text('sop_id'),
  config_json: text('config_json').notNull(),
  misfire_policy: text('misfire_policy').notNull(),
  enabled: integer('enabled').notNull(),
  next_run_at: text('next_run_at').notNull(),
  last_run_at: text('last_run_at'),
  last_status: text('last_status'),
  created_at: text('created_at').notNull(),
  thread_id: text('thread_id').notNull(),
  goal_id: text('goal_id'),
  paused_by: text('paused_by'),
  resume_enabled: integer('resume_enabled'),
  source_text: text('source_text'),
  source_message_id: text('source_message_id'),
});

export const approvalsTable = sqliteTable('approvals', {
  id: text('id').primaryKey(),
  run_id: text('run_id').notNull(),
  card_message_id: text('card_message_id').notNull(),
  connector: text('connector').notNull(),
  destination: text('destination').notNull(),
  use_case: text('use_case').notNull(),
  impact_summary: text('impact_summary').notNull(),
  scope: text('scope').notNull(),
  risk_tier: text('risk_tier').notNull(),
  status: text('status').notNull(),
  expires_at: text('expires_at'),
  consumed_at: text('consumed_at'),
  decided_at: text('decided_at'),
  created_at: text('created_at').notNull(),
});

export const humanCheckpointsTable = sqliteTable('human_checkpoints', {
  id: text('id').primaryKey(),
  run_id: text('run_id').notNull(),
  thread_id: text('thread_id').notNull(),
  card_message_id: text('card_message_id').notNull(),
  kind: text('kind').notNull(),
  title: text('title').notNull(),
  prompt: text('prompt').notNull(),
  status: text('status').notNull(),
  decided_at: text('decided_at'),
  created_at: text('created_at').notNull(),
  updated_at: text('updated_at').notNull(),
});

export const attentionQueueTable = sqliteTable('attention_queue', {
  id: text('id').primaryKey(),
  kind: text('kind').notNull(),
  ref_id: text('ref_id').notNull(),
  title: text('title').notNull(),
  urgency: real('urgency').notNull(),
  actionability: real('actionability').notNull(),
  surface_target: text('surface_target').notNull(),
  expires_at: text('expires_at'),
  resolved_at: text('resolved_at'),
  created_at: text('created_at').notNull(),
  dedupe_key: text('dedupe_key'),
  suppressed_reason: text('suppressed_reason'),
});

export const claimsTable = sqliteTable('claims', {
  id: text('id').primaryKey(),
  topic: text('topic').notNull(),
  tier: text('tier').notNull(),
  text: text('text').notNull(),
  salience: real('salience').notNull(),
  sensitivity: text('sensitivity').notNull(),
  source_message_id: text('source_message_id'),
  source_quote: text('source_quote').notNull(),
  source_uri: text('source_uri'),
  supersedes_claim_id: text('supersedes_claim_id'),
  version: integer('version').notNull(),
  status: text('status').notNull(),
  valid_at: text('valid_at'),
  invalid_at: text('invalid_at'),
  last_accessed_at: text('last_accessed_at').notNull(),
  created_at: text('created_at').notNull(),
  updated_at: text('updated_at').notNull(),
});

export const emailAccountsTable = sqliteTable('email_accounts', {
  id: text('id').primaryKey(),
  address: text('address').notNull(),
  display_name: text('display_name').notNull(),
  smtp_host: text('smtp_host').notNull(),
  smtp_port: integer('smtp_port').notNull(),
  secure: integer('secure').notNull(),
  username: text('username').notNull(),
  vault_handle: text('vault_handle').notNull(),
  created_at: text('created_at').notNull(),
  updated_at: text('updated_at').notNull(),
});

export const browserSessionsTable = sqliteTable('browser_sessions', {
  id: text('id').primaryKey(),
  run_id: text('run_id'),
  thread_id: text('thread_id'),
  provider: text('provider').notNull(),
  state: text('state').notNull(),
  pause_reason: text('pause_reason'),
  url: text('url').notNull(),
  title: text('title').notNull(),
  site: text('site').notNull(),
  control_actor: text('control_actor').notNull(),
  tab_id: text('tab_id'),
  created_at: text('created_at').notNull(),
  last_activity_at: text('last_activity_at').notNull(),
  ended_at: text('ended_at'),
  updated_at: text('updated_at').notNull(),
});

export const activeStreamsTable = sqliteTable('active_streams', {
  stream_id: text('stream_id').primaryKey(),
  thread_id: text('thread_id').notNull(),
  run_id: text('run_id'),
  status: text('status').notNull(),
  last_seq: integer('last_seq').notNull(),
  abort_requested_at: text('abort_requested_at'),
  error_code: text('error_code'),
  created_at: text('created_at').notNull(),
  updated_at: text('updated_at').notNull(),
});

export const ailoraDrizzleSchema = {
  systemMetaTable,
  userStateTable,
  threadsTable,
  messagesTable,
  runsTable,
  routinesTable,
  approvalsTable,
  humanCheckpointsTable,
  attentionQueueTable,
  claimsTable,
  emailAccountsTable,
  browserSessionsTable,
  activeStreamsTable,
};

export type AiloraDrizzleSchema = typeof ailoraDrizzleSchema;
