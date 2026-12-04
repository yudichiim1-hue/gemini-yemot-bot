// ==========================================
// 🚀 קובץ השרת הראשי המלא (לוגים מפורטים + Google TTS לפי טלפון + היזכרות לפי נושא)
// ==========================================

const express = require("express");
const axios = require("axios");
const crypto = require("crypto");
const fs = require("fs");
const { spawn } = require("child_process");
const path = require("path");
const FormData = require("form-data");
const ffmpeg = require("fluent-ffmpeg");

try {
  const ffmpegInstaller = require("@ffmpeg-installer/ffmpeg");
  if (ffmpegInstaller && ffmpegInstaller.path) {
    ffmpeg.setFfmpegPath(ffmpegInstaller.path);
  }
} catch (_) {}

const config = require("./config");
const prompts = require("./prompts");
const supabase = require("./supabase");

const app = express();
app.set("trust proxy", true);

app.use(express.urlencoded({ extended: true, limit: "50mb" }));
app.use(express.json({ limit: "50mb" }));

const ADMIN_PHONE = process.env.ADMIN_PHONE || "0556755846";
const ADMIN_PASSWORD = (process.env.ADMIN_PASSWORD || "").replace(/\s+/g, "");
const processedCalls = new Map();
const conversationHistory = new Map();
const requestLimits = new Map();
const AI_BUDGET_MS = 22000;
// המודל הברירת מחדל. מודלי 2.5 הוצאו משימוש למשתמשים חדשים
const GEMINI_DEFAULT_MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";

const RECALL_STOP_WORDS = new Set([
  "אתה", "זוכר", "זוכרת", "שאתמול", "אתמול", "היום", "שלשום", "היה", "היתה", "הייתה",
  "לנו", "שיחה", "שיחות", "דיברנו", "על", "בנוגע", "לזה", "מה", "איך", "למה", "מתי",
  "איפה", "מי", "האם", "אפשר", "תגיד", "תזכיר", "לי", "שלי", "היי", "נושא", "קודם", "קודמת"
]);

function buildCallerAudioId(phone, callId = "") {
  const safePhone = String(phone || "caller").replace(/[^\dA-Za-z_-]/g, "") || "caller";
  const safeCall = String(callId || "")
    .replace(/[^\dA-Za-z_-]/g, "")
    .slice(-10);
  const rand = Math.random().toString(36).slice(2, 6);
  return safeCall ? `${safePhone}_${safeCall}_${rand}` : `${safePhone}_${Date.now()}_${rand}`;
}

function isTopicRecallQuestion(text) {
  return /זוכר|דיברנו|היה לנו שיחה|שיחה על|תזכיר לי|בנוגע ל|מה דיברנו/i.test(String(text || ""));
}

// מחזיר את המילים שאחרי הטריגר הראשון שנמצא (לשם / עיר)
function extractAfterTrigger(normalized, triggers, maxWords = 1) {
  for (const trigger of triggers) {
    const idx = normalized.indexOf(trigger);
    if (idx === -1) continue;
    const value = normalized
      .slice(idx + trigger.length)
      .trim()
      .split(" ")
      .filter(Boolean)
      .slice(0, maxWords)
      .join(" ");
    if (value.length >= 2) return value;
  }
  return null;
}

function extractTopicKeywords(text) {
  const cleaned = String(text || "")
    .replace(/[^\u0590-\u05FFa-zA-Z0-9\s]/g, " ")
    .toLowerCase();

  return cleaned
    .split(/\s+/)
    .map((w) => (w.length > 3 ? w.replace(/^(ה|ו|ב|ל|מ|כ|ש)(?=.{2,})/, "") : w))
    .filter((w) => w.length >= 2 && !RECALL_STOP_WORDS.has(w));
}

const checkRateLimit = (phone) => {
  if (!phone || phone === "default_user" || phone === ADMIN_PHONE) return true;
  const now = Date.now();
  const userLog = requestLimits.get(phone) || [];
  const recentRequests = userLog.filter((timestamp) => now - timestamp < 60000);
  if (recentRequests.length >= 10) return false;
  recentRequests.push(now);
  requestLimits.set(phone, recentRequests);
  return true;
};

setInterval(() => {
  const now = Date.now();
  for (const [phone, session] of conversationHistory.entries()) {
    if (session.lastActive && now - session.lastActive > 10 * 60 * 1000) {
      if (session.timer) clearTimeout(session.timer);
      conversationHistory.delete(phone);
      console.log(`🧹 [Session Cleanup] נוקתה סשן ישן עבור ${phone}`);
    }
  }
}, 60 * 60 * 1000);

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

function sendYemotTtsResponse(res, text, returnFolder = "1") {
  const clean = (text || "")
    .replace(/[\r\n]+/g, " ")
    .replace(/[,.?!:;'"״׳`_\-*~#–—&?=<>/()\\[\]{}]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  res.set("Content-Type", "text/plain; charset=utf-8");
  console.log(`🟡 [Response TTS] שולח לימות המשיח (תיקייה /${returnFolder}): t-${clean}`);
  return res.send(`id_list_message=t-${clean}&go_to_folder=/${returnFolder}`);
}

function sendYemotFileResponse(res, folderNumber = "1", fileName = "000", returnFolder = "1") {
  res.set("Content-Type", "text/plain; charset=utf-8");
  const command = `id_list_message=l-/${folderNumber}.f-${fileName}&go_to_folder=/${returnFolder}`;
  console.log(`🟢 [Response File] שולח לימות המשיח (חזרה ל-/${returnFolder}): ${command}`);
  return res.send(command);
}

function convertToYemotWav(inputPath, outputPath) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    console.log(`🎚️ [FFmpeg] מתחיל המרה: ${path.basename(inputPath)} -> ${path.basename(outputPath)}`);
    ffmpeg(inputPath)
      .noVideo()
      .audioCodec("pcm_s16le")
      .audioChannels(1)
      .audioFrequency(8000)
      .format("wav")
      .on("end", () => {
        console.log(`✅ [FFmpeg] ההמרה הסתיימה תוך ${Date.now() - start}ms`);
        resolve();
      })
      .on("error", (err) => {
        console.error(`❌ [FFmpeg Error] כשל בהמרה (${Date.now() - start}ms):`, err.message || err);
        reject(err);
      })
      .save(outputPath);
  });
}

const TTS_CHUNK_CHARS = 180;

