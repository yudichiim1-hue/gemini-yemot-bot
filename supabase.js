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
  getAllUserConversations
};
