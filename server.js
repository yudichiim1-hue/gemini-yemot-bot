// ==========================================
// 🚀 קובץ השרת הראשי המלא (לוגים מפורטים + Google TTS לפי טלפון + היזכרות לפי נושא)
// ==========================================

const express = require("express");
const axios = require("axios");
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

app.use(express.urlencoded({ extended: true, limit: "50mb" }));
app.use(express.json({ limit: "50mb" }));

const ADMIN_PHONE = process.env.ADMIN_PHONE || "0556755846";
const ADMIN_PASSWORD = (process.env.ADMIN_PASSWORD || "").replace(/\s+/g, "");
const processedCalls = new Map();
const conversationHistory = new Map();
const requestLimits = new Map();
const AI_BUDGET_MS = 22000;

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

async function generateAndUploadGoogleTts(text, token, fileBaseName, targetFolder = "1") {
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

      const googleTtsUrl = `https://translate.google.com/translate_tts?ie=UTF-8&q=${encodeURIComponent(chunks[i])}&tl=he&client=tw-ob`;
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
async function ensureYtDlp() {
  if (process.env.YTDLP_PATH) return;
  const target = resolveYtDlp();
  if (fs.existsSync(target)) return;
  try {
    const res = await axios.get("https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux", {
      responseType: "arraybuffer",
      timeout: 120000,
      maxRedirects: 5
    });
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, Buffer.from(res.data));
    fs.chmodSync(target, 0o755);
    console.log(`⬇️ [yt-dlp] הורד בהצלחה: ${target}`);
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
    "-f", "bestaudio[ext=m4a]/bestaudio",
    "--no-playlist",
    "--no-warnings",
    "--no-part",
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

const ADMIN_HELP_TEXT = "הפקודות: סטטיסטיקה, שיחות אחרונות ואחריהן ארבע ספרות, שגיאות אחרונות, סטטוס שירותים, חסום מספר, בטל חסימה, מחק זיכרון, כבה או הפעל שירים, כבה או הפעל חיפוש, מצב תחזוקה, בטל מצב תחזוקה, הודעה לכולם, בטל הודעה, החלף למודל מהיר, החלף למודל חכם, החלף למודל אוטומטי, צא ממצב מנהל";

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
  const has = (...phrases) => phrases.some((p) => norm.includes(normalizeText(p)));
  const restAfter = (phrase) => {
    const p = normalizeText(phrase);
    const i = norm.indexOf(p);
    return i === -1 ? "" : norm.slice(i + p.length).trim();
  };

  if (session.adminPending && Date.now() < session.adminPending.expires) {
    const pending = session.adminPending;
    session.adminPending = null;
    if (has("אשר") && pending.action === "delete") {
      await supabase.deleteUserData(pending.phone);
      return `כל הזיכרון של המספר שמסתיים ב ${pending.phone.slice(-4)} נמחק`;
    }
    return "הפעולה בוטלה";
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
    const last4 = spokenToDigits(restAfter("שיחות אחרונות")).slice(-4);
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

  if (has("בטל חסימה")) {
    const digits = spokenToDigits(restAfter("בטל חסימה"));
    if (digits.length < 9) return "אמור את מספר הטלפון המלא";
    await supabase.unbanUser(digits);
    return `החסימה של ${digits} בוטלה`;
  }
  if (has("חסום מספר", "חסום")) {
    const digits = spokenToDigits(restAfter("חסום מספר") || restAfter("חסום"));
    if (digits.length < 9) return "אמור את מספר הטלפון המלא";
    await supabase.banUser(digits, "נחסם על ידי המנהל");
    return `המספר ${digits} נחסם`;
  }

  if (has("מחק זיכרון")) {
    const digits = spokenToDigits(restAfter("מחק זיכרון"));
    if (digits.length < 9) return "אמור את מספר הטלפון המלא";
    session.adminPending = { action: "delete", phone: digits, expires: Date.now() + 60000 };
    return `אמור אשר כדי למחוק את כל הזיכרון של ${digits}, או אמור בטל`;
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
    const text = restAfter("הודעה לכולם");
    if (text.length < 3) return "אמור את תוכן ההודעה אחרי הפקודה";
    await supabase.setSetting("announcement", { id: Date.now(), text });
    return "ההודעה נשמרה ותושמע למתקשרים הבאים";
  }

  if (has("החלף למודל מהיר")) { await supabase.setSetting("primary_model", "gemini-2.5-flash-lite"); return "המודל הראשי הוא המהיר"; }
  if (has("החלף למודל חכם")) { await supabase.setSetting("primary_model", "gemini-2.5-flash"); return "המודל הראשי הוא החכם"; }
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

    const possiblePaths = [
      `ivr2:/1/last.wav`,
      `ivr2:/2/last.wav`,
      `ivr2:/3/last.wav`,
      params.path,
      params.Path,
      params.file,
      params.File,
      params.ApiPath,
      `ivr2:/${secondaryFolder}/last.wav`,
      `ivr2:/${primaryFolder}/last.wav`
    ].filter(Boolean);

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

    const parsedGeminiKeys = new Set([process.env.GEMINI_API_KEY, process.env.GEMINI_API_KEY_1].filter(Boolean));
    const parsedOpenAIKeys = new Set([process.env.OPENAI_API_KEY, process.env.OPENAI_API_KEY_1].filter(Boolean));
    const parsedOpenRouterKeys = new Set([process.env.OPENROUTER_API_KEY, process.env.OPENROUTER_API_KEY_1].filter(Boolean));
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
          `https://api.deepgram.com/v1/listen?language=${userSession.language}&model=nova-3&smart_format=true`,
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
      return sendYemotTtsResponse(
        res,
        userSession.language === "en" ? "Please speak clearly" : "אנא דבר יותר לאט וברור",
        targetReturnFolder
      );
    }

    const normalizedTranscription = normalizeText(transcribedText);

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
      const effectiveModel = settings.primary_model || requestedModel;
      const geminiModels = effectiveModel ? [effectiveModel, "gemini-2.5-flash-lite", "gemini-2.5-flash"] : ["gemini-2.5-flash-lite", "gemini-2.5-flash"];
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
      for (const oaKey of openAIKeys) {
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

    const ttsSuccess = await generateAndUploadGoogleTts(finalAnswerText, token, callerAudioId, audioTargetFolder);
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
  if (!session) return;
  supabase.saveSession(phone, session).catch(() => {});
}

const handleAudioRequest = async (req, res) => {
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
  const child = spawn(resolveYtDlp(), ["-U"], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d) => { out += d.toString(); });
  child.stderr.on("data", (d) => { out += d.toString(); });
  const timer = setTimeout(() => child.kill("SIGKILL"), 60000);
  child.on("error", (err) => console.warn("⚠️ [yt-dlp update] לא ניתן להפעיל:", err.message));
  child.on("close", () => {
    clearTimeout(timer);
    console.log(`🔄 [yt-dlp update] ${out.trim().split("\n").pop() || "בוצע"}`);
  });
}
ensureYtDlp().then(() => setTimeout(updateYtDlp, 30000).unref());
setInterval(updateYtDlp, 24 * 60 * 60 * 1000).unref();