// Google TTS מקבל טקסט קצר בלבד לכל בקשה, לכן מחלקים לפי מילים
function chunkTextForTts(text, maxChars = TTS_CHUNK_CHARS) {
  const words = String(text || "").split(/\s+/).filter(Boolean);
  const chunks = [];
  let current = "";
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length > maxChars && current) {
      chunks.push(current);
      current = word;
    } else {
      current = candidate;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

// איחוד קבצי WAV שנוצרו באותו פורמט לקובץ אחד
function concatWavFiles(files, outputPath) {
  if (files.length === 1) {
    fs.copyFileSync(files[0], outputPath);
    return Promise.resolve();
  }
  const listPath = `${outputPath}.txt`;
  fs.writeFileSync(listPath, files.map((f) => `file '${f.replace(/'/g, "'\\''")}'`).join("\n"));
  const cleanupList = () => {
    try {
      if (fs.existsSync(listPath)) fs.unlinkSync(listPath);
    } catch (_) {}
  };
  return new Promise((resolve, reject) => {
    ffmpeg()
      .input(listPath)
      .inputOptions(["-f", "concat", "-safe", "0"])
      .outputOptions(["-c", "copy"])
      .format("wav")
      .on("end", () => {
        cleanupList();
        resolve();
      })
      .on("error", (err) => {
        cleanupList();
        reject(err);
      })
      .save(outputPath);
  });
}

async function generateAndUploadGoogleTts(text, token, fileBaseName, targetFolder = "1", lang = "he") {
  const stepStart = Date.now();
  const uniqueId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const convertedFilePath = path.join(__dirname, `temp_converted_${fileBaseName}_${uniqueId}.wav`);
  const tempFiles = [convertedFilePath];
  const remoteFileName = `${fileBaseName}.wav`;

  const safeText = String(text || "").trim();
  console.log(`🎙️ [Google-TTS] בקשת שמע עבור ${remoteFileName} (${safeText.length} תווים, תיקייה ${targetFolder})`);

  try {
    if (!safeText) {
      throw new Error("Empty text passed to Google TTS");
    }

    const chunks = chunkTextForTts(safeText);
    console.log(`🧩 [Google-TTS] מחולק ל-${chunks.length} מקטעים`);
    const partWavFiles = [];

    for (let i = 0; i < chunks.length; i++) {
      const rawPath = path.join(__dirname, `temp_raw_${fileBaseName}_${uniqueId}_${i}.mp3`);
      const partPath = path.join(__dirname, `temp_part_${fileBaseName}_${uniqueId}_${i}.wav`);
      tempFiles.push(rawPath, partPath);
      partWavFiles.push(partPath);

      const googleTtsUrl = `https://translate.google.com/translate_tts?ie=UTF-8&q=${encodeURIComponent(chunks[i])}&tl=${lang}&client=tw-ob`;
      const response = await axios.get(googleTtsUrl, {
        responseType: "arraybuffer",
        headers: { "User-Agent": "Mozilla/5.0" },
        timeout: 15000
      });
      if (!response.data || response.data.byteLength === 0) {
        throw new Error(`Google TTS returned an empty audio file for chunk ${i}`);
      }
      fs.writeFileSync(rawPath, Buffer.from(response.data));
      await convertToYemotWav(rawPath, partPath);
    }

    console.log(`🎙️ [Google-TTS] שלב 2/3: איחוד ${partWavFiles.length} מקטעים...`);
    await concatWavFiles(partWavFiles, convertedFilePath);

    const stat = fs.statSync(convertedFilePath);
    console.log(`📄 [WAV Check] קובץ ${path.basename(convertedFilePath)} מוכן | גודל: ${stat.size} bytes`);
    if (!stat.size || stat.size < 44) {
      throw new Error(`Converted WAV is empty or invalid (${stat.size} bytes)`);
    }

    console.log(`🎙️ [Google-TTS] שלב 3/3: מעלה ${remoteFileName} לימות המשיח...`);
    const form = new FormData();
    form.append("file", fs.createReadStream(convertedFilePath), {
      filename: remoteFileName,
      contentType: "audio/wav"
    });

    const uploadPath = `ivr2:/${targetFolder}/${remoteFileName}`;
    const uploadUrl = `https://www.call2all.co.il/ym/api/UploadFile?${new URLSearchParams({
      token: String(token),
      path: uploadPath
    }).toString()}`;

    const uploadRes = await axios.post(uploadUrl, form, {
      headers: form.getHeaders(),
      timeout: 30000,
      maxBodyLength: Infinity,
      maxContentLength: Infinity
    });
    console.log(`📬 [Yemot Upload] תגובה:`, uploadRes.data);

    if (uploadRes.data?.messageCode && String(uploadRes.data.messageCode) !== "0") {
      throw new Error(`Yemot upload error ${uploadRes.data.messageCode}: ${uploadRes.data.message || "unknown error"}`);
    }

    if (!uploadRes.data || (!uploadRes.data.path && !uploadRes.data.size)) {
      throw new Error(`Yemot did not confirm the uploaded file: ${JSON.stringify(uploadRes.data)}`);
    }

    console.log(`✅ [Google-TTS Done] הועלה בהצלחה (${Date.now() - stepStart}ms סה"כ): ${uploadRes.data.path || uploadPath}`);
    return true;
  } catch (err) {
    console.error(`❌ [Google-TTS Fail] נכשל אחרי ${Date.now() - stepStart}ms:`, err.response?.data || err.message || err);
    return false;
  } finally {
    for (const filePath of tempFiles) {
      try {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      } catch (cleanupError) {
        console.warn("⚠️ [Cleanup Temp] כשל במחיקת קובץ זמני:", cleanupError.message);
      }
    }
  }
}

const callGeminiSimple = async (model, payload, geminiApiKey, timeoutMs = 12000) => {
  const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${geminiApiKey}`;
  return axios.post(geminiUrl, payload, { headers: { "Content-Type": "application/json" }, timeout: timeoutMs });
};

// מזהה בקשת שיר בתשובת המודל. מחזיר null אם אין בקשה, מחרוזת ריקה אם אין שם שיר, או את שם השיר
function parseSongRequest(text) {
  const match = String(text || "").match(/PLAY_SONG\s*[:_\-]?\s*([^\n]*)/i);
  if (!match) return null;
  return match[1].replace(/["'׳״*]/g, "").trim();
}

// זיהוי בקשת שיר ישירות מהתמלול, בלי לשאול את המודל. מחזיר null אם זו לא בקשת שיר
const SONG_VERB_RE = /(?:^| )(תשמיע|תשמיעי|תשמיעו|השמע|השמיעי|תנגן|תנגני|נגן|נגני|תשים|תשימי|שים)(?: |$)(.*)$/;
const SONG_WANT_RE = /(?:^| )(?:אני )?רוצה לשמוע(?: |$)(.*)$/;
const QUESTION_WORDS = new Set(["מה", "איך", "מי", "למה", "איפה", "מתי", "כמה", "האם"]);

function detectSongIntent(norm) {
  let name = null;
  const verb = norm.match(SONG_VERB_RE);
  if (verb) {
    const verbWord = verb[1];
    const rest = verb[2].trim();
    const firstWord = rest.split(" ")[0] || "";
    // "תשמע מה..." או "שים לב" הם שאלות או ביטויים, לא בקשת שיר
    if (QUESTION_WORDS.has(firstWord)) return null;
    if (verbWord === "שים" && firstWord === "לב") return null;
    const hasSongMarker = /^(לי|לנו|את|שיר)( |$)/.test(rest) || ["תשמיע", "תשמיעי", "תשמיעו", "תנגן", "תנגני"].includes(verbWord);
    if (!hasSongMarker) return null;
    name = rest;
  } else {
    const want = norm.match(SONG_WANT_RE);
    if (!want) return null;
    name = want[1].trim();
  }

  name = name
    .replace(/^((לי|לנו|את|אה|השיר|שיר|הבא|הבאה) )+/, "")
    .replace(/( (בבקשה|תודה|עכשיו|רגע))+$/, "")
    .trim();
  return { name };
}

// נתיב ל-yt-dlp: קודם YTDLP_PATH, אחר כך הבינארי שנשמר בתיקיית bin בזמן הבנייה, ואחרון ה-PATH
const YTDLP_RUNTIME_PATH = path.join(require("os").tmpdir(), "yt-dlp");
function resolveYtDlp() {
  if (process.env.YTDLP_PATH) return process.env.YTDLP_PATH;
  const local = path.join(__dirname, "bin", "yt-dlp");
  if (fs.existsSync(local)) return local;
  return YTDLP_RUNTIME_PATH;
}

// מוריד את yt-dlp בזמן ההפעלה אם הוא לא קיים. לא תלוי בהגדרת Build Command ב-Render
async function ensureYtDlp(force = false) {
  if (process.env.YTDLP_PATH) return;
  const target = resolveYtDlp();
  if (!force && fs.existsSync(target)) return;
  try {
    const res = await axios.get("https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux", {
      responseType: "arraybuffer",
      timeout: 120000,
      maxRedirects: 5
    });
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmpPath = `${target}.new`;
    fs.writeFileSync(tmpPath, Buffer.from(res.data));
    fs.chmodSync(tmpPath, 0o755);
    fs.renameSync(tmpPath, target);
    console.log(`⬇️ [yt-dlp] גרסה עדכנית הותקנה: ${target}`);
  } catch (err) {
    console.error("❌ [yt-dlp] הורדה נכשלה:", err.message);
  }
}

function runYtDlp(args, timeoutMs = 90000) {
  return new Promise((resolve, reject) => {
    const child = spawn(resolveYtDlp(), args, { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (d) => { stderr += d.toString(); });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("yt-dlp timeout"));
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`yt-dlp exit ${code}: ${stderr.trim().slice(-300)}`));
    });
  });
}

// לקוחות שונים של יוטיוב נחסמים בצורה שונה. מנסים אותם בזה אחר זה עד שאחד עובד
const YTDLP_PLAYER_CLIENTS = ["android", "ios", "tv", "web_safari"];

// מוריד את האודיו הטוב ביותר של הסרטון. ffmpeg ממיר אותו אחר כך ל-WAV
async function downloadAudioWithYtDlp(videoUrl, outBase) {
  const baseArgs = [
    "-f", "bestaudio/best",
    "--no-playlist",
    "--no-warnings",
    "--no-part",
    "--js-runtimes", "node",
    "--remote-components", "ejs:github",
    "-o", `${outBase}.%(ext)s`
  ];
  // yt-dlp כותב את העוגיות בחזרה לקובץ בסיום. קובץ Secret ב-Render הוא לקריאה בלבד, לכן עובדים על העתק זמני
  if (process.env.YTDLP_COOKIES_FILE) {
    const source = process.env.YTDLP_COOKIES_FILE;
    if (fs.existsSync(source)) {
      const workCopy = path.join(require("os").tmpdir(), "yt-cookies-work.txt");
      fs.copyFileSync(source, workCopy);
      baseArgs.push("--cookies", workCopy);
    } else {
      console.warn(`⚠️ [yt-dlp] קובץ העוגיות לא נמצא: ${source}`);
    }
  }
  if (process.env.YTDLP_PROXY) baseArgs.push("--proxy", process.env.YTDLP_PROXY);

  const dir = path.dirname(outBase);
  const prefix = path.basename(outBase) + ".";
  let lastError = null;

  for (const client of YTDLP_PLAYER_CLIENTS) {
    try {
      await runYtDlp([...baseArgs, "--extractor-args", `youtube:player_client=${client}`, videoUrl]);
      const found = fs.readdirSync(dir).find((f) => f.startsWith(prefix));
      if (found) return path.join(dir, found);
      lastError = new Error("yt-dlp did not produce an audio file");
    } catch (err) {
      lastError = err;
      console.warn(`⚠️ [yt-dlp] לקוח ${client} נכשל: ${String(err.message).slice(0, 120)}`);
    }
  }
  throw lastError || new Error("yt-dlp failed");
}

// מחזיר מזהה סרטון אמיתי מ-YouTube לפי שם שיר. דורש YOUTUBE_API_KEY
async function searchYoutubeVideoId(query) {
  const key = process.env.YOUTUBE_API_KEY;
  if (!key) {
    console.warn("⚠️ [YouTube] חסר YOUTUBE_API_KEY");
    return null;
  }
  const response = await axios.get("https://www.googleapis.com/youtube/v3/search", {
    params: { part: "snippet", type: "video", maxResults: 1, q: query, key },
    timeout: 8000
  });
  const videoId = response.data?.items?.[0]?.id?.videoId || null;
  console.log(`🔎 [YouTube] "${query}" -> ${videoId || "לא נמצא"}`);
  return videoId;
}

async function downloadAndUploadToYemot(targetInput, token, fileBaseName, targetFolder = "1") {
  const stepStart = Date.now();
  const uniqueId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const tempMp3Path = path.join(__dirname, `temp_song_${fileBaseName}_${uniqueId}.mp3`);
  const tempWavPath = path.join(__dirname, `temp_song_${fileBaseName}_${uniqueId}.wav`);
  const remoteFileName = `${fileBaseName}.wav`;

  try {
    // קישור יוטיוב מזוהה ישירות. שם שיר נשלח לחיפוש אמיתי ב-YouTube Data API, ורק אז מקבלים מזהה סרטון
    let videoUrl = null;
    if (/^https?:\/\//i.test(targetInput)) {
      const match = targetInput.match(/(?:v=|\/)([0-9A-Za-z_-]{11})/);
      if (match) videoUrl = `https://www.youtube.com/watch?v=${match[1]}`;
    } else {
      const videoId = await searchYoutubeVideoId(targetInput);
      if (videoId) videoUrl = `https://www.youtube.com/watch?v=${videoId}`;
    }
    if (!videoUrl) throw new Error(`לא נמצא סרטון מתאים עבור: ${targetInput}`);

    console.log(`🎵 [Song] מתחיל הורדה עבור ${remoteFileName} מ: ${videoUrl}`);
    const downloadedPath = await downloadAudioWithYtDlp(videoUrl, path.join(__dirname, `temp_song_${fileBaseName}_${uniqueId}`));
    console.log(`📥 [Song] הורדה הסתיימה: ${path.basename(downloadedPath)}`);

    await convertToYemotWav(downloadedPath, tempWavPath);
    const wavSize = fs.statSync(tempWavPath).size;
    if (wavSize < 44) throw new Error("המרת השיר ל-WAV נכשלה או יצרה קובץ ריק");

    const form = new FormData();
    form.append("file", fs.createReadStream(tempWavPath), {
      filename: remoteFileName,
      contentType: "audio/wav"
    });

    const uploadPath = `ivr2:/${targetFolder}/${remoteFileName}`;
    const uploadUrl = `https://www.call2all.co.il/ym/api/UploadFile?${new URLSearchParams({
      token: String(token),
      path: uploadPath
    }).toString()}`;

    const uploadRes = await axios.post(uploadUrl, form, {
      headers: form.getHeaders(),
      timeout: 45000,
      maxBodyLength: Infinity,
      maxContentLength: Infinity
    });

    console.log(`📬 [Song Upload] תגובה תוך ${Date.now() - stepStart}ms:`, uploadRes.data);

    if (uploadRes.data?.messageCode && String(uploadRes.data.messageCode) !== "0") {
      throw new Error(`Yemot upload error ${uploadRes.data.messageCode}: ${uploadRes.data.message || "unknown error"}`);
    }

    return Boolean(uploadRes.data && (uploadRes.data.path || uploadRes.data.size));
  } catch (err) {
    console.error(`❌ [Song Fail] נכשל אחרי ${Date.now() - stepStart}ms:`, err.response?.data || err.message || err);
    return false;
  } finally {
    try {
      const prefix = `temp_song_${fileBaseName}_${uniqueId}`;
      for (const f of fs.readdirSync(__dirname)) {
        if (f.startsWith(prefix)) fs.unlinkSync(path.join(__dirname, f));
      }
    } catch (cleanupError) {
      console.warn("⚠️ [Song Cleanup] כשל בניקוי קבצי שיר:", cleanupError.message);
    }
    for (const filePath of [tempMp3Path, tempWavPath]) {
      try {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      } catch (cleanupError) {
        console.warn("⚠️ [Song Cleanup] כשל במחיקת קובץ זמני:", cleanupError.message);
      }
    }
  }
}

