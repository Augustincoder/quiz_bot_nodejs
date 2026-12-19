-- Migration: 001_audit_data_integrity.sql
-- Purpose: Phase 2 Audit Remediation — durable event deduplication, normalized shelf items,
--          and unique constraints for atomic subject/timetable upserts.
-- Idempotent: safe to re-run multiple times.

CREATE TABLE IF NOT EXISTS public.schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Durable quiz completion event ledger (BUG-002 / DB-02 / DB-17)
CREATE TABLE IF NOT EXISTS public.user_test_events (
  id BIGSERIAL PRIMARY KEY,
  event_id TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL,
  subject TEXT NOT NULL DEFAULT '',
  subject_id BIGINT NULL,
  source_type TEXT NULL,
  test_id TEXT NOT NULL DEFAULT '',
  correct INTEGER NOT NULL DEFAULT 0,
  wrong INTEGER NOT NULL DEFAULT 0,
  percent INTEGER NOT NULL DEFAULT 0,
  mistakes JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_user_test_events_user_created
  ON public.user_test_events (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_user_test_events_created_at
  ON public.user_test_events (created_at DESC);

-- Normalized shelf items table (DB-05 / DB-18)
CREATE TABLE IF NOT EXISTS public.shelf_items (
  id UUID PRIMARY KEY,
  user_id TEXT NOT NULL,
  folder_name TEXT NOT NULL,
  item_key TEXT NOT NULL,
  payload JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, folder_name, item_key)
);

CREATE INDEX IF NOT EXISTS idx_shelf_items_user_folder
  ON public.shelf_items (user_id, folder_name);

-- Unique constraints guarded in case legacy duplicate rows exist before cleanup (DB-03 / DB-09)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'idx_subjects_creator_lower_name'
  ) THEN
    CREATE UNIQUE INDEX idx_subjects_creator_lower_name
      ON public.subjects (creator_id, LOWER(name));
  END IF;
EXCEPTION WHEN others THEN
  RAISE NOTICE 'Skipped idx_subjects_creator_lower_name creation: %', SQLERRM;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'idx_timetable_cache_norm_theme'
  ) THEN
    CREATE UNIQUE INDEX idx_timetable_cache_norm_theme
      ON public.timetable_cache (group_normalized, theme);
  END IF;
EXCEPTION WHEN others THEN
  RAISE NOTICE 'Skipped idx_timetable_cache_norm_theme creation: %', SQLERRM;
END $$;

INSERT INTO public.schema_migrations (version)
VALUES ('001_audit_data_integrity')
ON CONFLICT (version) DO NOTHING;
