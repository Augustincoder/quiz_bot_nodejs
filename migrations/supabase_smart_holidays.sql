-- ====================================================================
-- SMART HOLIDAY & ADMIN VACATION CALENDAR SYSTEM - SUPABASE MIGRATION
-- Repozitoriy: quiz_bot_nodejs
-- ====================================================================

CREATE OR REPLACE FUNCTION update_updated_at_column()
RETURNS TRIGGER AS $$
BEGIN
   NEW.updated_at = NOW();
   RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TABLE IF NOT EXISTS public.custom_holidays (
  id BIGSERIAL PRIMARY KEY,
  title TEXT NOT NULL,
  emoji TEXT NOT NULL DEFAULT '🎉',
  type TEXT NOT NULL DEFAULT 'admin_vacation' CHECK (type IN ('admin_vacation', 'admin_holiday', 'override_workday', 'observance')),
  start_date TEXT NOT NULL, -- 'YYYY-MM-DD'
  end_date TEXT NOT NULL,   -- 'YYYY-MM-DD'
  is_day_off BOOLEAN NOT NULL DEFAULT true,
  greeting_text TEXT,
  greeting_mode TEXT NOT NULL DEFAULT 'first_day' CHECK (greeting_mode IN ('first_day', 'every_day', 'none')),
  legal_basis TEXT,
  created_by BIGINT,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_custom_holidays_dates
  ON public.custom_holidays (is_active, start_date, end_date);

DROP TRIGGER IF EXISTS trg_custom_holidays_updated_at ON public.custom_holidays;
CREATE TRIGGER trg_custom_holidays_updated_at
  BEFORE UPDATE ON public.custom_holidays
  FOR EACH ROW
  EXECUTE FUNCTION update_updated_at_column();