// זיכרון של השגיאות האחרונות, לפקודת "שגיאות אחרונות"
const recentErrors = [];
const originalConsoleError = console.error;
console.error = (...args) => {
  const msg = args
    .map((a) => {
      if (a instanceof Error) return a.message;
      if (typeof a === "string") return a;
      try {
        return JSON.stringify(a);
      } catch (_) {
        return "[object]";
      }
    })
    .join(" ")
    .slice(0, 200);
  recentErrors.push({ at: Date.now(), msg });
  if (recentErrors.length > 20) recentErrors.shift();
  originalConsoleError(...args);
};

// "שתיים שתיים שלוש" או "2 2 3" -> "223"
const SPOKEN_DIGITS = { אפס: "0", אחת: "1", אחד: "1", שתיים: "2", שניים: "2", שתי: "2", שלוש: "3", ארבע: "4", חמש: "5", שש: "6", שבע: "7", שמונה: "8", תשע: "9" };
function spokenToDigits(text) {
  const map = Object.fromEntries(Object.entries(SPOKEN_DIGITS).map(([word, digit]) => [normalizeText(word), digit]));
  return normalizeText(text).split(" ").map((w) => map[w] ?? w).join("").replace(/\D/g, "");
}

// נעילה זמנית אחרי ניסיונות סיסמה שגויים
const ADMIN_MAX_FAILS = 3;
const ADMIN_LOCK_MS = 15 * 60 * 1000;
const adminFails = new Map();
function isAdminLocked(phone) {
  const f = adminFails.get(phone);
  return Boolean(f && f.until && Date.now() < f.until);
}
function registerAdminFail(phone) {
  const f = adminFails.get(phone) || { count: 0, until: 0 };
  f.count += 1;
  if (f.count >= ADMIN_MAX_FAILS) {
    f.until = Date.now() + ADMIN_LOCK_MS;
    f.count = 0;
  }
  adminFails.set(phone, f);
}

// מרחק עריכה בין שתי מילים: כמה החלפות/הוספות/מחיקות צריך כדי להפוך אחת לשנייה
function levenshtein(a, b) {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }
  }
  return dp[a.length][b.length];
}

// מזהה ביטוי גם כשהתמלול טעה באות אחת (במילים של 4 אותיות ומעלה)
function fuzzyIncludes(norm, phrase) {
  if (norm.includes(phrase)) return true;
  const words = norm.split(" ").filter(Boolean);
  const target = phrase.split(" ").filter(Boolean);
  if (!target.length || words.length < target.length) return false;
  const close = (a, b) => a === b || (Math.min(a.length, b.length) >= 4 && levenshtein(a, b) <= 1);
  for (let i = 0; i <= words.length - target.length; i++) {
    if (target.every((w, k) => close(words[i + k], w))) return true;
  }
  return false;
}

// מילות מפתח שמעדיפים ש-Deepgram ישמע נכון כשמנהל מחובר
const ADMIN_KEYTERMS = [
  "סטטיסטיקה", "שיחות אחרונות", "שגיאות אחרונות", "סטטוס שירותים", "חסום מספר",
  "שחרר מספר", "מחק זיכרון", "מצב תחזוקה", "הודעה לכולם", "הפעל שירים", "כבה שירים",
  "צא ממצב מנהל", "עזרה"
];

// ---------- מזג אוויר (Open-Meteo, בלי מפתח) ----------
const WEATHER_CODES = {
  0: "בהיר", 1: "בהיר בחלקו", 2: "מעונן חלקית", 3: "מעונן", 45: "ערפל", 48: "ערפל",
  51: "טפטוף קל", 53: "טפטוף", 55: "טפטוף חזק", 61: "גשם קל", 63: "גשם", 65: "גשם חזק",
  71: "שלג קל", 73: "שלג", 75: "שלג כבד", 80: "ממטרים קלים", 81: "ממטרים", 82: "ממטרים חזקים",
  95: "סופת רעמים", 96: "סופת רעמים עם ברד", 99: "סופת רעמים עם ברד חזק"
};

async function getWeatherText(city) {
  const geo = await axios.get("https://geocoding-api.open-meteo.com/v1/search", {
    params: { name: city, count: 1, language: "he", format: "json" },
    timeout: 6000
  });
  const place = geo.data?.results?.[0];
  if (!place) return `לא מצאתי את העיר ${city}. נסה לומר את השם בצורה אחרת`;

  const forecast = await axios.get("https://api.open-meteo.com/v1/forecast", {
    params: {
      latitude: place.latitude,
      longitude: place.longitude,
      current: "temperature_2m,apparent_temperature,weather_code",
      timezone: "Asia/Jerusalem"
    },
    timeout: 6000
  });
  const now = forecast.data?.current;
  if (!now) return "לא הצלחתי לקבל את מזג האוויר כרגע";
  const condition = WEATHER_CODES[now.weather_code] || "מצב לא ידוע";
  return `ב${place.name} יש כעת ${Math.round(now.temperature_2m)} מעלות, מרגיש כמו ${Math.round(now.apparent_temperature)}, ${condition}`;
}

// ---------- מורה אנגלית ----------
const PRACTICE_WEAKNESS_ADVICE = {
  tense: "זמנים של פעלים, במיוחד עבר והווה",
  articles: "השימוש ב a ו the",
  prepositions: "מילות יחס כמו in on at",
  "word order": "סדר המילים בתוך משפט",
  vocabulary: "אוצר מילים בסיסי",
  pronunciation: "הגייה",
  agreement: "התאמה בין נושא לפועל",
  other: "דקדוק כללי"
};

// מבקש מהמודל תשובה מובנית ב-JSON: תשובה קולית, רמה משוערת, וטעויות
async function callPracticeTutor({ key, systemInstruction, history, userText }) {
  const contents = [
    ...history.map((m) => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.content }] })),
    { role: "user", parts: [{ text: userText }] }
  ];
  const response = await axios.post(
    `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_DEFAULT_MODEL}:generateContent`,
    {
      systemInstruction: { parts: [{ text: systemInstruction }] },
      contents,
      generationConfig: { responseMimeType: "application/json" }
    },
    { headers: { "Content-Type": "application/json", "x-goog-api-key": key }, timeout: 15000 }
  );
  const raw = (response.data?.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("").trim();
  try {
    return JSON.parse(raw);
  } catch (_) {
    return { reply: raw, level: null, mistakes: [] };
  }
}

const ENGLISH_LESSONS = [
  "greetings and introducing yourself: my name is, I am from",
  "numbers and telling the time",
  "present simple for daily routines: I wake up at seven",
  "present simple questions and negatives: do you, does she, I do not",
  "there is and there are: describing a room",
  "food and ordering in a restaurant: I would like, can I have",
  "past simple with regular verbs: I walked, I played",
  "past simple with irregular verbs: I went, I saw, I ate",
  "directions and places: next to, opposite, turn left",
  "future with going to: I am going to travel",
  "comparatives and superlatives: bigger than, the best",
  "present perfect: I have been to, I have never",
  "phone conversations: can I speak to, hold on please"
];

// המורה מנהל את השיעור: הוא נותן את התרגיל הבא בעצמו, והתלמיד לא בוחר נושא
function buildPracticeInstruction(practice) {
  const lessonNumber = practice.lessonIndex + 1;
  const lesson = ENGLISH_LESSONS[practice.lessonIndex] || "free conversation practice at the student level";
  const weak = Object.entries(practice.mistakeCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([type]) => PRACTICE_WEAKNESS_ADVICE[type] || type)
    .join(", ") || "none yet";
  return `You are an English teacher who RUNS the lesson on a phone call. The student does not choose the topic, you do.
Current lesson ${lessonNumber} of ${ENGLISH_LESSONS.length}: ${lesson}.
Student level estimate: ${practice.level || "unknown, estimate it from the answers"}.
Weak points to reinforce: ${weak}.
Exercises done on this lesson so far: ${practice.exercises}.
Each turn:
1) Briefly evaluate the student's last answer. If it had a mistake, correct only the most important one in one short sentence.
2) Give the NEXT exercise yourself: repeat after me, fill in the blank, translate a short sentence, or answer a question about the lesson topic. Never ask the student what they want to learn.
3) If the student changes the subject, politely bring them back to the lesson.
4) After about 3 good exercises on this lesson, set advance to true and open the next lesson with a short explanation and the first exercise.
Keep the reply under 40 words, simple English, no lists. Use no punctuation except a question mark at the end.
Return ONLY JSON: {"reply": "...", "level": "A1 or A2 or B1 or B2 or C1", "advance": true or false, "mistakes": [{"said": "...", "better": "...", "type": "tense or articles or prepositions or word order or vocabulary or pronunciation or agreement or other"}]}`;
}

function summarizeProgress(level, mistakeCounts) {
  const top = Object.entries(mistakeCounts).sort((a, b) => b[1] - a[1]).slice(0, 3);
  const weak = top.length
    ? `הנקודות שצריך לחזק: ${top.map(([t]) => PRACTICE_WEAKNESS_ADVICE[t] || t).join(", ")}`
    : "עוד אין מספיק נתונים על חולשות";
  return `הרמה המשוערת שלך היא ${level || "עדיין לא נקבעה"}. ${weak}`;
}

// שולח תשובה קולית בשפה שנבחרה, עם נפילה לקול של ימות המשיח אם יש כשל
async function respondWithSpeech(res, text, lang, token, fileBaseName, targetFolder, returnFolder) {
  const ok = await generateAndUploadGoogleTts(text, token, fileBaseName, targetFolder, lang);
  if (ok) return sendYemotFileResponse(res, targetFolder, fileBaseName, returnFolder);
  return sendYemotTtsResponse(res, text, returnFolder);
}

// ---------- זמן, תאריך, ברכה, וחירום ----------
// התאמה לביטויים שלמים בתוך משפט
function containsAnyPhrase(norm, phrases) {
  return phrases.some((p) => ` ${norm} `.includes(` ${normalizeText(p)} `));
}

