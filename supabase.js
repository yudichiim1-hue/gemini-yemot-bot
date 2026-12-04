// ==========================================
// 🗄️ קובץ חיבור ופעולות מול Supabase
// ==========================================

const axios = require("axios");

const SUPABASE_URL = (process.env.SUPABASE_URL || "https://shjhpqeacfwzejsmqtpf.supabase.co/rest/v1").replace(/\/+$/, "");
const SUPABASE_KEY = process.env.SUPABASE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || "sb_publishable_DG490EpeEGCtRWTmkumdnQ_Nt_sCUCn";
const ENABLED = Boolean(SUPABASE_URL && SUPABASE_KEY);
const TZ = "Asia/Jerusalem";

const http = axios.create({
  baseURL: SUPABASE_URL,
  headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}`, "Content-Type": "application/json" },
  timeout: 5000
});

// תחילת היום לפי שעון ישראל (השרת רץ ב-UTC, ולכן לא משתמשים ב-setHours)
function israelMidnightIso(now = new Date()) {
  const day = new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit"
  }).format(now);
  const offset = new Intl.DateTimeFormat("en-US", { timeZone: TZ, timeZoneName: "longOffset" })
    .formatToParts(now)
    .find((p) => p.type === "timeZoneName")?.value?.replace("GMT", "") || "+02:00";
  return new Date(`${day}T00:00:00${offset}`).toISOString();
}

function daysAgoIso(days) {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
}

// נירמול קל לחיפוש: הופך אותיות סופיות לרגילות כדי שההשוואה תתאים לטקסט שנשמר
function normalizeForMatch(text) {
  return String(text || "")
    .replace(/[\u0591-\u05C7]/g, "")
    .replace(/ם/g, "מ").replace(/ן/g, "נ").replace(/ץ/g, "צ").replace(/ף/g, "פ").replace(/ך/g, "כ")
    .toLowerCase();
}

async function logConversation(phone, question, answer, model, userName = null, userCity = null) {
  if (!ENABLED) return;
  try {
    await http.post(
      "/conversation_logs",
      {
        phone: phone || "unknown",
        question: question || "",
        answer: answer || "",
        model: model || "unknown",
        user_name: userName,
        user_city: userCity
      },
      { headers: { Prefer: "return=minimal" } }
    );
  } catch (err) {
    console.error("❌ Supabase log error:", err.response?.data || err.message);
  }
}

async function isUserBanned(phone) {
  if (!ENABLED || !phone) return false;
  try {
    const response = await http.get("/banned_users", {
      params: { phone: `eq.${phone}`, select: "phone", limit: 1 }
    });
    return Array.isArray(response.data) && response.data.length > 0;
  } catch (err) {
    console.error("❌ Supabase ban check:", err.response?.data || err.message);
    return false;
  }
}

async function banUser(phone, reason = "חריגה מכללי השימוש") {
  if (!ENABLED || !phone) return false;
  try {
    await http.post(
      "/banned_users",
      { phone, reason },
      { headers: { Prefer: "resolution=merge-duplicates" }, params: { on_conflict: "phone" } }
    );
    return true;
  } catch (err) {
    console.error("❌ Error banning user:", err.response?.data || err.message);
    return false;
  }
}

async function unbanUser(phone) {
  if (!ENABLED || !phone) return false;
  try {
    await http.delete("/banned_users", { params: { phone: `eq.${phone}` } });
    return true;
  } catch (err) {
    console.error("❌ Error unbanning user:", err.response?.data || err.message);
    return false;
  }
}

async function getLatestConversationForToday(phone) {
  if (!ENABLED || !phone) return null;
  try {
    const response = await http.get("/conversation_logs", {
      params: {
        phone: `eq.${phone}`,
        created_at: `gte.${israelMidnightIso()}`,
        order: "id.desc",
        limit: 1
      }
    });
    return response.data?.[0] || null;
  } catch (err) {
    return null;
  }
}

async function getAllConversationsForToday(phone) {
  if (!ENABLED || !phone) return [];
  try {
    const response = await http.get("/conversation_logs", {
      params: {
        phone: `eq.${phone}`,
        created_at: `gte.${israelMidnightIso()}`,
        order: "id.asc"
      }
    });
    return response.data || [];
  } catch (err) {
    return [];
  }
}

// שיחות מהימים האחרונים, בסדר כרונולוגי (הישן לחדש)
async function getRecentConversations(phone, days = 14, limit = 40) {
  if (!ENABLED || !phone) return [];
  try {
    const response = await http.get("/conversation_logs", {
      params: {
        phone: `eq.${phone}`,
        created_at: `gte.${daysAgoIso(days)}`,
        order: "id.desc",
        limit
      },
      timeout: 6000
    });
    return Array.isArray(response.data) ? response.data.reverse() : [];
  } catch (err) {
    console.warn("⚠️ [Supabase getRecentConversations]", err.message || err);
    return [];
  }
}

// חיפוש שיחות עבר לפי מילות נושא, ממוין לפי מספר המילים שנמצאו
async function searchConversationsByTopic(phone, topicKeywords = [], days = 14, limit = 5) {
  const rows = await getRecentConversations(phone, days, 60);
  if (!rows.length) return [];

  const keywords = (topicKeywords || [])
    .map((k) => normalizeForMatch(k).trim())
    .filter((k) => k.length >= 2);

  if (!keywords.length) return rows.slice(-limit);

  return rows
    .map((row) => {
      const pool = normalizeForMatch(`${row.question || ""} ${row.answer || ""}`);
      const score = keywords.filter((kw) => pool.includes(kw)).length;
      return { row, score };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => (b.score - a.score) || ((b.row.id || 0) - (a.row.id || 0)))
    .slice(0, limit)
    .map((item) => item.row);
}

// שם או עיר אחרונים שנשמרו בשלושים הימים האחרונים
async function latestValueForUser(phone, column) {
  if (!ENABLED || !phone) return null;
  try {
    const response = await http.get("/conversation_logs", {
      params: {
        phone: `eq.${phone}`,
        [column]: "not.is.null",
        created_at: `gte.${daysAgoIso(30)}`,
        order: "id.desc",
        limit: 1,
        select: column
      }
    });
    return response.data?.[0]?.[column] ?? null;
  } catch (err) {
    return null;
  }
}

// כל השיחות של המספר, בלי הגבלת זמן, בדפים של 500 עד תקרה כוללת
async function getAllUserConversations(phone, maxRows = 5000) {
  if (!ENABLED || !phone) return [];
  const pageSize = 500;
  let all = [];
  let offset = 0;
  try {
    while (all.length < maxRows) {
      const response = await http.get("/conversation_logs", {
        params: {
          phone: `eq.${phone}`,
          select: "question,answer,created_at",
          order: "id.asc",
          limit: pageSize,
          offset
        },
        timeout: 10000
      });
      const page = Array.isArray(response.data) ? response.data : [];
      all = all.concat(page);
      if (page.length < pageSize) break;
      offset += pageSize;
    }
  } catch (err) {
    console.warn("⚠️ [Supabase getAllUserConversations]", err.message || err);
  }
  return all.slice(0, maxRows);
}

// וריאנטים של מילה עם אות סופית ובלי, כי הטקסט השמור יכול להכיל כל אחת מהן
function keywordVariants(kw) {
  const variants = [kw];
  const finals = { מ: "ם", נ: "ן", צ: "ץ", פ: "ף", כ: "ך" };
  const last = kw.slice(-1);
  if (finals[last]) variants.push(kw.slice(0, -1) + finals[last]);
  return variants;
}

// חיפוש בכל השיחות של המספר (ללא הגבלת זמן) לפי מילות נושא.
// מחזיר את השיחות התואמות ביותר, בסדר כרונולוגי
async function searchAllConversations(phone, keywords = [], limit = 5) {
  if (!ENABLED || !phone) return [];

  const kws = [...new Set((keywords || [])
    .map((k) => String(k || "").trim())
    .filter((k) => k.length >= 2 && /^[\u0590-\u05FFa-zA-Z0-9]+$/.test(k)))].slice(0, 6);
  if (!kws.length) return [];

  const clauses = kws
    .flatMap(keywordVariants)
    .flatMap((v) => [`question.ilike.*${v}*`, `answer.ilike.*${v}*`]);

  try {
    const response = await http.get("/conversation_logs", {
      params: {
        phone: `eq.${phone}`,
        or: `(${clauses.join(",")})`,
        select: "id,question,answer,created_at",
        order: "id.desc",
        limit: 80
      },
      timeout: 8000
    });
    const rows = Array.isArray(response.data) ? response.data : [];

    return rows
      .map((row) => {
        const pool = normalizeForMatch(`${row.question || ""} ${row.answer || ""}`);
        const score = kws.filter((kw) => pool.includes(normalizeForMatch(kw))).length;
        return { row, score };
      })
      .filter((item) => item.score > 0)
      .sort((a, b) => (b.score - a.score) || ((b.row.id || 0) - (a.row.id || 0)))
      .slice(0, limit)
      .map((item) => item.row)
      .reverse();
  } catch (err) {
    console.warn("⚠️ [Supabase searchAllConversations]", err.message || err);
    return [];
  }
}

// סשן שיחה שנשמר (היסטוריה, שפה, שם, עיר, ניסיונות חסימה). נחשב פג אחרי 10 דקות ללא פעילות
const SESSION_TTL_MS = 10 * 60 * 1000;

async function loadSession(phone) {
  if (!ENABLED || !phone) return null;
  try {
    const response = await http.get("/bot_sessions", {
      params: {
        phone: `eq.${phone}`,
        select: "history,language,persona,user_name,user_city,blocked_attempts,updated_at",
        limit: 1
      }
    });
    const row = response.data?.[0];
    if (!row) return null;
    if (Date.now() - new Date(row.updated_at).getTime() > SESSION_TTL_MS) return null;
    return {
      history: Array.isArray(row.history) ? row.history : [],
      language: row.language || "he",
      persona: row.persona || "רוני",
      userName: row.user_name ?? null,
      userCity: row.user_city ?? null,
      blockedAttempts: row.blocked_attempts || 0
    };
  } catch (err) {
    console.warn("⚠️ [Supabase loadSession]", err.response?.data || err.message);
    return null;
  }
}

// שומר רק שדות שמורשים להישמר. שדות אימות מנהל ו-timer נשארים בזיכרון בלבד
async function saveSession(phone, session) {
  if (!ENABLED || !phone) return;
  try {
    await http.post(
      "/bot_sessions",
      {
        phone,
        history: session.history || [],
        language: session.language || "he",
        persona: session.persona || "רוני",
        user_name: session.userName ?? null,
        user_city: session.userCity ?? null,
        blocked_attempts: session.blockedAttempts || 0,
        updated_at: new Date().toISOString()
      },
      { headers: { Prefer: "resolution=merge-duplicates" }, params: { on_conflict: "phone" } }
    );
  } catch (err) {
    console.error("❌ [Supabase saveSession]", err.response?.data || err.message);
  }
}

// ---------- הגדרות חיות (bot_settings) עם מטמון של דקה ----------
let settingsCache = { data: {}, at: 0 };

async function getSettings() {
  if (Date.now() - settingsCache.at < 60000) return settingsCache.data;
  if (!ENABLED) return settingsCache.data;
  try {
    const response = await http.get("/bot_settings", { params: { select: "key,value" } });
    const data = {};
    for (const row of response.data || []) data[row.key] = row.value;
    settingsCache = { data, at: Date.now() };
  } catch (err) {
    console.warn("⚠️ [Supabase getSettings]", err.response?.data || err.message);
    settingsCache.at = Date.now();
  }
  return settingsCache.data;
}

async function setSetting(key, value) {
  if (!ENABLED) return false;
  await http.post(
    "/bot_settings",
    { key, value, updated_at: new Date().toISOString() },
    { headers: { Prefer: "resolution=merge-duplicates" }, params: { on_conflict: "key" } }
  );
  settingsCache = { data: { ...settingsCache.data, [key]: value }, at: Date.now() };
  return true;
}

// ---------- בדיקות תפעול ----------
async function ping() {
  await http.get("/conversation_logs", { params: { select: "id", limit: 1 }, timeout: 5000 });
  return true;
}

// סטטיסטיקה של היום: סה"כ שיחות, מתקשרים ייחודיים, ופילוח לפי ספק AI
async function adminStats() {
  const response = await http.get("/conversation_logs", {
    params: { created_at: `gte.${israelMidnightIso()}`, select: "phone,model", limit: 5000 }
  });
  const rows = Array.isArray(response.data) ? response.data : [];
  const providers = { gemini: 0, openai: 0, openrouter: 0, none: 0, other: 0 };
  for (const row of rows) {
    const model = String(row.model || "");
    if (model.startsWith("gemini")) providers.gemini++;
    else if (model.startsWith("openai")) providers.openai++;
    else if (model.startsWith("openrouter")) providers.openrouter++;
    else if (model === "none") providers.none++;
    else providers.other++;
  }
  return { total: rows.length, callers: new Set(rows.map((r) => r.phone)).size, providers };
}

// שיחות אחרונות של מספרים שמסתיימים בארבע ספרות נתונות
async function recentLogsByLast4(last4) {
  if (!ENABLED || !/^\d{4}$/.test(last4)) return [];
  try {
    const response = await http.get("/conversation_logs", {
      params: {
        phone: `like.*${last4}`,
        select: "question,answer,created_at",
        order: "id.desc",
        limit: 3
      }
    });
    return Array.isArray(response.data) ? response.data : [];
  } catch (err) {
    return [];
  }
}

// מחיקת כל הנתונים של מספר: שיחות וסשן
async function deleteUserData(phone) {
  if (!ENABLED || !phone) return false;
  await Promise.all([
    http.delete("/conversation_logs", { params: { phone: `eq.${phone}` } }),
    http.delete("/bot_sessions", { params: { phone: `eq.${phone}` } }),
    http.delete("/language_progress", { params: { phone: `eq.${phone}` } })
  ]);
  return true;
}

// ---------- הסכמה לשמירת נתונים (user_consent) ----------
// סטטוסים: accepted | declined | withdrawn. מסד כבוי = אין שמירה, ולכן אין צורך בהסכמה
const consentCache = new Map();

async function getConsent(phone) {
  if (!ENABLED) return "accepted";
  if (!phone) return null;
  if (consentCache.has(phone)) return consentCache.get(phone);
  try {
    const response = await http.get("/user_consent", {
      params: { phone: `eq.${phone}`, select: "status", limit: 1 }
    });
    const status = response.data?.[0]?.status ?? null;
    if (status === "accepted") consentCache.set(phone, status);
    return status;
  } catch (err) {
    console.error("❌ [Supabase getConsent]", err.response?.data || err.message);
    return null;
  }
}

async function setConsent(phone, status) {
  if (!ENABLED || !phone) return false;
  try {
    await http.post(
      "/user_consent",
      { phone, status, updated_at: new Date().toISOString() },
      { headers: { Prefer: "resolution=merge-duplicates" }, params: { on_conflict: "phone" } }
    );
    if (status === "accepted") consentCache.set(phone, status);
    else consentCache.delete(phone);
    return true;
  } catch (err) {
    console.error("❌ [Supabase setConsent]", err.response?.data || err.message);
    return false;
  }
}

// ---------- התקדמות בתרגול שפה (language_progress) ----------
async function loadProgress(phone, language = "en") {
  if (!ENABLED || !phone) return null;
  try {
    const response = await http.get("/language_progress", {
      params: { phone: `eq.${phone}`, language: `eq.${language}`, select: "level,mistakes,sessions,lesson_index", limit: 1 }
    });
    const row = response.data?.[0] || null;
    console.log(`📚 [Progress] נטען: ${row ? `רמה ${row.level || "?"}, שיעור ${row.lesson_index ?? 0}` : "אין התקדמות שמורה"}`);
    return row;
  } catch (err) {
    console.error("❌ [Supabase loadProgress]", err.response?.data || err.message);
    return null;
  }
}

async function saveProgress(phone, language, { level, mistakes, sessions, lessonIndex }) {
  if (!ENABLED || !phone) return false;
  try {
    await http.post(
      "/language_progress",
      {
        phone,
        language,
        level: level || null,
        mistakes: mistakes || {},
        sessions: sessions || 0,
        lesson_index: lessonIndex || 0,
        updated_at: new Date().toISOString()
      },
      { headers: { Prefer: "resolution=merge-duplicates" }, params: { on_conflict: "phone,language" } }
    );
    console.log(`💾 [Progress] נשמר: רמה ${level || "?"}, שיעור ${lessonIndex || 0}`);
    return true;
  } catch (err) {
    console.error("❌ [Supabase saveProgress] לא נשמר:", err.response?.data || err.message);
    return false;
  }
}

// שמות הפונקציות נשארו כמו בקוד הקודם כדי שלא ישתנה server.js
async function getLatestUserNameForToday(phone) {
  return latestValueForUser(phone, "user_name");
}

async function getLatestUserCityForToday(phone) {
  return latestValueForUser(phone, "user_city");
}

module.exports = {
  logConversation,
  isUserBanned,
  banUser,
  unbanUser,
  getLatestConversationForToday,
  getAllConversationsForToday,
  getRecentConversations,
  searchConversationsByTopic,
  getLatestUserNameForToday,
  getLatestUserCityForToday,
  getAllUserConversations,
  searchAllConversations,
  loadSession,
  saveSession,
  getSettings,
  setSetting,
  ping,
  adminStats,
  recentLogsByLast4,
  deleteUserData,
  getConsent,
  setConsent,
  loadProgress,
  saveProgress
};
