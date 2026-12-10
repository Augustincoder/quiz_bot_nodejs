-- Persist user-bot relationship status (blocked / deactivated / chat_not_found / active)
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS bot_blocked BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS bot_status TEXT NOT NULL DEFAULT 'active';
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS bot_status_updated_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_users_bot_blocked
  ON public.users (bot_blocked)
  WHERE bot_blocked = TRUE;