const ISRAEL_TZ = "Asia/Jerusalem";
const HEB_ONES = ["", "אחת", "שתיים", "שלוש", "ארבע", "חמש", "שש", "שבע", "שמונה", "תשע"];
const HEB_TEENS = ["עשר", "אחת עשרה", "שתיים עשרה", "שלוש עשרה", "ארבע עשרה", "חמש עשרה", "שש עשרה", "שבע עשרה", "שמונה עשרה", "תשע עשרה"];
const HEB_TENS = ["", "", "עשרים", "שלושים", "ארבעים", "חמישים"];

// מספר בעברית מדוברת, לשימוש בדיבור: 0 עד 59
function hebrewNumber(n) {
  if (n === 0) return "אפס";
  if (n < 10) return HEB_ONES[n];
  if (n < 20) return HEB_TEENS[n - 10];
  const tens = HEB_TENS[Math.floor(n / 10)];
  const ones = n % 10;
  return ones ? `${tens} ו${HEB_ONES[ones]}` : tens;
}

function israelParts(now = new Date()) {
  const parts = {};
  for (const p of new Intl.DateTimeFormat("en-GB", { timeZone: ISRAEL_TZ, year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", hour12: false }).formatToParts(now)) {
    parts[p.type] = Number(p.value);
  }
  return parts;
}

function spokenTimeNow() {
  const { hour, minute } = israelParts();
  const h12 = hour % 12 || 12;
  const period = hour >= 5 && hour < 12 ? "בבוקר" : hour >= 12 && hour < 17 ? "בצהריים" : hour >= 17 && hour < 21 ? "בערב" : "בלילה";
  return `השעה ${hebrewNumber(h12)}${minute ? ` ו${hebrewNumber(minute)} דקות` : ""} ${period}`;
}

function spokenDateNow() {
  const now = new Date();
  const { day, month, year } = israelParts(now);
  const monthName = new Intl.DateTimeFormat("he-IL", { timeZone: ISRAEL_TZ, month: "long" }).format(now);
  return `היום ${hebrewNumber(day)} ב${monthName} ${year}`;
}

function spokenWeekdayNow() {
  const weekday = new Intl.DateTimeFormat("he-IL", { timeZone: ISRAEL_TZ, weekday: "long" }).format(new Date());
  return `היום ${weekday}`;
}

// ברכה לפי שעה, עם שם המשתמש (אם אישר שמירה), והשאלה האחרונה שלו אם הייתה לפני יותר משעה
async function buildGreeting(phone, session) {
  const { hour } = israelParts();
  const part = hour >= 5 && hour < 12 ? "בוקר טוב" : hour >= 12 && hour < 17 ? "צהריים טובים" : hour >= 17 && hour < 22 ? "ערב טוב" : "לילה טוב";
  const name = session.userName ? ` ${session.userName}` : "";
  let last = "";
  const rows = await supabase.getRecentConversations(phone, 30, 1);
  const row = rows[rows.length - 1];
  if (row?.question && row.created_at && Date.now() - new Date(row.created_at).getTime() > 60 * 60 * 1000) {
    last = ` בפעם שעברה שאלת: ${String(row.question).slice(0, 60)}.`;
  }
  return `${part}${name}.${last}`;
}

// מזהה מצב חירום לפי ביטויים נפוצים. מחזיר את הנוסח שיש להשמיע, או null
function emergencyReply(norm) {
  const triggers = [
    "בסכנה", "אני בסכנה", "מדמם", "מדממת", "נדקרתי", "נדקר", "נפצעתי", "פצוע", "פצועה",
    "תאונה", "שריפה", "מישהו פורץ", "פורץ לבית", "מכה אותי", "אלימות", "מאיים עלי",
    "להתאבד", "אני רוצה למות", "לא רוצה לחיות", "לסיים את החיים", "לפגוע בעצמי"
  ].map(normalizeText);
  if (!triggers.some((t) => norm.includes(t))) return null;
  return "נשמע שאתה במצב קשה. אם אתה בסכנה עכשיו, התקשר מיד ל-101 לאמבולנס, ל-100 למשטרה או ל-102 לכיבוי. לתמיכה רגשית אפשר לפנות לערן בטלפון 1201 בכל שעה. אני מערכת קולית ולא יכול להחליף עזרה אנושית. אם אתה רוצה, תספר לי מה קורה";
}

const CONSENT_QUESTION = "לפני שנתחיל, השיחות שלנו נשמרות במערכת כדי שאזכור אותך ואוכל לענות על שאלות על שיחות קודמות. אפשר למחוק את הנתונים בכל עת על ידי שתאמר מחק את הזיכרון שלי. האם אתה מאשר שמירת נתונים? אמור כן או לא";
const consentPending = new Map();

// מזהה תשובה כן או לא לפי מילים שלמות. לא מזוהה מחזיר null
function parseConsentAnswer(norm) {
  // הרשימות עוברות אותו נירמול כמו התמלול (ן הופך ל-נ), ומותרת טעות של אות אחת במילים ארוכות מ-2 אותיות
  const NO_WORDS = ["לא", "אל", "לאא", "מסרב", "מסרבת", "no", "nope", "nah"].map(normalizeText);
  const YES_WORDS = ["כן", "כנ", "כ", "בטח", "מאשר", "מאשרת", "מסכים", "מסכימה", "אישור", "אשר", "בסדר", "אוקי", "אוקיי", "נכון", "ברור", "כמובן", "יאללה", "yes", "yeah", "yep", "ok", "okay", "sure"].map(normalizeText);
  const words = norm.split(" ").filter(Boolean);
  const matches = (list) => words.some((w) => list.some((k) => w === k || (k.length >= 3 && w.length >= 3 && levenshtein(w, k) <= 1)));
  const no = matches(NO_WORDS);
  const yes = matches(YES_WORDS);
  if (no && !yes) return "no";
  if (yes && !no) return "yes";
  return null;
}

const ADMIN_HELP_TEXT = "הפקודות: סטטיסטיקה, שיחות אחרונות ואחריהן ארבע ספרות, שגיאות אחרונות, סטטוס שירותים, חסום מספר, שחרר מספר, מחק זיכרון, כבה או הפעל שירים, כבה או הפעל חיפוש, מצב תחזוקה, בטל מצב תחזוקה, הודעה לכולם, בטל הודעה, החלף למודל מהיר, החלף למודל חכם, החלף למודל אוטומטי, צא ממצב מנהל. אחרי חסום או שחרר אפשר לומר את המספר בשורה נפרדת";

async function checkServices(keys) {
  const check = async (name, fn) => {
    try {
      await fn();
      return `${name} תקין`;
    } catch (_) {
      return `${name} לא מגיב`;
    }
  };
  const results = await Promise.all([
    check("מסד הנתונים", () => supabase.ping()),
    check("ג'מיני", () => keys.gemini
      ? axios.get("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1", { headers: { "x-goog-api-key": keys.gemini }, timeout: 5000 })
      : Promise.reject(new Error("no key"))),
    check("תמלול", () => keys.deepgram
      ? axios.get("https://api.deepgram.com/v1/projects", { headers: { Authorization: `Token ${keys.deepgram}` }, timeout: 5000 })
      : Promise.reject(new Error("no key")))
  ]);
  return results.join(". ");
}

// פקודות מנהל. מחזיר טקסט לתשובה לימות המשיח
async function handleAdminCommand({ norm, session, keys }) {
  console.log(`🛠️ [Admin] תמלול: "${norm}"`);
  const has = (...phrases) => phrases.some((p) => fuzzyIncludes(norm, normalizeText(p)));
  const digitsInUtterance = spokenToDigits(norm);

  // פעולה שממתינה למספר טלפון או לאישור
  if (session.adminPending && Date.now() < session.adminPending.expires) {
    const pending = session.adminPending;
    session.adminPending = null;

    if (pending.action === "delete") {
      if (has("אשר")) {
        await supabase.deleteUserData(pending.phone);
        return `כל הזיכרון של המספר שמסתיים ב ${pending.phone.slice(-4)} נמחק`;
      }
      return "הפעולה בוטלה";
    }

    if (pending.action === "delete_number") {
      if (has("בטל")) return "הפעולה בוטלה";
      if (digitsInUtterance.length < 9) {
        session.adminPending = { ...pending, expires: Date.now() + 60000 };
        return "לא שמעתי מספר מלא. אמור את מספר הטלפון המלא בספרות";
      }
      session.adminPending = { action: "delete", phone: digitsInUtterance, expires: Date.now() + 60000 };
      return `אמור אשר כדי למחוק את כל הזיכרון של ${digitsInUtterance}, או אמור בטל`;
    }

    if (pending.action === "unban" || pending.action === "ban") {
      if (has("בטל")) return "הפעולה בוטלה";
      if (digitsInUtterance.length < 9) {
        session.adminPending = { ...pending, expires: Date.now() + 60000 };
        return "לא שמעתי מספר מלא. אמור את מספר הטלפון המלא בספרות";
      }
      if (pending.action === "unban") {
        await supabase.unbanUser(digitsInUtterance);
        return `החסימה של ${digitsInUtterance} בוטלה`;
      }
      await supabase.banUser(digitsInUtterance, "נחסם על ידי המנהל");
      return `המספר ${digitsInUtterance} נחסם`;
    }
  }

  if (has("צא ממצב מנהל", "יציאה ממצב מנהל", "צא ממצב ניהול")) {
    session.isAdminAuthenticated = false;
    return "יצאת ממצב מנהל בהצלחה במה עוד אוכל לעזור";
  }
  if (has("עזרה", "מה אפשר")) return ADMIN_HELP_TEXT;

  if (has("סטטיסטיקה")) {
    const s = await supabase.adminStats();
    return `היום יש ${s.total} שיחות מ ${s.callers} מתקשרים. ג'מיני ${s.providers.gemini}, OpenAI ${s.providers.openai}, OpenRouter ${s.providers.openrouter}, כישלונות AI ${s.providers.none}`;
  }

  if (has("שיחות אחרונות")) {
    const last4 = digitsInUtterance.slice(-4);
    if (last4.length < 4) return "אמור ארבע ספרות אחרונות של המספר";
    const rows = await supabase.recentLogsByLast4(last4);
    if (!rows.length) return `לא נמצאו שיחות למספר שמסתיים ב ${last4.split("").join(" ")}`;
    return rows.map((r, i) => `${i + 1}. שאלה ${r.question} תשובה ${String(r.answer || "").slice(0, 80)}`).join(". ");
  }

  if (has("שגיאות אחרונות", "שגיאות")) {
    const last = recentErrors.slice(-3).reverse();
    return last.length ? last.map((e) => e.msg.slice(0, 100)).join(". ") : "לא נרשמו שגיאות מאז ההפעלה האחרונה";
  }

  if (has("סטטוס")) return checkServices(keys);

  // שחרור וחסימה: אם המספר נאמר באותה בקשה מבצעים מיד, אחרת מבקשים אותו בשלב הבא
  if (has("בטל חסימה", "שחרר מספר", "שחרר", "הסר חסימה")) {
    if (digitsInUtterance.length >= 9) {
      await supabase.unbanUser(digitsInUtterance);
      return `החסימה של ${digitsInUtterance} בוטלה`;
    }
    session.adminPending = { action: "unban", expires: Date.now() + 60000 };
    return "אמור את מספר הטלפון המלא בספרות";
  }
  if (has("חסום מספר", "חסום", "הוסף לחסימה")) {
    if (digitsInUtterance.length >= 9) {
      await supabase.banUser(digitsInUtterance, "נחסם על ידי המנהל");
      return `המספר ${digitsInUtterance} נחסם`;
    }
    session.adminPending = { action: "ban", expires: Date.now() + 60000 };
    return "אמור את מספר הטלפון המלא בספרות";
  }

  if (has("מחק זיכרון", "מחק את הזיכרון", "מחק היסטוריה")) {
    if (digitsInUtterance.length < 9) {
      session.adminPending = { action: "delete_number", expires: Date.now() + 60000 };
      return "אמור את מספר הטלפון המלא בספרות";
    }
    session.adminPending = { action: "delete", phone: digitsInUtterance, expires: Date.now() + 60000 };
    return `אמור אשר כדי למחוק את כל הזיכרון של ${digitsInUtterance}, או אמור בטל`;
  }

  if (has("בטל מצב תחזוקה")) {
    await supabase.setSetting("maintenance", false);
    return "מצב תחזוקה בוטל";
  }
  if (has("מצב תחזוקה")) {
    await supabase.setSetting("maintenance", true);
    return "מצב תחזוקה הופעל. המתקשרים יקבלו הודעה שהשירות בתחזוקה";
  }

  if (has("כבה שירים")) { await supabase.setSetting("songs_enabled", false); return "השירים כובו"; }
  if (has("הפעל שירים")) { await supabase.setSetting("songs_enabled", true); return "השירים הופעלו"; }
  if (has("כבה חיפוש")) { await supabase.setSetting("search_enabled", false); return "החיפוש כובה"; }
  if (has("הפעל חיפוש")) { await supabase.setSetting("search_enabled", true); return "החיפוש הופעל"; }

  if (has("בטל הודעה")) { await supabase.setSetting("announcement", null); return "ההודעה לכולם בוטלה"; }
  if (has("הודעה לכולם")) {
    const text = norm.slice(norm.indexOf("הודעה לכולם") + "הודעה לכולם".length).trim();
    if (text.length < 3) return "אמור את תוכן ההודעה אחרי הפקודה";
    await supabase.setSetting("announcement", { id: Date.now(), text });
    return "ההודעה נשמרה ותושמע למתקשרים הבאים";
  }

  if (has("החלף למודל מהיר")) { await supabase.setSetting("primary_model", "gemini-3.5-flash-lite"); return "המודל הראשי הוא המהיר"; }
  if (has("החלף למודל חכם")) { await supabase.setSetting("primary_model", "gemini-3.5-flash-lite"); return "המודל הראשי הוא החכם"; }
  if (has("החלף למודל אוטומטי")) { await supabase.setSetting("primary_model", null); return "המודל הראשי חזר לברירת המחדל"; }

  return "לא הבנתי את הפקודה, אמור עזרה לרשימת הפקודות";
}

// מוריד את כל הנתיבים במקביל, ומחזיר את ההקלטה הראשונה לפי סדר העדיפות של הרשימה
async function downloadFirstRecording(token, rawPaths) {
  const cleanPaths = rawPaths.map((rawPath) =>
    rawPath.startsWith("ivr2:") ? rawPath : rawPath.startsWith("/") ? `ivr2:${rawPath}` : `ivr2:/${rawPath}`
  );

  const results = await Promise.allSettled(
    cleanPaths.map(async (cleanPath) => {
      const downloadUrl = `https://www.call2all.co.il/ym/api/DownloadFile?token=${token}&path=${encodeURIComponent(cleanPath)}`;
      const audioResponse = await axios.get(downloadUrl, { responseType: "arraybuffer", timeout: 8000 });
      if (!audioResponse.data || audioResponse.data.length === 0) throw new Error("empty file");
      return { cleanPath, buffer: Buffer.from(audioResponse.data) };
    })
  );

  for (let i = 0; i < results.length; i++) {
    const result = results[i];
    if (result.status === "fulfilled") {
      console.log(`📁 [DownloadFile] הצלחה מנתיב: ${result.value.cleanPath} (${result.value.buffer.byteLength} bytes)`);
      return result.value.buffer;
    }
    console.log(`▫️ [DownloadFile] ניסיון נכשל בנתיב ${cleanPaths[i]}: ${result.reason?.response?.status || result.reason?.message}`);
  }
  return null;
}

const handleAudioRequestCore = async (req, res) => {
  const reqStart = Date.now();
  try {
    const params = { ...req.query, ...req.body };
    const token = params.token || params.TOKEN || params.ApiToken || params.SessionToken || process.env.YM_API_TOKEN;
    const userPhone = params.ApiPhone || params.phone || "default_user";
    const isAdminUser = userPhone === ADMIN_PHONE;
    const targetReturnFolder = "1";
    const audioTargetFolder = process.env.TARGET_AUDIO_FOLDER || "1";
    const callId = params.ApiCallId || params.ApiYFCallId;
    const callerAudioId = buildCallerAudioId(userPhone, callId);

    console.log(`📞 [Incoming] שיחה מ-${userPhone} | callId=${callId || "none"} | audioId=${callerAudioId} | keys=${Object.keys(params).join(",")}`);

    if (!token) {
      console.warn("⚠️ [Auth] חסר טוקן ימות המשיח");
      return sendYemotTtsResponse(res, "שגיאת אימות טוקן חסר", targetReturnFolder);
    }
    if (!checkRateLimit(userPhone)) {
      console.warn(`⚠️ [RateLimit] חריגת קצב עבור ${userPhone}`);
      return sendYemotTtsResponse(res, "חרגת ממספר הפניות המותר", targetReturnFolder);
    }

    const secondaryFolder = params.SHL || "1";
    const primaryFolder = params.SHM || "2";
    const requestedModel = params.MODEL || params.model;

    if (callId && processedCalls.has(callId)) {
      console.log(`🔁 [Duplicate CallId] מדלג על קריאה כפולה עבור callId=${callId}`);
      res.set("Content-Type", "text/plain; charset=utf-8");
      return res.send(`go_to_folder=/${targetReturnFolder}`);
    }
    if (callId) {
      processedCalls.set(callId, Date.now());
      setTimeout(() => processedCalls.delete(callId), 10000);
    }

    // ההקלטה נשלפת רק מהנתיב שימות המשיח שלחה בבקשה, בלי ניסיונות בתיקיות אחרות
    const sentRecordingPath = [params.path, params.Path, params.ApiPath]
      .map((v) => String(v || ""))
      .find((v) => /^ivr2:\/[^\/\s][^\/]*\/[^\/]+$/.test(v) && !v.includes(".."));
    const possiblePaths = sentRecordingPath ? [sentRecordingPath] : [];

    // בדיקת חסימה, טעינת סשן שמור והורדת ההקלטה אינם תלויים זה בזה, ולכן רצים במקביל
    const cachedSession = conversationHistory.get(userPhone);
    const [isBanned, savedSession, downloadedAudio, settings] = await Promise.all([
      isAdminUser ? Promise.resolve(false) : supabase.isUserBanned(userPhone),
      cachedSession ? Promise.resolve(null) : supabase.loadSession(userPhone),
      downloadFirstRecording(token, possiblePaths),
      supabase.getSettings()
    ]);

    if (isBanned) {
      console.warn(`🚫 [Banned] משתמש חסום: ${userPhone}`);
      return sendYemotTtsResponse(res, config.bannedUserResponse, targetReturnFolder);
    }

    if (settings.maintenance && !isAdminUser) {
      return sendYemotTtsResponse(res, "השירות בתחזוקה כרגע, נסה שוב מאוחר יותר", targetReturnFolder);
    }

    let userSession = cachedSession || (savedSession
      ? {
          history: savedSession.history,
          timer: null,
          lastActive: Date.now(),
          blockedAttempts: savedSession.blockedAttempts,
          language: savedSession.language,
          persona: savedSession.persona,
          checkedSupabaseToday: true,
          userName: savedSession.userName,
          userCity: savedSession.userCity,
          isAdminAuthenticated: false,
          awaitingAdminPassword: false
        }
      : {
          history: [],
          timer: null,
          lastActive: Date.now(),
          blockedAttempts: 0,
          language: "he",
          persona: "רוני",
          checkedSupabaseToday: false,
          userName: null,
          userCity: null,
          isAdminAuthenticated: false,
          awaitingAdminPassword: false
        });
    conversationHistory.set(userPhone, userSession);

    // מפתחות מהסביבה: שם רשימה מופרדת בפסיקים (כמו ב-render.yaml), או שם יחיד
    const envKeys = (...names) => names.flatMap((n) => String(process.env[n] || "").split(",")).map((k) => k.trim()).filter(Boolean);
    const parsedGeminiKeys = new Set(envKeys("GEMINI_API_KEYS", "GEMINI_API_KEY", "GEMINI_API_KEY_1"));
    const parsedOpenAIKeys = new Set(envKeys("OPENAI_API_KEYS", "OPENAI_API_KEY", "OPENAI_API_KEY_1"));
    const parsedOpenRouterKeys = new Set(envKeys("OPENROUTER_API_KEYS", "OPENROUTER_API_KEY", "OPENROUTER_API_KEY_1"));
    let parsedDeepgram = process.env.DEEPGRAM_API_KEY || "";

    const directGemini = params.GEMINI_API_KEY || params.gemini_key || params.GeminiKey || params.AI_KEY || params.API || params.Api || params.api || params.KEY || params.Key || params.key || params.GEMINI;
    if (directGemini) parsedGeminiKeys.add(String(directGemini).trim());

    const directOpenAI = params.OPENAI || params.openai || params.OPENAI_API_KEY || params.openai_key || params.OpenAIKey;
    if (directOpenAI) parsedOpenAIKeys.add(String(directOpenAI).trim());

    const directOpenRouter = params.OPENROUTER || params.openrouter || params.OPENROUTER_API_KEY || params.openrouter_key || params.OpenRouterKey;
    if (directOpenRouter) parsedOpenRouterKeys.add(String(directOpenRouter).trim());

    const directDeepgram = params.DEEPGRAM || params.deepgram || params.DEEPGRAM_API_KEY || params.deepgram_key || params.DeepgramKey;
    if (directDeepgram) parsedDeepgram = String(directDeepgram).trim();

    const extractKeysDeeply = (obj, depth = 0) => {
      if (depth > 5 || !obj) return;
      for (const value of Object.values(obj)) {
        const items = Array.isArray(value) ? value : [value];
        for (const item of items) {
          if (typeof item === "string") {
            const parts = item.split(/[\s,;|]+/).map((p) => p.trim()).filter(Boolean);
            for (const part of parts) {
              if (part.startsWith("AIza") || part.startsWith("AQ.")) parsedGeminiKeys.add(part);
              else if (part.startsWith("sk-proj-") || (part.startsWith("sk-") && !part.startsWith("sk-or-"))) parsedOpenAIKeys.add(part);
              else if (part.startsWith("sk-or-")) parsedOpenRouterKeys.add(part);
              else if (part.length === 40 && /^[a-f0-9]{40}$/i.test(part)) parsedDeepgram = part;
            }
          } else if (typeof item === "object" && item !== null) extractKeysDeeply(item, depth + 1);
        }
      }
    };
    extractKeysDeeply(params);

    const geminiKeys = Array.from(parsedGeminiKeys);
    const openAIKeys = Array.from(parsedOpenAIKeys);
    const openRouterKeys = Array.from(parsedOpenRouterKeys);
    const deepgramApiKey = parsedDeepgram.trim();

    console.log(`🔑 [Keys] Gemini=${geminiKeys.length} | OpenAI=${openAIKeys.length} | OpenRouter=${openRouterKeys.length} | Deepgram=${deepgramApiKey ? "OK" : "MISSING"}`);

    const audioBuffer = downloadedAudio;

    if (!audioBuffer) {
      console.warn("⚠️ [DownloadFile] לא נמצא קובץ הקלטה תקין באף נתיב");
      return sendYemotTtsResponse(res, "לא נמצאה הקלטה תקינה אנא הקלט שוב", targetReturnFolder);
    }

    let transcribedText = "";
    if (deepgramApiKey) {
      const sttStart = Date.now();
      try {
        console.log(`🎧 [Deepgram] שולח אודיו (${audioBuffer.byteLength} bytes) לתמלול...`);
        const dgResponse = await axios.post(
          `https://api.deepgram.com/v1/listen?language=${userSession.language}&model=nova-3&smart_format=true${userSession.isAdminAuthenticated ? ADMIN_KEYTERMS.map((k) => `&keyterm=${encodeURIComponent(k)}`).join("") : ""}${consentPending.has(userPhone) ? ["כן", "לא", "מאשר"].map((k) => `&keyterm=${encodeURIComponent(k)}`).join("") : ""}`,
          audioBuffer,
          {
            headers: { Authorization: `Token ${deepgramApiKey}`, "Content-Type": "audio/wav" },
            timeout: 10000
          }
        );
        transcribedText = (dgResponse.data?.results?.channels?.[0]?.alternatives?.[0]?.transcript || "").trim();
        console.log(`✅ [Deepgram] תמלול הושלם תוך ${Date.now() - sttStart}ms: "${transcribedText}"`);
      } catch (err) {
        console.error(`❌ [Deepgram Error] כשל בתמלול (${Date.now() - sttStart}ms):`, err.response?.data || err.message || err);
      }
    } else {
      console.warn("⚠️ [Deepgram] חסר DEEPGRAM_API_KEY");
    }

    if (!transcribedText || transcribedText.length < 1) {
      console.warn("⚠️ [STT Empty] תמלול ריק — מחזיר בקשה לדבר ברור יותר");
      if (consentPending.has(userPhone)) {
        return sendYemotTtsResponse(res, "לא שמעתי. אמור כן כדי לאשר שמירת נתונים, או לא", targetReturnFolder);
      }
      return sendYemotTtsResponse(
        res,
        userSession.language === "en" ? "Please speak clearly" : "אנא דבר יותר לאט וברור",
        targetReturnFolder
      );
    }

    const normalizedTranscription = normalizeText(transcribedText);

    // שער הסכמה: בלי אישור שמירת נתונים לא מעבדים כלום ולא שומרים כלום
    // חירום קודם לכל: בלי שמירה, בלי AI, ובלי שער הסכמה
    const emergency = emergencyReply(normalizedTranscription);
    if (emergency) {
      console.warn(`🚨 [Emergency] זוהה מצב חירום עבור ${userPhone}`);
      return sendYemotTtsResponse(res, emergency, targetReturnFolder);
    }

    const consentStatus = await supabase.getConsent(userPhone);
    if (consentStatus !== "accepted") {
      if (!consentPending.has(userPhone)) {
        consentPending.set(userPhone, Date.now());
        return sendYemotTtsResponse(res, CONSENT_QUESTION, targetReturnFolder);
      }
      consentPending.delete(userPhone);
      const decision = parseConsentAnswer(normalizedTranscription);
      if (decision === "yes") {
        await supabase.setConsent(userPhone, "accepted");
        userSession.consented = true;
        conversationHistory.set(userPhone, userSession);
        return sendYemotTtsResponse(res, "תודה, מעכשיו אפשר לשוחח איתי. במה אוכל לעזור", targetReturnFolder);
      }
      if (decision === "no") {
        await supabase.setConsent(userPhone, "declined");
        return sendYemotTtsResponse(res, "לא נוכל להמשיך בלי אישור שמירת נתונים. אם תשנה את דעתך התקשר שוב ואמור כן", targetReturnFolder);
      }
      consentPending.set(userPhone, Date.now());
      return sendYemotTtsResponse(res, "לא הבנתי. אמור כן כדי לאשר שמירת נתונים, או לא", targetReturnFolder);
    }
    userSession.consented = true;

    const newName = extractAfterTrigger(normalizedTranscription, config.nameTriggers.map(normalizeText), 1);
    if (newName) userSession.userName = newName;
    const newCity = extractAfterTrigger(normalizedTranscription, config.cityTriggers.map(normalizeText), 2);
    if (newCity) userSession.userCity = newCity;

    if (!userSession.isAdminAuthenticated && !userSession.awaitingAdminPassword && isAdminUser && config.adminLoginTriggers.some((t) => normalizedTranscription.includes(t))) {
      if (!ADMIN_PASSWORD) {
        return sendYemotTtsResponse(res, "מצב מנהל לא מוגדר במערכת", targetReturnFolder);
      }
      if (isAdminLocked(userPhone)) {
        return sendYemotTtsResponse(res, "מצב המנהל נעול זמנית, נסה מאוחר יותר", targetReturnFolder);
      }
      userSession.awaitingAdminPassword = true;
      conversationHistory.set(userPhone, userSession);
      return sendYemotTtsResponse(res, "נא הקלד את סיסמת הניהול", targetReturnFolder);
    }

    if (userSession.awaitingAdminPassword) {
      userSession.awaitingAdminPassword = false;
      const entered = spokenToDigits(transcribedText);
      conversationHistory.set(userPhone, userSession);

      if (isAdminUser && ADMIN_PASSWORD && entered === ADMIN_PASSWORD) {
        adminFails.delete(userPhone);
        userSession.isAdminAuthenticated = true;
        conversationHistory.set(userPhone, userSession);
        return sendYemotTtsResponse(res, "סיסמה נכונה ברוך הבא למצב מנהל. אמור עזרה לרשימת הפקודות", targetReturnFolder);
      }
      registerAdminFail(userPhone);
      return sendYemotTtsResponse(res, "סיסמה שגויה חזרת למצב רגיל", targetReturnFolder);
    }

    if (userSession.isAdminAuthenticated) {
      const adminReply = await handleAdminCommand({
        norm: normalizedTranscription,
        session: userSession,
        keys: { gemini: geminiKeys[0], deepgram: deepgramApiKey }
      });
      conversationHistory.set(userPhone, userSession);
      return sendYemotTtsResponse(res, adminReply, targetReturnFolder);
    }

    if (userSession.selfDeletePending && Date.now() < userSession.selfDeletePending) {
      userSession.selfDeletePending = 0;
      if (parseConsentAnswer(normalizedTranscription) === "yes" || normalizedTranscription.split(" ").includes("אשר")) {
        await supabase.deleteUserData(userPhone);
        await supabase.setConsent(userPhone, "withdrawn");
        conversationHistory.delete(userPhone);
        return sendYemotTtsResponse(res, "כל השיחות והנתונים שלך נמחקו. אם תרצה להמשיך, תצטרך לאשר שוב שמירת נתונים", targetReturnFolder);
      }
      return sendYemotTtsResponse(res, "המחיקה בוטלה", targetReturnFolder);
    }
    if (config.selfDeleteTriggers.some((t) => normalizedTranscription.includes(t))) {
      userSession.selfDeletePending = Date.now() + 60000;
      return sendYemotTtsResponse(res, "אמור אשר כדי למחוק את כל השיחות והנתונים שלך, או אמור בטל", targetReturnFolder);
    }

    // ---- תרגול אנגלית: המורה מנהל את השיעור. התלמיד רק עונה ----
    if (userSession.practice) {
      if (config.practiceStopTriggers.some((t) => normalizedTranscription.includes(t))) {
        const p = userSession.practice;
        userSession.practice = null;
        await supabase.saveProgress(userPhone, "en", { level: p.level, mistakes: p.mistakeCounts, sessions: p.sessions, lessonIndex: p.lessonIndex });
        conversationHistory.set(userPhone, userSession);
        return sendYemotTtsResponse(res, `התרגול הסתיים. ${summarizeProgress(p.level, p.mistakeCounts)}`, targetReturnFolder);
      }
      try {
        const p = userSession.practice;
        const result = await callPracticeTutor({
          key: geminiKeys[0],
          systemInstruction: buildPracticeInstruction(p),
          history: p.history,
          userText: transcribedText
        });
        if (/^(A1|A2|B1|B2|C1)$/.test(result.level || "")) p.level = result.level;
        for (const m of result.mistakes || []) {
          const type = PRACTICE_WEAKNESS_ADVICE[m.type] ? m.type : "other";
          p.mistakeCounts[type] = (p.mistakeCounts[type] || 0) + 1;
        }
        p.exercises += 1;
        // המורה מחליט מתי לעבור שיעור, ואם הוא לא עושה זאת אחרי מספר תרגילים, המערכת דוחפת קדימה
        if (result.advance === true || p.exercises >= 4) {
          if (p.lessonIndex < ENGLISH_LESSONS.length - 1) p.lessonIndex += 1;
          p.exercises = 0;
        }
        const reply = String(result.reply || "Let us continue. Repeat after me. Hello my name is").trim();
        p.history.push({ role: "user", content: transcribedText }, { role: "assistant", content: reply });
        p.history = p.history.slice(-8);
        await supabase.saveProgress(userPhone, "en", { level: p.level, mistakes: p.mistakeCounts, sessions: p.sessions, lessonIndex: p.lessonIndex });
        conversationHistory.set(userPhone, userSession);
        return respondWithSpeech(res, reply, "en", token, callerAudioId, audioTargetFolder, targetReturnFolder);
      } catch (err) {
        console.error("❌ [Practice]", err.response?.data?.error?.message || err.message);
        return sendYemotTtsResponse(res, "לא הצלחתי לעבד את התשובה, נסה שוב", targetReturnFolder);
      }
    }

    if (config.practiceStartTriggers.some((t) => normalizedTranscription.includes(t))) {
      const saved = await supabase.loadProgress(userPhone, "en");
      const lessonIndex = Math.min(saved?.lesson_index || 0, ENGLISH_LESSONS.length - 1);
      userSession.practice = {
        level: saved?.level || null,
        mistakeCounts: { ...(saved?.mistakes || {}) },
        sessions: (saved?.sessions || 0) + 1,
        lessonIndex,
        exercises: 0,
        history: []
      };
      conversationHistory.set(userPhone, userSession);
      const opening = saved
        ? `Welcome back. We continue with lesson ${lessonIndex + 1}. Let us start. Repeat after me. Hello my name is`
        : "Welcome. Lesson one. Introduce yourself. Repeat after me. Hello my name is";
      await supabase.saveProgress(userPhone, "en", { level: userSession.practice.level, mistakes: userSession.practice.mistakeCounts, sessions: userSession.practice.sessions, lessonIndex });
      return respondWithSpeech(res, opening, "en", token, callerAudioId, audioTargetFolder, targetReturnFolder);
    }

    if (config.progressTriggers.some((t) => normalizedTranscription.includes(t))) {
      const saved = await supabase.loadProgress(userPhone, "en");
      if (!saved) return sendYemotTtsResponse(res, "עוד לא התחלנו תרגול אנגלית. אמור תתרגל איתי אנגלית", targetReturnFolder);
      const lessonName = ENGLISH_LESSONS[saved.lesson_index || 0] || "";
      return sendYemotTtsResponse(res, `אתה בשיעור ${(saved.lesson_index || 0) + 1}, ${lessonName}. ${summarizeProgress(saved.level, saved.mistakes || {})}`, targetReturnFolder);
    }

    // ---- שעה, תאריך ויום: מחושבים בשרת לפי שעון ישראל, בלי לקרוא למודל ----
    const shortQuestion = normalizedTranscription.split(" ").filter(Boolean).length <= 5;
    if (shortQuestion && containsAnyPhrase(normalizedTranscription, ["מה השעה", "כמה השעה", "מה הזמן", "מה השעה עכשיו", "כמה השעה עכשיו"])) {
      return sendYemotTtsResponse(res, spokenTimeNow(), targetReturnFolder);
    }
    if (shortQuestion && containsAnyPhrase(normalizedTranscription, ["מה התאריך", "איזה תאריך", "מה התאריך היום", "מה היום בתאריך"])) {
      return sendYemotTtsResponse(res, spokenDateNow(), targetReturnFolder);
    }
    if (shortQuestion && containsAnyPhrase(normalizedTranscription, ["איזה יום היום", "איזה יום זה", "מה היום", "מה יום היום"])) {
      return sendYemotTtsResponse(res, spokenWeekdayNow(), targetReturnFolder);
    }

    // ---- מזג אוויר לפי העיר השמורה, או עיר שנאמרה באותה בקשה ----
    if (config.weatherTriggers.some((t) => normalizedTranscription.includes(t))) {
      const cityMatch = normalizedTranscription.match(/(?:מזג (?:ה)?אוויר|מזג אויר) ב(.+)$/);
      const city = (cityMatch && cityMatch[1].replace(/ (היום|עכשיו|עכשו|כרגע)$/, "").trim()) || userSession.userCity;
      if (!city) {
        return sendYemotTtsResponse(res, "לא יודע באיזו עיר אתה נמצא. אמור אני גר ב ושם העיר, ואז אענה על מזג האוויר", targetReturnFolder);
      }
      try {
        return sendYemotTtsResponse(res, await getWeatherText(city), targetReturnFolder);
      } catch (err) {
        console.error("❌ [Weather]", err.message);
        return sendYemotTtsResponse(res, "לא הצלחתי לקבל את מזג האוויר כרגע", targetReturnFolder);
      }
    }

    if (config.trafficTriggers.some((t) => normalizedTranscription.includes(t))) {
      return sendYemotTtsResponse(res, "אין לי כרגע מידע על פקקים בזמן אמת", targetReturnFolder);
    }

    if (config.switchToEnglishTriggers.some((t) => normalizedTranscription.includes(t))) {
      userSession.language = "en";
      conversationHistory.set(userPhone, userSession);
      return sendYemotTtsResponse(res, "Switched to English. How can I help you?", targetReturnFolder);
    }

    if (config.switchToHebrewTriggers.some((t) => normalizedTranscription.includes(t))) {
      userSession.language = "he";
      conversationHistory.set(userPhone, userSession);
      return sendYemotTtsResponse(res, "עברנו חזרה לעברית במה אוכל לעזור", targetReturnFolder);
    }

    // בקשת שיר מזוהה ישירות מהתמלול: מורידים ומשמיעים, בלי לשאול את המודל
    const songIntent = detectSongIntent(normalizedTranscription);
    if (songIntent) {
      if (settings.songs_enabled === false) {
        return sendYemotTtsResponse(res, "שירים כבויים כרגע, אפשר לבקש משהו אחר", targetReturnFolder);
      }
      if (!songIntent.name) {
        return sendYemotTtsResponse(res, "איזה שיר תרצה לשמוע? אמור את שם השיר והאמן", targetReturnFolder);
      }
      console.log(`🎵 [SongIntent] שם השיר: "${songIntent.name}"`);
      const played = await downloadAndUploadToYemot(songIntent.name, token, callerAudioId, audioTargetFolder);
      if (played) {
        console.log(`🏁 [Request Complete] שיר הושמע עבור ${userPhone} תוך ${Date.now() - reqStart}ms`);
        return sendYemotFileResponse(res, audioTargetFolder, callerAudioId, targetReturnFolder);
      }
      return sendYemotTtsResponse(res, "לא הצלחתי להוריד את השיר מצטער, נסה שוב או אמור שם אחר", targetReturnFolder);
    }

    if (!userSession.checkedSupabaseToday) {
      userSession.checkedSupabaseToday = true;
      try {
        const [savedName, savedCity] = await Promise.all([
          supabase.getLatestUserNameForToday(userPhone),
          supabase.getLatestUserCityForToday(userPhone)
        ]);
        if (savedName) userSession.userName = savedName;
        if (savedCity) userSession.userCity = savedCity;
      } catch (err) {
        console.warn("⚠️ [Supabase Profile] כשל בשליפת שם/עיר:", err.message || err);
      }
    }

    if (config.resetTriggers.some((t) => normalizedTranscription.includes(t))) {
      conversationHistory.set(userPhone, {
        history: [],
        timer: null,
        lastActive: Date.now(),
        blockedAttempts: userSession.blockedAttempts,
        language: "he",
        persona: "רוני",
        checkedSupabaseToday: true,
        userName: userSession.userName,
        userCity: userSession.userCity,
        isAdminAuthenticated: false,
        awaitingAdminPassword: false
      });
      return sendYemotTtsResponse(res, "השיחה אופסה בהצלחה שמי רוני במה אוכל לעזור", targetReturnFolder);
    }

    const isSummaryRequested = config.summaryTriggers.some((t) => normalizedTranscription.includes(t));
    const isRecallRequested = isTopicRecallQuestion(transcribedText);
    const isProfileRequested = config.profileTriggers.some((t) => normalizedTranscription.includes(t));
    let previousContext = null;

    if (isRecallRequested) {
      const keywords = extractTopicKeywords(transcribedText);
      console.log(`🔎 [Topic Recall] זוהתה שאלת היזכרות | מילות נושא: [${keywords.join(", ")}]`);
      const matchedRows = await supabase.searchAllConversations(userPhone, keywords, 8);
      console.log(`📚 [Topic Recall] נמצאו ${matchedRows.length} שיחות תואמות`);
      previousContext = { isTopicRecall: true, matchedRows };
    } else if (isProfileRequested) {
      const rows = await supabase.getAllUserConversations(userPhone);
      console.log(`🧾 [Profile] נשלפו ${rows.length} שיחות לניתוח מלא`);
      previousContext = { isFullProfile: true, rows };
    } else if (isSummaryRequested) {
      try {
        const recentLogs = typeof supabase.getRecentConversations === "function"
          ? await supabase.getRecentConversations(userPhone, 7, 25)
          : await supabase.getAllConversationsForToday(userPhone);
        console.log(`🗂️ [Summary] נשלפו ${recentLogs?.length || 0} רשומות לסיכום`);
        if (recentLogs && recentLogs.length > 0) {
          const formattedHistory = recentLogs.map((l) => `שאלה: "${l.question}" | תשובה: "${l.answer}"`).join("\n");
          previousContext = { isFullSummary: true, summaryText: formattedHistory };
        }
      } catch (err) {
        console.warn("⚠️ [Summary] כשל בשליפת היסטוריה:", err.message || err);
      }
    } else {
      const relatedKeywords = extractTopicKeywords(transcribedText);
      const relatedRows = relatedKeywords.length
        ? await supabase.searchAllConversations(userPhone, relatedKeywords, 4)
        : [];

      if (relatedRows.length) {
        console.log(`🧠 [Memory] נמצאו ${relatedRows.length} שיחות קודמות רלוונטיות`);
        previousContext = { isRelatedMemory: true, rows: relatedRows };
      } else {
        try {
          const lastConv = await supabase.getLatestConversationForToday(userPhone);
          if (lastConv) previousContext = lastConv;
        } catch (err) {}
      }
    }

    const isDeepRequested = isProfileRequested || config.deepDetailsTriggers.some((t) => normalizedTranscription.includes(t));
    const aiBudget = isProfileRequested ? 45000 : AI_BUDGET_MS;

    if (userSession.timer) clearTimeout(userSession.timer);
    userSession.lastActive = Date.now();
    userSession.timer = setTimeout(() => conversationHistory.delete(userPhone), 10 * 60 * 1000);

    let finalAnswerText = "";
    let usedModelName = "unknown";
    const systemInstruction = prompts.getSystemInstruction(
      userSession.language,
      userSession.persona,
      isDeepRequested,
      previousContext,
      userSession.userName,
      userSession.userCity,
      userSession.history.length
    );
    const needsSearch = settings.search_enabled !== false && config.searchKeywords.some((word) => ` ${normalizedTranscription} `.includes(` ${normalizeText(word)} `));

    if (geminiKeys.length > 0) {
      const GEMINI_ALLOWED_MODELS = [GEMINI_DEFAULT_MODEL];
      const effectiveModel = GEMINI_ALLOWED_MODELS.includes(settings.primary_model) ? settings.primary_model : GEMINI_DEFAULT_MODEL;
      const geminiModels = [effectiveModel];
      const geminiContents = [
        { role: "user", parts: [{ text: systemInstruction }] },
        { role: "model", parts: [{ text: "Understood." }] }
      ];
      userSession.history.forEach((m) => geminiContents.push({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.content }] }));
      geminiContents.push({ role: "user", parts: [{ text: transcribedText }] });

      const payload = { contents: geminiContents };
      if (needsSearch) payload.tools = [{ googleSearch: {} }];

      for (let k = 0; k < geminiKeys.length; k++) {
        if (finalAnswerText) break;
        for (const model of geminiModels) {
          if (Date.now() - reqStart > aiBudget) break;
          const mStart = Date.now();
          try {
            console.log(`🤖 [Gemini] מנסה ${model} (מפתח #${k + 1})...`);
            const response = await callGeminiSimple(model, payload, geminiKeys[k], isProfileRequested ? 30000 : 12000);
            const geminiParts = response?.data?.candidates?.[0]?.content?.parts || [];
            const geminiText = geminiParts.map((p) => p.text || "").join("").trim();
            if (geminiText) {
              finalAnswerText = geminiText;
              usedModelName = `gemini (${model})`;
              console.log(`✅ [Gemini] הצליח עם ${model} תוך ${Date.now() - mStart}ms`);
              break;
            }
          } catch (err) {
            console.warn(`⚠️ [Gemini] נכשל ${model} (מפתח #${k + 1}, ${Date.now() - mStart}ms):`, err.response?.data?.error?.message || err.message);
          }
        }
      }
    }

    if (!finalAnswerText && openAIKeys.length > 0) {
      for (const oaKey of (process.env.OPENAI_ENABLED === "true" ? openAIKeys : [])) {
        if (finalAnswerText || Date.now() - reqStart > aiBudget) break;
        const oaStart = Date.now();
        try {
          console.log("🤖 [OpenAI] מנסה gpt-4o-mini...");
          const oaResponse = await axios.post(
            "https://api.openai.com/v1/chat/completions",
            {
              model: "gpt-4o-mini",
              messages: [{ role: "system", content: systemInstruction }, ...userSession.history, { role: "user", content: transcribedText }]
            },
            { headers: { Authorization: `Bearer ${oaKey}`, "Content-Type": "application/json" }, timeout: 12000 }
          );
          if (oaResponse?.data?.choices?.[0]?.message?.content) {
            finalAnswerText = oaResponse.data.choices[0].message.content;
            usedModelName = "openai (gpt-4o-mini)";
            console.log(`✅ [OpenAI] הצליח תוך ${Date.now() - oaStart}ms`);
            break;
          }
        } catch (e) {
          console.warn(`⚠️ [OpenAI] נכשל (${Date.now() - oaStart}ms):`, e.response?.data?.error?.message || e.message);
        }
      }
    }

    if (!finalAnswerText && openRouterKeys.length > 0) {
      for (const orKey of openRouterKeys) {
        if (finalAnswerText || Date.now() - reqStart > aiBudget) break;
        const orStart = Date.now();
        try {
          console.log("🤖 [OpenRouter] מנסה openrouter/auto...");
          const orResponse = await axios.post(
            "https://openrouter.ai/api/v1/chat/completions",
            {
              model: "openrouter/auto",
              messages: [{ role: "system", content: systemInstruction }, ...userSession.history, { role: "user", content: transcribedText }]
            },
            { headers: { Authorization: `Bearer ${orKey}`, "Content-Type": "application/json" }, timeout: 12000 }
          );
          if (orResponse?.data?.choices?.[0]?.message?.content) {
            finalAnswerText = orResponse.data.choices[0].message.content;
            usedModelName = "openrouter (auto-free)";
            console.log(`✅ [OpenRouter] הצליח תוך ${Date.now() - orStart}ms`);
            break;
          }
        } catch (e) {
          console.error(`❌ [OpenRouter] נכשל (${Date.now() - orStart}ms):`, e.response?.data || e.message);
        }
      }
    }

    if (!finalAnswerText) {
      console.error("❌ [AI All Failed] כל מנועי ה-AI נכשלו");
      finalAnswerText = "אני לא יכול לענות כרגע יש תקלה זמנית אנא נסה שוב מאוחר יותר";
    }

    console.log(`💬 [Answer Ready] מודל: ${usedModelName} | אורך: ${finalAnswerText.length} תווים | זמן ביניים: ${Date.now() - reqStart}ms`);

    supabase.logConversation(userPhone, transcribedText, finalAnswerText, usedModelName, userSession.userName, userSession.userCity).catch(() => {});

    // המודל לא תמיד כותב את הסימון בדיוק (למשל PLAY_SONG בלי נקודתיים). מזהים גמישות, ומנקים את הסימון מהדיבור
    const songRequest = parseSongRequest(finalAnswerText);
    if (songRequest !== null) {
      if (settings.songs_enabled === false) {
        finalAnswerText = "שירים כבויים כרגע, אפשר לבקש משהו אחר";
      } else if (!songRequest) {
        finalAnswerText = "איזה שיר תרצה לשמוע? אמור את שם השיר והאמן";
      }
    }
    finalAnswerText = finalAnswerText.replace(/PLAY_SONG\S*/gi, "").trim() || finalAnswerText;

    if (!userSession.greeted) {
      userSession.greeted = true;
      try {
        const greeting = await buildGreeting(userPhone, userSession);
        if (greeting) finalAnswerText = `${greeting} ${finalAnswerText}`;
      } catch (err) {
        console.warn("⚠️ [Greeting]", err.message);
      }
    }

    if (settings.announcement && settings.announcement.text && userSession.seenAnnouncement !== settings.announcement.id) {
      userSession.seenAnnouncement = settings.announcement.id;
      finalAnswerText = `${settings.announcement.text}. ${finalAnswerText}`;
    }

    if (songRequest && settings.songs_enabled !== false) {
      const success = await downloadAndUploadToYemot(songRequest, token, callerAudioId, audioTargetFolder);
      if (success) {
        console.log(`🏁 [Request Complete] שיר הושמע עבור ${userPhone} תוך ${Date.now() - reqStart}ms`);
        return sendYemotFileResponse(res, audioTargetFolder, callerAudioId, targetReturnFolder);
      }
      return sendYemotTtsResponse(res, "אני לא הצלחתי להוריד את השיר מצטער", targetReturnFolder);
    }

    userSession.history.push({ role: "user", content: transcribedText });
    userSession.history.push({ role: "assistant", content: finalAnswerText });
    if (userSession.history.length > 6) userSession.history = userSession.history.slice(-6);
    conversationHistory.set(userPhone, userSession);

    const ttsSuccess = await generateAndUploadGoogleTts(finalAnswerText, token, callerAudioId, audioTargetFolder, userSession.language === "en" ? "en" : "he");
    if (ttsSuccess) {
      console.log(`🏁 [Request Complete] קובץ TTS מוכן עבור ${userPhone} תוך ${Date.now() - reqStart}ms`);
      return sendYemotFileResponse(res, audioTargetFolder, callerAudioId, targetReturnFolder);
    }

    console.warn(`⚠️ [TTS Fallback] נופל להקראת טקסט רגילה עבור ${userPhone}`);
    return sendYemotTtsResponse(res, finalAnswerText, targetReturnFolder);
  } catch (error) {
    console.error(`❌ [Server Fatal Error] (${Date.now() - reqStart}ms):`, error);
    return sendYemotTtsResponse(res, "אני מתנצל חלה שגיאה במערכת אנא נסה שנית", "1");
  }
};

