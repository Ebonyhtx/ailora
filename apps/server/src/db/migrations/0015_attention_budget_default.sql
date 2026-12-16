-- Align legacy seeded daily interruption budget with the effective default (3).
-- The runtime already reads the effective limit from ui_prefs/PROACTIVE_PREFERENCES;
-- this keeps fresh and upgraded databases consistent for diagnostics and exports.
UPDATE user_state
SET interruption_budget_daily = 3,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE id = 1 AND interruption_budget_daily = 12;
