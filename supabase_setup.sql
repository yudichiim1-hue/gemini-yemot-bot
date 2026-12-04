-- ==========================================
-- הקמת מסד הנתונים. מריצים פעם אחת ב-SQL Editor של Supabase.
-- אפשר להריץ שוב בבטחה: כל הפקודות idempotent.
-- ==========================================

-- 1) שיחות (זיכרון ותיעוד)
create table if not exists conversation_logs (
  id bigint generated always as identity primary key,
  phone text not null,
  question text,
  answer text,
  model text,
  user_name text,
  user_city text,
  created_at timestamptz not null default now()
);
create index if not exists conversation_logs_phone_created_idx on conversation_logs (phone, created_at);

-- 2) חסימות
create table if not exists banned_users (
  phone text primary key,
  reason text,
  created_at timestamptz not null default now()
);

-- 3) סשנים (נשמרים בין הפעלות של השרת)
create table if not exists bot_sessions (
  phone text primary key,
  history jsonb not null default '[]',
  language text not null default 'he',
  persona text,
  user_name text,
  user_city text,
  blocked_attempts int not null default 0,
  updated_at timestamptz not null default now()
);

-- 4) הגדרות חיות של המנהל
create table if not exists bot_settings (
  key text primary key,
  value jsonb,
  updated_at timestamptz not null default now()
);

-- 5) הסכמה לשמירת נתונים. סטטוס: accepted | declined | withdrawn
create table if not exists user_consent (
  phone text primary key,
  status text not null,
  updated_at timestamptz not null default now()
);

-- 6) התקדמות בתרגול אנגלית
create table if not exists language_progress (
  phone text not null,
  language text not null default 'en',
  level text,
  mistakes jsonb not null default '{}',
  sessions int not null default 0,
  lesson_index int not null default 0,
  updated_at timestamptz not null default now(),
  primary key (phone, language)
);
alter table language_progress add column if not exists lesson_index int not null default 0;

-- RLS: המפתח שהשרת משתמש בו (service role) עוקף את RLS,
-- ולכן מפתח anon או publishable לא יכול לקרוא או לכתוב לטבלאות האלה.
alter table conversation_logs enable row level security;
alter table banned_users enable row level security;
alter table bot_sessions enable row level security;
alter table bot_settings enable row level security;
alter table user_consent enable row level security;
alter table language_progress enable row level security;