// שמירה אחרי כל בקשה (לא חוסמת את התשובה לימות המשיח)
function persistCurrentSession(req) {
  const params = { ...(req.query || {}), ...(req.body || {}) };
  const phone = params.ApiPhone || params.phone;
  if (!phone) return;
  const session = conversationHistory.get(phone);
  if (!session || !session.consented) return;
  supabase.saveSession(phone, session).catch(() => {});
}

// אימות הקריאות מימות המשיח: הסוד נשלח בכתובת ה-Webhook כ-?secret=...
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || "";
if (!WEBHOOK_SECRET) console.error("❌ [Config] WEBHOOK_SECRET לא מוגדר. כל הקריאות ייחסמו");

function isAuthorized(req) {
  const given = String(req.query?.secret || req.query?.webhook_secret || "");
  if (!WEBHOOK_SECRET || !given) return false;
  const a = Buffer.from(WEBHOOK_SECRET);
  const b = Buffer.from(given);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const handleAudioRequest = async (req, res) => {
  if (!isAuthorized(req)) {
    // אבחון בלי לחשוף סודות: אורך וטביעת SHA-256 קצרה של מה שהתקבל ושל מה שצפוי
    const fp = (v) => crypto.createHash("sha256").update(String(v)).digest("hex").slice(0, 8);
    const given = String(req.query?.secret || req.query?.webhook_secret || "");
    const params = Object.keys(req.query || {}).join(",") || "-";
    console.warn(`🚫 [Auth] קריאה לא מאושרת מ-${req.ip} | ${given
      ? `secret שהתקבל: אורך ${given.length}, טביעה ${fp(given)}`
      : "לא נשלח secret בכתובת"} | צפוי: אורך ${WEBHOOK_SECRET.length}, טביעה ${WEBHOOK_SECRET ? fp(WEBHOOK_SECRET) : "חסר"} | פרמטרים: ${params}`);
    return res.status(403).type("text/plain").send("forbidden");
  }
  try {
    return await handleAudioRequestCore(req, res);
  } finally {
    persistCurrentSession(req);
  }
};

app.get("/health", (_req, res) => res.json({ ok: true, uptime: Math.round(process.uptime()) }));
app.all("/", handleAudioRequest);
app.all("/process-audio", handleAudioRequest);

const PORT = process.env.PORT || 10000;
app.listen(PORT, () => {
  console.log(`🚀 Server running on port ${PORT}`);
});

// yt-dlp משתנה לעיתים קרובות כשיוטיוב משנה את האתר, לכן מעדכנים אותו אוטומטית פעם ביום
function updateYtDlp() {
  ensureYtDlp(true);
}
// אבחון: אילו קבצי Secret קיימים בפועל, כדי לוודא את הנתיב של cookies
try {
  const secretsDir = "/etc/secrets";
  console.log(`🔐 [Secrets] ${fs.existsSync(secretsDir) ? `קבצים: ${fs.readdirSync(secretsDir).join(", ") || "ריק"}` : "התיקייה /etc/secrets לא קיימת"}`);
} catch (err) {
  console.warn("⚠️ [Secrets] לא ניתן לקרוא את /etc/secrets:", err.message);
}
ensureYtDlp();
setInterval(updateYtDlp, 24 * 60 * 60 * 1000).unref();
