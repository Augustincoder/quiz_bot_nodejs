-- ====================================================================
-- SMART STUDENT WEATHER ALERT SYSTEM - SUPABASE / POSTGRES MIGRATION
-- Repozitoriy: quiz_bot_nodejs
-- ====================================================================

CREATE OR REPLACE FUNCTION update_updated_at_column()
RETURNS TRIGGER AS $$
BEGIN
   NEW.updated_at = NOW();
   RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TABLE IF NOT EXISTS public.user_weather_settings (
  telegram_id BIGINT PRIMARY KEY,
  weather_enabled BOOLEAN NOT NULL DEFAULT true,
  pre_class_enabled BOOLEAN NOT NULL DEFAULT true,
  pre_class_mode TEXT NOT NULL DEFAULT 'offset_before_first' CHECK (pre_class_mode IN ('offset_before_first', 'custom_time', 'shift_aware', 'disabled')),
  pre_class_offset_min INTEGER NOT NULL DEFAULT 90 CHECK (pre_class_offset_min IN (30, 45, 60, 90, 120)),
  custom_morning_time TEXT DEFAULT '06:30',
  custom_afternoon_time TEXT DEFAULT '11:30',
  pre_dismissal_enabled BOOLEAN NOT NULL DEFAULT true,
  pre_dismissal_offset_min INTEGER NOT NULL DEFAULT 30 CHECK (pre_dismissal_offset_min IN (15, 30, 45)),
  pre_dismissal_mode TEXT NOT NULL DEFAULT 'always' CHECK (pre_dismissal_mode IN ('always', 'alerts_only')),
  temp_drop_threshold_c INTEGER NOT NULL DEFAULT 5 CHECK (temp_drop_threshold_c IN (3, 5, 7)),
  severe_alerts_enabled BOOLEAN NOT NULL DEFAULT true,
  clothing_tips_enabled BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_user_weather_settings_enabled
  ON public.user_weather_settings (weather_enabled);

DROP TRIGGER IF EXISTS trg_user_weather_settings_updated_at ON public.user_weather_settings;
CREATE TRIGGER trg_user_weather_settings_updated_at
  BEFORE UPDATE ON public.user_weather_settings
  FOR EACH ROW
  EXECUTE FUNCTION update_updated_at_column();
