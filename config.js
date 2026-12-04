// ==========================================
// ⚙️ קובץ הגדרות מערכת ומילים חסומות
// ==========================================

const normalizeText = (text) => {
  if (!text) return "";
  return text
    .replace(/[\u0591-\u05C7]/g, "")
    .replace(/[,.?!:;'"״׳`_\-*~#–—&?=<>/()\\[\]{}]/g, " ")
    .replace(/ם/g, "מ")
    .replace(/ן/g, "נ")
    .replace(/ץ/g, "צ")
    .replace(/ף/g, "פ")
    .replace(/ך/g, "כ")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
};

module.exports = {
  personaTriggers: ["תתנהג כמו", "מעכשיו אתה", "דבר כמו", "תדבר כמו", "תהיה"],
  
  nameTriggers: ["קרא לי", "שם שלי הוא", "השם שלי הוא", "קוראים לי", "שמי הוא"],
  changeNameTriggers: ["החלף שם", "שנה שם", "עדכן שם", "שנה את השם שלי", "החלף את השם שלי"],

  cityTriggers: ["אני גר ב", "אני גרה ב", "העיר שלי היא", "אני נמצא ב"],
  changeCityTriggers: ["החלף עיר", "שנה עיר", "עדכן עיר", "החלף עיר מגורים", "שנה עיר מגורים"],

  // הגדרות אבטחת מנהל
  adminLoginTriggers: ["כנס למצב מנהל", "מצב מנהל", "כניסת מנהל", "מצב ניהול", "הכנס למצב מנהל", "כניסות מנהל"],
  adminLogoutTriggers: ["צא ממצב מנהל", "יציאה ממצב מנהל", "צא ממצב ניהול"],

  searchKeywords: ["חפש", "חדשות", "עדכון", "היום", "מי", "מה", "איפה", "מתי", "כמה", "איך", "תוצאות", "מזג אוויר", "תוצאה", "מחיר", "שיר", "להשמיע", "להוריד", "נגן", "search", "news", "today", "who", "what", "where", "when", "how", "song", "play", "music"],

  resetTriggers: [
    "תתחיל מחדש", "תתחילי מחדש", "אפס שיחה", "איפוס שיחה",
    "שיחה חדשה", "התחל מחדש", "תמחק היסטוריה", "ניקוי היסטוריה"
  ].map(normalizeText),

  profileTriggers: [
    "מה אתה אומר עלי", "מה אתה חושב עלי", "תנתח אותי", "מה אתה יודע עלי",
    "מה אתה מכיר עלי", "תכיר אותי"
  ].map(normalizeText),

  selfDeleteTriggers: [
    "מחק את הזיכרון שלי", "מחק את כל השיחות שלי", "מחק את הנתונים שלי", "מחק הכל"
  ].map(normalizeText),

  practiceStartTriggers: ["תתרגל איתי", "בוא נתרגל", "תלמד אותי אנגלית", "תרגול אנגלית", "תתרגלי איתי"].map(normalizeText),
  practiceStopTriggers: ["סיים תרגול", "הפסק תרגול", "עצור תרגול", "סיימנו תרגול"].map(normalizeText),
  progressTriggers: ["מה הרמה שלי", "מה החולשות שלי", "איך אני מתקדם", "איך אני מתקדמת"].map(normalizeText),
  weatherTriggers: ["מזג אוויר", "מזג האוויר", "מזג אויר", "מה מזג האוויר"].map(normalizeText),
  trafficTriggers: ["פקקים", "פקק", "עומסי תנועה"].map(normalizeText),

  summaryTriggers: [
    "תסכם לי", "תסכמי לי", "סיכום", "מה דיברנו", "על מה דיברנו",
    "מי אני", "איך אני מכיר", "איך אני מתנהג", "תגדיר אותי", "מה אתה מכיר אותי"
  ].map(normalizeText),

  deepDetailsTriggers: [
    "תתעמק", "תתעמקי", "תרחיב", "תרחיבי", "בהרחבה",
    "תפרט", "תפרטי", "עוד מידע", "פירוט", "מידע מפורט"
  ].map(normalizeText),

  switchToEnglishTriggers: [
    "עבור לאנגלית", "דבר אנגלית", "אנגלית", "switch to english", "english please", "speak english"
  ].map(normalizeText),

  switchToHebrewTriggers: [
    "עבור לעברית", "דבר עברית", "עברית", "switch to hebrew", "hebrew please", "speak hebrew"
  ].map(normalizeText),

  blockedKeywords: [
    "סקס", "פורנו", "עירום", "זונה", "שרמוטה", "אונס",
    "זין", "כוס", "מזדיין", "להזדיין", "זיון", "מציצה",
    "סרט כחול", "אנאלי", "אוראלי", "גורן", "סטריפטיז", "איכסה"
  ].map(normalizeText),

  blockedResponseMarker: normalizeText("אני לא יכול לענות על זה, המפתחים שלי הגדירו לי כללי אבטחה קשיחים"),
  bannedUserResponse: "חשבונך נחסם לשימוש במערכת עקב חריגה מוגזמת מכללי השימוש",

  getWarningMessage: (attempts) => {
    if (attempts === 1) return "אני לא יכול לענות על זה זוהי אזהרה ראשונה מתוך שלוש במידה ותגיע לשלוש אזהרות תחסם מהמערכת";
    if (attempts === 2) return "אני לא יכול לענות על זה זוהי אזהרה שנייה מתוך שלוש באזהרה הבאה תחסם מהמערכת";
    return "חשבונך נחסם לשימוש במערכת עקב חריגה מוגזמת מכללי השימוש";
  }
};
