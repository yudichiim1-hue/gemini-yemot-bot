# סדר פריסה

## 1. Supabase (פעם אחת)
פותחים SQL Editor ומריצים את כל הקובץ `supabase_setup.sql`.
אפשר להריץ אותו שוב בלי נזק.

## 2. GitHub
- מעלים את הקבצים לענף הראשי (או לענף שמוגדר ב-Render): `server.js`, `config.js`, `prompts.js`, `supabase.js`, `package.json`, `render.yaml`, `.gitignore`.
- **לא** מעלים `cookies.txt`, `.env` או תיקיית `node_modules`.

## 3. Render: משתני סביבה
| שם | ערך |
|---|---|
| `WEBHOOK_SECRET` | נוצר אוטומטית. מעתיקים אותו מהמסך הזה |
| `YM_API_TOKEN` | טוקן ימות המשיח |
| `ADMIN_PHONE` | מספר המנהל, ספרות בלבד |
| `ADMIN_PASSWORD` | סיסמת מנהל, ספרות בלבד |
| `DEEPGRAM_API_KEY` | תמלול |
| `GEMINI_API_KEYS` | מפתחות Gemini מופרדים בפסיקים |
| `OPENAI_API_KEYS` | אופציונלי |
| `OPENROUTER_API_KEYS` | אופציונלי |
| `SUPABASE_URL` | כתובת הפרויקט |
| `SUPABASE_SERVICE_ROLE_KEY` | מפתח service role. בשרת בלבד |
| `YOUTUBE_API_KEY` | לחיפוש שירים |
| `YTDLP_COOKIES_FILE` | `/etc/secrets/cookies.txt` (אם משתמשים בעוגיות) |

**Secret Files (רק אם משתמשים בעוגיות):** מוסיפים קובץ בשם `cookies.txt`.

## 4. Render: פריסה
Deploy ואז בודקים בלוג, לפי הסדר:
- `🔐 [Secrets]` מציג את `cookies.txt` אם הוגדר
- `⬇️ [yt-dlp] גרסה עדכנית הותקנה`
- `🚀 Server running on port`

## 5. ימות המשיח
הכתובת בשלוחה:
`https://<שם-השירות>.onrender.com/?secret=<WEBHOOK_SECRET>`
בלי `secret` כל הקריאות נחסמות (403).

## 6. בדיקות אחרי הפריסה
1. `https://<שם-השירות>.onrender.com/health` מחזיר `ok`.
2. שיחה ראשונה: מופיעה שאלת ההסכמה. אומרים `כן`.
3. שאלה רגילה, מזג אוויר (`מה מזג האוויר בחיפה`), ופקודת מנהל (`כנס למצב מנהל` ואז הסיסמה).
4. שיר: `תשמיע לי את השיר ...` ובדיקת השורות `🔎 [YouTube]` ו-`📥 [Song]`.
5. תרגול: `תתרגל איתי אנגלית`.

## לפני הפריסה
אם הסודות של Supabase, סיסמת המנהל או מפתחות AI היו בקוד הישן ב-Git, סובבים אותם לפני הפריסה.
