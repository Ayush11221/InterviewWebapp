-- Open up single-user / default usage limits: unlimited monthly interviews and
-- live voice minutes, and allow up to 120 minutes per live question session.
UPDATE quota_tiers
SET monthly_interviews = NULL,
    monthly_voice_minutes = NULL,
    max_session_minutes = 120,
    updated_at = now()
WHERE id = '01JDK4V7Q80000000000000000' OR is_default = true;
