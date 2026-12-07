-- ==============================================================================
-- LOCAL POSTGRESQL TEST DATABASE: FULL SCHEMA & REALISTIC SEED DATA
-- Covers all 12 tables and all columns used by quiz_bot_nodejs
-- ==============================================================================

-- Ensure Supabase compatibility role exists locally for supabase_optimization_and_rls.sql
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    CREATE ROLE service_role NOLOGIN;
  END IF;
END $$;

-- 1. USERS
CREATE TABLE IF NOT EXISTS public.users (
  telegram_id TEXT PRIMARY KEY,
  tg_id BIGINT,
  full_name TEXT,
  username TEXT,
  class_name TEXT,
  is_banned BOOLEAN NOT NULL DEFAULT FALSE,
  joined_at TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  notif_mode TEXT DEFAULT 'shift_aware',
  notif_offset_min INTEGER DEFAULT 60,
  notif_custom_time TEXT DEFAULT '07:00',
  notif_evening_preview BOOLEAN DEFAULT TRUE,
  notif_next_bell BOOLEAN DEFAULT TRUE
);

-- 2. SUBJECTS (UGC Fanlar)
CREATE TABLE IF NOT EXISTS public.subjects (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  creator_id TEXT NOT NULL REFERENCES public.users(telegram_id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT subjects_name_creator_unique UNIQUE (name, creator_id)
);

-- 3. USER_TESTS (UGC Test Bloklari)
CREATE TABLE IF NOT EXISTS public.user_tests (
  id BIGSERIAL PRIMARY KEY,
  creator_id TEXT NOT NULL REFERENCES public.users(telegram_id) ON DELETE CASCADE,
  subject TEXT,
  subject_id BIGINT REFERENCES public.subjects(id) ON DELETE SET NULL,
  block_name TEXT,
  questions JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 4. OFFICIAL_TESTS (Rasmiy Fan Testlari)
CREATE TABLE IF NOT EXISTS public.official_tests (
  id BIGSERIAL PRIMARY KEY,
  subject TEXT NOT NULL,
  test_id INTEGER NOT NULL,
  questions JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT official_tests_subject_testid_unique UNIQUE (subject, test_id)
);

-- 5. USER_STATS (Reyting, Tarix va Shaxsiy Javon / Shelf)
CREATE TABLE IF NOT EXISTS public.user_stats (
  user_id TEXT PRIMARY KEY,
  tests_completed INTEGER NOT NULL DEFAULT 0,
  total_correct INTEGER NOT NULL DEFAULT 0,
  total_wrong INTEGER NOT NULL DEFAULT 0,
  history JSONB NOT NULL DEFAULT '[]'::jsonb,
  shelf JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 5b. USER_TEST_EVENTS (Idempotent event history & multi-instance deduplication)
CREATE TABLE IF NOT EXISTS public.user_test_events (
  id BIGSERIAL PRIMARY KEY,
  event_id TEXT UNIQUE NOT NULL,
  user_id TEXT NOT NULL,
  subject TEXT,
  test_id TEXT,
  correct INTEGER NOT NULL DEFAULT 0,
  wrong INTEGER NOT NULL DEFAULT 0,
  percent INTEGER NOT NULL DEFAULT 0,
  mistakes JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_user_test_events_user_created ON public.user_test_events (user_id, created_at DESC);

-- 6. TIMETABLE_CACHE (Telegram CDN Rasm Keshlari)
CREATE TABLE IF NOT EXISTS public.timetable_cache (
  id BIGSERIAL PRIMARY KEY,
  group_name TEXT NOT NULL,
  group_normalized TEXT NOT NULL,
  theme TEXT NOT NULL DEFAULT 'dark',
  file_id TEXT NOT NULL,
  channel_message_id BIGINT,
  schedule_hash TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT timetable_cache_norm_theme_unique UNIQUE (group_normalized, theme)
);

-- 7. GAME QUESTION POOLS (Brain-Ring, Zakovat, Kahoot, Erudit)
CREATE TABLE IF NOT EXISTS public.brain_ring_questions (
  id BIGSERIAL PRIMARY KEY,
  question TEXT NOT NULL,
  answer TEXT NOT NULL,
  category TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.zakovat_questions (
  id BIGSERIAL PRIMARY KEY,
  question TEXT NOT NULL,
  answer TEXT NOT NULL,
  category TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.kahoot_questions (
  id BIGSERIAL PRIMARY KEY,
  title TEXT NOT NULL,
  options JSONB NOT NULL DEFAULT '[]'::jsonb,
  correct_index INTEGER NOT NULL DEFAULT 0,
  time_limit INTEGER NOT NULL DEFAULT 30,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.erudit_questions (
  id BIGSERIAL PRIMARY KEY,
  question TEXT NOT NULL,
  answer TEXT NOT NULL,
  category TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ==============================================================================
-- SEED REALISTIC TEST DATA ACROSS ALL TABLES AND COLUMNS
-- ==============================================================================

-- Users (admins, normal students across TSUE groups, different notification modes, banned test user)
INSERT INTO public.users (
  telegram_id, tg_id, full_name, username, class_name, is_banned, joined_at,
  notif_mode, notif_offset_min, notif_custom_time, notif_evening_preview, notif_next_bell
) VALUES
  ('100000001', 100000001, 'Avazov Muxammadamin (Admin)', 'avazov_admin', 'BHA-56/24i', FALSE, '2026-09-01 09:00', 'shift_aware', 60, '07:00', TRUE, TRUE),
  ('100000002', 100000002, 'Dilnoza Karimova (Starosta)', 'dilnoza_starosta', 'BBA-38i/25', FALSE, '2026-09-02 10:15', 'offset_before_first', 30, '07:30', TRUE, TRUE),
  ('100000003', 100000003, 'Sardorbek Tursunov', 'sardor_t', 'AT-11/24r', FALSE, '2026-09-03 11:20', 'custom_time', 15, '06:45', TRUE, FALSE),
  ('100000004', 100000004, 'Madina Rustamova', 'madina_r', 'BHA-51k/24', FALSE, '2026-09-05 14:30', 'standard_both', 60, '07:00', TRUE, TRUE),
  ('100000005', 100000005, 'Jasurbek Alimov', 'jasur_a', 'MI-15', FALSE, '2026-09-10 16:40', 'disabled', 120, '08:00', FALSE, FALSE),
  ('100000006', 100000006, 'Bloklangan Test User', 'banned_test_user', 'MNP-80', TRUE, '2026-09-12 08:05', 'shift_aware', 60, '07:00', FALSE, FALSE)
ON CONFLICT (telegram_id) DO UPDATE SET
  full_name = EXCLUDED.full_name,
  username = EXCLUDED.username,
  class_name = EXCLUDED.class_name,
  is_banned = EXCLUDED.is_banned,
  notif_mode = EXCLUDED.notif_mode,
  notif_offset_min = EXCLUDED.notif_offset_min;

-- User schedule settings (v2 table)
INSERT INTO public.user_schedule_settings (
  telegram_id, group_name, notify_mode, offset_minutes, custom_morning_time,
  custom_evening_time, pre_class_5min_bell, building_change_alert, quiet_hours_enabled
) VALUES
  (100000001, 'BHA-56/24i', 'shift_aware', 60, '07:00', '20:30', TRUE, TRUE, TRUE),
  (100000002, 'BBA-38i/25', 'offset_before_first', 30, '07:15', '20:00', TRUE, TRUE, TRUE),
  (100000003, 'AT-11/24r', 'custom_time', 15, '06:45', '21:00', FALSE, TRUE, FALSE),
  (100000004, 'BHA-51k/24', 'standard_both', 60, '07:00', '20:00', TRUE, FALSE, TRUE),
  (100000005, 'MI-15', 'disabled', 120, '08:00', '21:30', FALSE, FALSE, TRUE)
ON CONFLICT (telegram_id) DO UPDATE SET
  group_name = EXCLUDED.group_name,
  notify_mode = EXCLUDED.notify_mode,
  offset_minutes = EXCLUDED.offset_minutes;

-- Subjects (UGC subjects for IDOR & creation tests)
INSERT INTO public.subjects (name, creator_id) VALUES
  ('Makroiqtisodiyot Testlari', '100000001'),
  ('Statistika va Ekonometrika', '100000001'),
  ('Moliya Bozorlari', '100000002'),
  ('Xalqaro Biznes Huquqi', '100000003')
ON CONFLICT (name, creator_id) DO NOTHING;

-- User Tests (Blocks linked to subjects)
INSERT INTO public.user_tests (creator_id, subject, subject_id, block_name, questions)
SELECT
  s.creator_id,
  s.name,
  s.id,
  '1-blok: Kirish',
  '[
    {
      "question": "Yalpi ichki mahsulot (YaIM) ning asosiy tarkibiy qismi qaysi?",
      "options": ["Aholi iste''moli (C)", "Faqat eksport", "Faqat soliqlar", "Bank zaxiralari"],
      "correct_index": 0,
      "explanation": "Xarajatlar usulida C (uy xo''jaliklari iste''moli) eng katta ulushga ega."
    },
    {
      "question": "Markaziy bank asosiy stavkani oshirganda pul massasi qanday o''zgaradi?",
      "options": ["Kamayadi", "Oshadi", "O''zgarmaydi", "Ikki baravar ortadi"],
      "correct_index": 0,
      "explanation": "Qattiq monetar siyosat kreditlashni cheklab pul massasini sekinlashtiradi."
    }
  ]'::jsonb
FROM public.subjects s
WHERE NOT EXISTS (
  SELECT 1 FROM public.user_tests ut WHERE ut.subject_id = s.id AND ut.block_name = '1-blok: Kirish'
);

-- Official Tests
INSERT INTO public.official_tests (subject, test_id, questions) VALUES
  (
    'korporativ',
    1,
    '[
      {
        "question": "Korporativ boshqaruv kodeksining asosiy maqsadi nima?",
        "options": ["Aksiyadorlar va menejment manfaatlarini muvozanatlash", "Faqat soliqlarni kamaytirish", "Kredit olishni cheklash", "Narxlarni belgilash"],
        "correct_index": 0,
        "explanation": "Shaffoflik va manfaatdor tomonlar muvozanatini ta''minlash."
      },
      {
        "question": "Aksiyadorlik jamiyatida oliy boshqaruv organi qaysi?",
        "options": ["Aksiyadorlarning umumiy yig''ilishi", "Bosh hisobchi", "Kadrlar bo''limi", "Ichki audit xizmati"],
        "correct_index": 0,
        "explanation": "Qonunga ko''ra aksiyadorlar umumiy yig''ilishi oliy organ hisoblanadi."
      }
    ]'::jsonb
  ),
  (
    'moliyaviy',
    1,
    '[
      {
        "question": "Balans tenglamasi qanday yoziladi?",
        "options": ["Aktivlar = Majburiyatlar + Xususiy kapital", "Aktivlar = Daromad - Xarajat", "Kapital = Soliq + Foyda", "Aktivlar = Majburiyatlar - Kapital"],
        "correct_index": 0,
        "explanation": "Buxgalteriya hisobining fundamental tenglamasi."
      }
    ]'::jsonb
  )
ON CONFLICT (subject, test_id) DO UPDATE SET
  questions = EXCLUDED.questions;

-- User Stats (Ranking, recent 7d/today timestamps in history, and shelf bookmarks)
INSERT INTO public.user_stats (user_id, tests_completed, total_correct, total_wrong, history, shelf)
VALUES
  (
    '100000001',
    14,
    295,
    55,
    jsonb_build_array(
      jsonb_build_object(
        'date', to_char(NOW() AT TIME ZONE 'Asia/Tashkent', 'YYYY-MM-DD HH24:MI'),
        'timestamp', (EXTRACT(EPOCH FROM NOW()) * 1000)::bigint,
        'subject', 'korporativ',
        'test_id', 1,
        'correct', 23,
        'wrong', 2,
        'percent', 92,
        'mistakes', jsonb_build_array()
      ),
      jsonb_build_object(
        'date', to_char((NOW() - INTERVAL '2 days') AT TIME ZONE 'Asia/Tashkent', 'YYYY-MM-DD HH24:MI'),
        'timestamp', (EXTRACT(EPOCH FROM (NOW() - INTERVAL '2 days')) * 1000)::bigint,
        'subject', 'moliyaviy',
        'test_id', 1,
        'correct', 20,
        'wrong', 5,
        'percent', 80,
        'mistakes', jsonb_build_array()
      )
    ),
    '{
      "Imtihonga Tayyor": [
        {
          "testId": 1,
          "testName": "1-blok: Kirish",
          "subject": "Makroiqtisodiyot Testlari",
          "isUgc": true,
          "saved_at": "2026-12-07T05:00:00.000Z"
        }
      ]
    }'::jsonb
  ),
  (
    '100000002',
    9,
    185,
    40,
    jsonb_build_array(
      jsonb_build_object(
        'date', to_char(NOW() AT TIME ZONE 'Asia/Tashkent', 'YYYY-MM-DD HH24:MI'),
        'timestamp', (EXTRACT(EPOCH FROM NOW()) * 1000)::bigint,
        'subject', 'moliyaviy',
        'test_id', 1,
        'correct', 22,
        'wrong', 3,
        'percent', 88,
        'mistakes', jsonb_build_array()
      )
    ),
    '{}'::jsonb
  ),
  (
    '100000003',
    5,
    92,
    33,
    '[]'::jsonb,
    '{}'::jsonb
  )
ON CONFLICT (user_id) DO UPDATE SET
  tests_completed = EXCLUDED.tests_completed,
  total_correct = EXCLUDED.total_correct,
  total_wrong = EXCLUDED.total_wrong,
  history = EXCLUDED.history,
  shelf = EXCLUDED.shelf;

-- Timetable Cache (Telegram CDN entries across dark/light/vibrant)
INSERT INTO public.timetable_cache (group_name, group_normalized, theme, file_id, channel_message_id, schedule_hash)
VALUES
  ('BHA-56/24i', 'BHA5624I', 'dark', 'AgACAgIAAxkBAAIBQ2TestFileIdDark56i', 1001, 'sha256_test_hash_bha56_dark'),
  ('BHA-56/24i', 'BHA5624I', 'light', 'AgACAgIAAxkBAAIBQ2TestFileIdLight56i', 1002, 'sha256_test_hash_bha56_light'),
  ('BBA-38i/25', 'BBA38I25', 'vibrant', 'AgACAgIAAxkBAAIBQ2TestFileIdVib38i', 1003, 'sha256_test_hash_bba38_vib')
ON CONFLICT (group_normalized, theme) DO UPDATE SET
  file_id = EXCLUDED.file_id,
  channel_message_id = EXCLUDED.channel_message_id,
  schedule_hash = EXCLUDED.schedule_hash;

-- Course Notes (personal, group-shared, media attachment, pending & snoozed)
INSERT INTO public.course_notes (
  creator_id, group_name, is_group_shared, subject_name, subject_norm,
  target_lesson_type, target_date, target_period, target_start_time,
  note_text, media_file_id, media_type, status
)
SELECT * FROM (VALUES
  (
    100000001::bigint, 'BHA-56/24i', FALSE, 'Makroiqtisodiyot', 'makroiqtisodiyot',
    'lecture', to_char((NOW() AT TIME ZONE 'Asia/Tashkent')::date, 'YYYY-MM-DD'), 2, '10:00',
    '3-bob slaydlarini va IS-LM grafiklarini takrorlab kelish', NULL, NULL, 'pending'
  ),
  (
    100000002::bigint, 'BBA-38i/25', TRUE, 'Moliya Bozorlari', 'moliya bozorlari',
    'practice', to_char(((NOW() AT TIME ZONE 'Asia/Tashkent') + INTERVAL '1 day')::date, 'YYYY-MM-DD'), 1, '08:30',
    'Guruh uchun umumiy topshiriq: obligatsiyalar daromadliligi bo''yicha 5 ta masala', 'BQACAgIAAxkBAAITestDocId', 'document', 'pending'
  ),
  (
    100000003::bigint, 'AT-11/24r', FALSE, 'Ekonometrika', 'ekonometrika',
    'lab', to_char((NOW() AT TIME ZONE 'Asia/Tashkent')::date, 'YYYY-MM-DD'), 3, '11:30',
    'RStudio dasturida regressiya modelini tekshirish', 'AgACAgIAAxkBAAITestPhotoId', 'photo', 'snoozed'
  )
) AS v(
  creator_id, group_name, is_group_shared, subject_name, subject_norm,
  target_lesson_type, target_date, target_period, target_start_time,
  note_text, media_file_id, media_type, status
)
WHERE NOT EXISTS (
  SELECT 1 FROM public.course_notes cn
  WHERE cn.creator_id = v.creator_id AND cn.subject_norm = v.subject_norm AND cn.target_period = v.target_period
);

-- Brain-Ring, Zakovat, Kahoot, Erudit question pools
INSERT INTO public.brain_ring_questions (question, answer, category)
SELECT v.question, v.answer, v.category
FROM (VALUES
  ('Dunyodagi eng birinchi markaziy bank qaysi mamlakatda tashkil etilgan?', 'Shvetsiya (Sveriges Riksbank, 1668)', 'Iqtisodiyot'),
  ('O''zbekiston milliy valyutasi so''m qaysi sanada muomalaga kiritilgan?', '1994-yil 1-iyul', 'Tarix')
) AS v(question, answer, category)
WHERE NOT EXISTS (SELECT 1 FROM public.brain_ring_questions b WHERE b.question = v.question);

INSERT INTO public.zakovat_questions (question, answer, category)
SELECT v.question, v.answer, v.category
FROM (VALUES
  ('Ushbu atama lotincha "ishonch" ma''nosini bildiradi va bank tizimining asosini tashkil etadi. Gap nima haqida ketmoqda?', 'Kredit (creditum)', 'Moliya'),
  ('Adam Smitning mashhur "Xalqlar boyligi" asari qaysi yilda nashr etilgan?', '1776-yil', 'Iqtisodiyot tarixi')
) AS v(question, answer, category)
WHERE NOT EXISTS (SELECT 1 FROM public.zakovat_questions z WHERE z.question = v.question);

INSERT INTO public.kahoot_questions (title, options, correct_index, time_limit)
SELECT v.title, v.options::jsonb, v.correct_index, v.time_limit
FROM (VALUES
  ('Inflyatsiyani jilovlash uchun qaysi organ javobgar?', '["Markaziy bank", "Soliq qo''mitasi", "Bojxona", "Statistika agentligi"]', 0, 20),
  ('ROI qisqartmasi nimani anglatadi?', '["Return on Investment", "Rate of Inflation", "Risk of Income", "Reserve of Index"]', 0, 30)
) AS v(title, options, correct_index, time_limit)
WHERE NOT EXISTS (SELECT 1 FROM public.kahoot_questions k WHERE k.title = v.title);

INSERT INTO public.erudit_questions (question, answer, category)
SELECT v.question, v.answer, v.category
FROM (VALUES
  ('Qimmatli qog''ozlar bozorida narxlar ko''tarilish trendi qanday ataladi?', 'Buqa bozori (Bull market)', 'Moliya'),
  ('Yevro hududining rasmiy pul birligi?', 'Yevro (EUR)', 'Geografiya')
) AS v(question, answer, category)
WHERE NOT EXISTS (SELECT 1 FROM public.erudit_questions e WHERE e.question = v.question);
