/**
 * Shared elastic workspace bounds (ADR-0072). These are transport/abuse guards rather than
 * small product write caps: normal growth is limited by the short-window burst fuse and the
 * host disk waterlines in `db/workspace-service.ts`. HTTP/tool schemas use the char ceilings
 * below only to bound request transport; the service layer checks exact UTF-8 bytes and disk
 * pressure consistently for app_kv spill writes and Goal CAS commits.
 */
export const APP_KV_HTTP_MAX_VALUE_CHARS = 128 * 1024 * 1024;
export const GOAL_WORKSPACE_MAX_FILE_BYTES = 64 * 1024 * 1024;
export const GOAL_WORKSPACE_MAX_COMMIT_BYTES = 128 * 1024 * 1024;
export const GOAL_WORKSPACE_HTTP_MAX_FILE_CHARS = GOAL_WORKSPACE_MAX_FILE_BYTES;
