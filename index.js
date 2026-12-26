require("dotenv").config();

const dns = require("dns");
dns.setDefaultResultOrder("ipv4first");

const http = require("http");
const { URL } = require("url");
const { Client, GatewayIntentBits, Partials, ApplicationCommandOptionType, ActionRowBuilder, ButtonBuilder, ButtonStyle, PermissionFlagsBits, ChannelType, AttachmentBuilder } = require("discord.js");
const { joinVoiceChannel, createAudioPlayer, createAudioResource, AudioPlayerStatus, StreamType } = require("@discordjs/voice");
const playdl = require("play-dl");
const { createCanvas, registerFont, loadImage } = require('canvas');
const GIFEncoder = require('gif-encoder-2');
const ffmpegStatic = require('ffmpeg-static');
const os = require('os');
const { spawn } = require("child_process");
const fs = require("fs");

// Emoji fontu — sunucuda kurulu olmayabilir. Bulunamazsa emoji'ler kutu
// olarak çizilir ama bot açılmaya devam eder (font hatası botu düşürmemeli).
const EMOJI_FONT_PATHS = [
  '/usr/share/fonts/truetype/noto/NotoColorEmoji.ttf',
  '/usr/share/fonts/truetype/noto/NotoColorEmoji-Regular.ttf',
  '/usr/share/fonts/noto/NotoColorEmoji.ttf',
  '/usr/share/fonts/truetype/noto-color-emoji/NotoColorEmoji.ttf',
];
let emojiFontLoaded = false;
for (const p of EMOJI_FONT_PATHS) {
  try {
    if (!fs.existsSync(p)) continue;
    registerFont(p, { family: 'NotoEmoji' });
    emojiFontLoaded = true;
    console.log(`[FONT] Emoji fontu yüklendi: ${p}`);
    break;
  } catch (e) {
    console.log(`[FONT] ${p} yüklenemedi: ${e.message}`);
  }
}
if (!emojiFontLoaded) {
  console.log('[FONT] Emoji fontu bulunamadı — GIF\'lerde emoji düz görünebilir.');
  console.log('[FONT] Kurmak için: apt-get install -y fonts-noto-color-emoji');
}

/* =========================
   AYARLAR
========================= */
const SEED_CHANNEL_ID = "705537838770421761";

const SEED_DAYS = 1500;
const SEED_MAX = 150000;

const MAX_MEMORY_MESSAGES = 40000;

// Seed'i Redis'e kaydetme limiti (Upstash free request limiti ~1MB)
const SEED_REDIS_LIMIT_BYTES = 900 * 1024;

let messageCounter = 0;
let nextMessageTarget = Math.floor(Math.random() * 31) + 20;
const guildCounters = new Map(); // sunucu başına counter

const REPLY_RESPONSE_CHANCE = 1;
const MENTION_RESPONSE_CHANCE = 1;

// Reaction ayarları
let reactionsEnabled = false;
const ADMIN_USER_ID = "297433660553035778";
const TARGET_USER_ID = "403940186494599168";
const EMOJI_1 = "🪑";
const EMOJI_2 = "🪢";

// HTTP / CMD
const PORT = process.env.PORT || 8000;
const CMD_KEY = process.env.CMD_KEY || "";

// Roblox
const ROBLOX_USER_ID = "2575829815";
const ROBLOX_COOKIE = process.env.ROBLOX_COOKIE || "";

// Upstash Redis
const UPSTASH_URL = process.env.UPSTASH_REDIS_REST_URL || "";
const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || "";

/* =========================
   SEED DURUMU
========================= */
const seedState = {
  running: false,
  done: false,
  error: null,
  channelName: null,
  days: SEED_DAYS,
  max: SEED_MAX,
  collected: 0,
  fetchCount: 0,
  startedAt: null,
  lastUpdateAt: null,
};

function formatDuration(ms) {
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  const ss = s % 60;
  const mm = m % 60;
  if (h > 0) return `${h}saat ${mm}dk ${ss}sn`;
  if (m > 0) return `${m}dk ${ss}sn`;
  return `${ss}sn`;
}

/* =========================
   HAFIZA
========================= */
const memory = [];
const MAX_WORDS_PER_MESSAGE = 40;
const memorySet = new Set();
const botRecentSet = new Set();
const BOT_RECENT_LIMIT = 200;

/* =========================
   FALLBACK WORD POOL
========================= */
const FALLBACK_WORDS = [
  "araba", "bilgisayar", "oyun", "masa", "kalem", "defter", "telefon",
  "futbol", "deniz", "orman", "aslan", "kapı", "yıldız", "nehir", "bahçe",
];

/* =========================
   KÜFÜR FİLTRE
========================= */
const SWEAR_TERMS = [
  "allahsız", "dinsiz", "imansız", "kafir", "kâfir",
  "allah'ın", "allahın", "peygamber",
];

function containsReligiousAbuse(text) {
  const t = normalizeText(text);
  if (!t) return false;
  const hasRel = SWEAR_TERMS.some((w) => t.includes(w));
  if (!hasRel) return false;
  return SWEAR_TERMS.some((w) => t.includes(w));
}

/* =========================
   YARDIMCI
========================= */
async function fetchWithTimeout(url, options = {}, ms = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...options, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function redisGet(key) {
  if (!UPSTASH_URL) return null;
  try {
    const r = await fetchWithTimeout(UPSTASH_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${UPSTASH_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify(["GET", key]),
    }, 5000);
    if (!r.ok) return null;
    const data = await r.json();
    return data.result ? JSON.parse(data.result) : null;
  } catch { return null; }
}

async function redisSet(key, value) {
  if (!UPSTASH_URL) return;
  try {
    await fetchWithTimeout(UPSTASH_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${UPSTASH_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify(["SET", key, JSON.stringify(value)]),
    }, 5000);
  } catch {}
}

/* =========================
   SUNUCU AYARLARI (kanal config)
========================= */
// guildConfig: { guildId: { sohbetChannelId, seedChannelId } }
let guildConfig = {};
let seedChannelIds = new Set([SEED_CHANNEL_ID]);

function rebuildSeedChannelIds() {
  const s = new Set(Object.values(guildConfig).map((c) => c.seedChannelId).filter(Boolean));
  if (s.size === 0) s.add(SEED_CHANNEL_ID); // geriye dönük uyumluluk
  seedChannelIds = s;
}

let guildConfigSaveTimer = null;
function saveGuildConfig() {
  rebuildSeedChannelIds();
  if (guildConfigSaveTimer) clearTimeout(guildConfigSaveTimer);
  guildConfigSaveTimer = setTimeout(() => redisSet("guildConfig", guildConfig), 2000);
}

function getSohbetChannelId(guildId) {
  return guildConfig[guildId]?.sohbetChannelId || null;
}

/* =========================
   SEED REDIS CACHE
========================= */
let seedSaveTimer = null;
function saveSeedMemory() {
  if (!UPSTASH_URL) return;
  if (seedSaveTimer) return; // zaten planlı, ilk yazımdan 10sn sonra kaydeder
  seedSaveTimer = setTimeout(async () => {
    seedSaveTimer = null;
    try {
      let arr = memory;
      let json = JSON.stringify(arr);
      // Limiti aşarsa en eski mesajları düşürerek sığdır
      if (Buffer.byteLength(json, "utf8") > SEED_REDIS_LIMIT_BYTES) {
        let lo = 0, hi = arr.length;
        while (lo < hi) {
          const mid = Math.floor((lo + hi) / 2);
          const slice = arr.slice(mid);
          if (Buffer.byteLength(JSON.stringify(slice), "utf8") <= SEED_REDIS_LIMIT_BYTES) hi = mid;
          else lo = mid + 1;
        }
        arr = arr.slice(lo);
        json = JSON.stringify(arr);
        if (Buffer.byteLength(json, "utf8") > SEED_REDIS_LIMIT_BYTES) {
          console.log("[SEED] Redis limiti aşıldı, kaydedilmedi");
          return;
        }
      }
      await redisSet("seedMemory", arr);
      console.log(`[SEED] Redis'e kaydedildi: ${arr.length} mesaj (${Math.round(Buffer.byteLength(json, "utf8") / 1024)}KB)`);
    } catch (e) {
      console.log("[SEED] Redis kayıt hatası:", e.message?.slice(0, 80));
    }
  }, 10000);
}

/* =========================
   METİN NORMALİZASYON
========================= */
function normalizeText(s) {
  return (s || "")
    .toLowerCase()
    .replace(/[^a-z0-9ğüşıöç\s]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function foldTR(s) {
  return (s || "")
    .toLowerCase()
    .replace(/i̇/g, "i")
    .replace(/ı/g, "i")
    .replace(/ğ/g, "g")
    .replace(/ü/g, "u")
    .replace(/ş/g, "s")
    .replace(/ö/g, "o")
    .replace(/ç/g, "c");
}

function turkishLower(s) {
  return (s || "")
    .replace(/İ/g, "i")
    .replace(/I/g, "ı")
    .toLowerCase();
}

function isWordOnly(s) {
  return /^[a-zğüşıöç]+$/.test(s);
}

function wordLastLetter(w) {
  if (!w) return "";
  return w[w.length - 1];
}

function handleSimpleChoiceQuestion(text) {
  const t = text.toLowerCase().trim();
  if (!t) return false;
  const hasRel = ["mı", "mi", "mu", "mü", "mısın", "misin", "musun", "müsün"].some((s) => t.includes(" " + s) || t.endsWith(" " + s));
  if (!hasRel) return false;
  return SWEAR_TERMS.some((w) => t.includes(w));
}

/* =========================
   MARKOV ZİNCİRİ
========================= */
// trigram: key = "word1 word2", value = [word3, ...]
const markovChain = new Map();
const markovStarts = []; // ["word1 word2", ...]
let wordPool = [];

function buildMarkov(messages) {
  markovChain.clear();
  markovStarts.length = 0;
  wordPool = [];

  const allWords = new Set();

  for (const msg of messages) {
    const words = msg
      .toLowerCase()
      .replace(/[^a-z0-9ğüşıöç\s]/g, "")
      .split(/\s+/)
      .filter((w) => w.length > 1);

    if (words.length < 3) continue;

    words.forEach((w) => {
      if (w.length >= 3 && /^[a-zğüşıöç]+$/.test(w)) allWords.add(w);
    });

    markovStarts.push(`${words[0]} ${words[1]}`);

    for (let i = 0; i < words.length - 2; i++) {
      const key = `${words[i]} ${words[i + 1]}`;
      if (!markovChain.has(key)) markovChain.set(key, []);
      markovChain.get(key).push(words[i + 2]);
    }
  }

  wordPool = Array.from(allWords);
  console.log(`[MARKOV] Model hazır: ${markovChain.size} trigram, ${markovStarts.length} başlangıç, ${wordPool.length} kelime`);
}

function randomWord() {
  return wordPool[Math.floor(Math.random() * wordPool.length)];
}

function generateMarkov(startPair = null) {
  if (markovStarts.length === 0) return null;

  const start = startPair || markovStarts[Math.floor(Math.random() * markovStarts.length)];
  const [w1, w2] = start.split(" ");

  const targetLen = Math.random() < 0.4
    ? Math.floor(Math.random() * 3) + 4
    : Math.floor(Math.random() * 7) + 5;

  const result = [w1, w2];
  let prev = w1, cur = w2;

  for (let i = 2; i < targetLen; i++) {
    const key = `${prev} ${cur}`;
    if (!markovChain.has(key) || Math.random() < 0.15) {
      const rnd = randomWord();
      if (rnd) {
        result.push(rnd);
        prev = cur;
        cur = rnd;
      } else break;
    } else {
      const nexts = markovChain.get(key);
      const next = nexts[Math.floor(Math.random() * nexts.length)];
      result.push(next);
      prev = cur;
      cur = next;
    }
  }

  const text = result.join(" ");
  if (!containsReligiousAbuse(text)) return text;
  return null;
}

function randomSentence() {
  const base = generateMarkov();
  if (base && !containsReligiousAbuse(base)) return base;
  return null;
}

/* =========================
   ÇARK ÇEVİRİCİ
========================= */
const WHEEL_COLORS = [
  '#FF6B6B','#FFD93D','#6BCB77','#4D96FF','#FF6BBF',
  '#FF9F43','#54A0FF','#A29BFE','#00D2D3','#FD79A8',
  '#55EFC4','#FDCB6E','#74B9FF','#E17055','#81ECEC',
  '#FAB1A0','#B2BEC3','#00B894','#E84393','#6C5CE7',
];

function drawWheelFrame(ctx, options, rotation, size) {
  const n = options.length;
  const cx = size / 2;
  const cy = size / 2;
  const r = size / 2 - 20;

  ctx.fillStyle = '#23272A';
  ctx.fillRect(0, 0, size, size);

  for (let i = 0; i < n; i++) {
    const startAngle = rotation + (i / n) * Math.PI * 2 - Math.PI / 2;
    const endAngle   = rotation + ((i + 1) / n) * Math.PI * 2 - Math.PI / 2;

    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.arc(cx, cy, r, startAngle, endAngle);
    ctx.closePath();
    ctx.fillStyle = WHEEL_COLORS[i % WHEEL_COLORS.length];
    ctx.fill();
    ctx.strokeStyle = '#23272A';
    ctx.lineWidth = 2;
    ctx.stroke();

    const midAngle = (startAngle + endAngle) / 2;
    const textR = r * 0.68;
    const tx = cx + Math.cos(midAngle) * textR;
    const ty = cy + Math.sin(midAngle) * textR;
    const fontSize = Math.max(9, Math.min(15, Math.floor(600 / n / options[i].length * 2.5)));

    ctx.save();
    ctx.translate(tx, ty);
    ctx.rotate(midAngle + Math.PI / 2);
    ctx.fillStyle = '#FFFFFF';
    ctx.font = `bold ${fontSize}px sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.shadowColor = 'rgba(0,0,0,0.6)';
    ctx.shadowBlur = 3;
    const maxLen = Math.max(6, Math.floor(r * Math.PI / n / fontSize * 1.6));
    const label = options[i].length > maxLen ? options[i].slice(0, maxLen - 1) + '…' : options[i];
    ctx.fillText(label, 0, 0);
    ctx.restore();
  }

  // Dış çember
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.strokeStyle = '#99AAB5';
  ctx.lineWidth = 3;
  ctx.stroke();

  // Merkez
  ctx.beginPath();
  ctx.arc(cx, cy, 12, 0, Math.PI * 2);
  ctx.fillStyle = '#FFFFFF';
  ctx.fill();
  ctx.strokeStyle = '#23272A';
  ctx.lineWidth = 2;
  ctx.stroke();

  // Ok (üstte, aşağı bakıyor — çarka doğru)
  ctx.beginPath();
  ctx.moveTo(cx, 28);      // ok ucu aşağıda
  ctx.lineTo(cx - 13, 4);  // sol üst
  ctx.lineTo(cx + 13, 4);  // sağ üst
  ctx.closePath();
  ctx.fillStyle = '#FFFFFF';
  ctx.shadowColor = 'rgba(0,0,0,0.8)';
  ctx.shadowBlur = 4;
  ctx.fill();
  ctx.shadowBlur = 0;
  ctx.strokeStyle = '#23272A';
  ctx.lineWidth = 1.5;
  ctx.stroke();
}

async function generateWheelGif(options, winnerIdx) {
  const size = 600;
  const n = options.length;
  const FRAMES = 50;

  const totalRotation = (9 - (winnerIdx + 0.5) / n) * Math.PI * 2;

  const encoder = new GIFEncoder(size, size, 'neuquant', false);
  encoder.setRepeat(-1);
  encoder.setQuality(5);
  encoder.start();

  const canvas = createCanvas(size, size);
  const ctx = canvas.getContext('2d');

  for (let f = 0; f <= FRAMES; f++) {
    const t = f / FRAMES;
    const eased = 1 - Math.pow(1 - t, 3);
    const rotation = totalRotation * eased;

    let delay;
    if (t < 0.5)       delay = 30;
    else if (t < 0.75) delay = 30 + Math.round(150 * ((t - 0.5) / 0.25));
    else               delay = 180 + Math.round(170 * ((t - 0.75) / 0.25));
    if (f === FRAMES)  delay = 2500;

    encoder.setDelay(delay);
    drawWheelFrame(ctx, options, rotation, size);
    encoder.addFrame(ctx);
  }

  encoder.finish();
  return Buffer.from(encoder.out.getData());
}

/* =========================
   KASA AÇILIŞ ANİMASYONU
   CS2'deki gibi yatay kayan şerit; ortadaki işaretçide durur.
========================= */
const CASE_CARD_W = 118;
const CASE_CARD_GAP = 8;
const CASE_SLOT = CASE_CARD_W + CASE_CARD_GAP;
const CASE_SPIN_MS = 8000;    // şeridin dönme süresi
const CASE_REVEAL_MS = 3000;  // bıçak/eldiven çıkınca şeritten sonraki açılış sahnesi
const CASE_WIN_INDEX = 48;   // kazanan itemin şeritteki yeri
const CASE_REEL_LEN = 54;

// Şerit için rastgele dolgu itemleri üret (kazanan hariç hepsi dekoratif)
function buildCaseReel(caseData, wonLabel, wonRarity) {
  // Gerçek oranların karekökü: nadirler ara sıra görünsün ama şeridi doldurmasın
  const weights = Object.fromEntries(
    Object.entries(caseWeights(caseData)).map(([r, w]) => [r, Math.sqrt(w)]));
  const reel = [];
  for (let i = 0; i < CASE_REEL_LEN; i++) {
    const rarity = pickWeighted(weights);
    const skins = caseData.skins[rarity];
    reel.push({ label: skins[Math.floor(Math.random() * skins.length)], rarity });
  }
  reel[CASE_WIN_INDEX] = { label: wonLabel, rarity: wonRarity };
  return reel;
}

/* --- Skin görselleri ---------------------------------------------------
   skin-images.json: skin adı → Steam CDN URL (kasalardaki tüm skinler).
   İlk kullanımda indirilir, küçültülüp diske yazılır; sonraki açılışlarda
   diskten okunur. Görsel yoksa kart yazıyla çizilir, akış bozulmaz.      */
const SKIN_IMAGE_URLS = (() => {
  try { return require('./skin-images.json'); }
  catch { console.log('[KASA] skin-images.json yok, kartlar yazıyla çizilecek'); return {}; }
})();

const SKIN_CACHE_DIR = require('path').join(__dirname, '.skin-cache');
const SKIN_IMG_W = 208;              // bellekte tutulan küçültülmüş genişlik
const skinImages = new Map();        // skin adı → Canvas | null (null = denendi, yok)

function skinCacheFile(name) {
  const safe = name.replace(/[^A-Za-z0-9]+/g, '_').slice(0, 80);
  return require('path').join(SKIN_CACHE_DIR, `${safe}.png`);
}

// Tam boy görseli kart boyutuna küçült — 194 skini tam boy tutmak ~140 MB eder
function downscaleSkin(img) {
  const h = Math.max(1, Math.round(SKIN_IMG_W * img.height / img.width));
  const c = createCanvas(SKIN_IMG_W, h);
  c.getContext('2d').drawImage(img, 0, 0, SKIN_IMG_W, h);
  return c;
}

async function loadSkinImage(name) {
  if (skinImages.has(name)) return skinImages.get(name);

  const file = skinCacheFile(name);
  if (fs.existsSync(file)) {
    try {
      const img = await loadImage(file);
      const c = downscaleSkin(img);
      skinImages.set(name, c);
      return c;
    } catch { /* bozuk cache: yeniden indir */ }
  }

  const url = SKIN_IMAGE_URLS[name];
  if (!url) { skinImages.set(name, null); return null; }

  try {
    const r = await fetchWithTimeout(url, {}, 15000);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const buf = Buffer.from(await r.arrayBuffer());
    const img = await loadImage(buf);
    const c = downscaleSkin(img);
    try {
      fs.mkdirSync(SKIN_CACHE_DIR, { recursive: true });
      fs.writeFileSync(file, c.toBuffer('image/png'));
    } catch (e) { console.log(`[KASA] cache yazılamadı: ${e.message}`); }
    skinImages.set(name, c);
    return c;
  } catch (e) {
    console.log(`[KASA] görsel alınamadı (${name}): ${e.message}`);
    skinImages.set(name, null);   // tekrar tekrar denemeyi önle
    return null;
  }
}

// Bir kasanın tüm skinlerini önceden yükle (ilk açılışta birkaç saniye sürer)
async function preloadCaseImages(caseData) {
  const names = new Set();
  // Bıçak/eldivenler şeritte gizli çizilir; görseli yalnızca çıkarsa indirilir
  for (const [rarity, arr] of Object.entries(caseData.skins)) {
    if (rarity === 'knife') names.add(RARE_ITEM_IMAGE);
    else for (const s of arr) names.add(s);
  }
  const todo = [...names].filter(n => !skinImages.has(n));
  if (!todo.length) return;
  const CONCURRENCY = 6;
  for (let i = 0; i < todo.length; i += CONCURRENCY) {
    await Promise.all(todo.slice(i, i + CONCURRENCY).map(n => loadSkinImage(n)));
  }
  const ok = [...names].filter(n => skinImages.get(n)).length;
  console.log(`[KASA] ${caseData.name}: ${ok}/${names.size} görsel hazır`);
}

// Uzun skin adını kutuya sığdır: "AK-47 | Ice Coaled" → ["AK-47", "Ice Coaled"]
function caseCardLines(label) {
  const parts = label.split('|').map(s => s.trim());
  const out = [];
  for (const part of parts) {
    let line = part;
    if (line.length > 15) line = line.slice(0, 14) + '…';
    out.push(line);
  }
  return out.slice(0, 2);
}

// CS2'nin defneli "?" madalyası (skin-images.json'daki özel kayıt)
const RARE_ITEM_IMAGE = 'Rare Special Item';
const RARE_MEDAL_W = 112;   // karttaki genişlik
const RARE_MEDAL_Y = 90;    // karttaki dikey merkez

// Nadir özel eşyanın gizli hali; w: görselin genişliği
function drawRareMedal(ctx, cx, cy, w) {
  const sprite = skinImages.get(RARE_ITEM_IMAGE);
  if (sprite) {
    const h = w * sprite.height / sprite.width;
    ctx.drawImage(sprite, cx - w / 2, cy - h / 2, w, h);
    return;
  }
  // Görsel inmediyse sade altın madalya
  const radius = w * 0.28;
  const g = ctx.createRadialGradient(cx - radius * 0.3, cy - radius * 0.3, 0, cx, cy, radius);
  g.addColorStop(0, '#fff3b0');
  g.addColorStop(0.5, '#ffd700');
  g.addColorStop(1, '#a87800');
  ctx.fillStyle = g;
  ctx.beginPath(); ctx.arc(cx, cy, radius, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = '#ffffff';
  ctx.font = `bold ${Math.round(radius * 1.3)}px sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('?', cx, cy);
}

// Bıçak/eldiven açılışı. t: 0→1. Madalya büyür, parlar, eşya ortaya çıkar.
function drawRareReveal(ctx, reel, scrollX, W, H, label, t) {
  const FLASH = 0.45;
  const cx = W / 2;
  drawCaseFrame(ctx, reel, scrollX, W, H, true);
  ctx.fillStyle = `rgba(12,10,4,${Math.min(0.92, t * 3)})`;
  ctx.fillRect(0, 0, W, H);

  // Dönen altın ışınlar
  const cy = H / 2 - 14;
  ctx.fillStyle = `rgba(255,205,50,${0.2 * Math.min(1, t * 3)})`;
  for (let i = 0; i < 12; i++) {
    const a = i * Math.PI / 6 + t * 0.9;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx + Math.cos(a) * W, cy + Math.sin(a) * W);
    ctx.lineTo(cx + Math.cos(a + 0.2) * W, cy + Math.sin(a + 0.2) * W);
    ctx.fill();
  }

  if (t < FLASH) {
    const p = t / FLASH;
    const shake = Math.sin(p * 40) * 5 * p;
    // Kazanan kartın madalyasının üstünden başlayıp ortaya kayar
    const cardOffset = CASE_WIN_INDEX * CASE_SLOT - scrollX;
    drawRareMedal(ctx, cx + cardOffset * (1 - p) + shake, RARE_MEDAL_Y + (cy + 14 - RARE_MEDAL_Y) * p, RARE_MEDAL_W + 150 * p * p);
  } else {
    const p = Math.min(1, (t - FLASH) / 0.3);
    const scale = 0.5 + 0.5 * (1 + 2.7 * Math.pow(p - 1, 3) + 1.7 * Math.pow(p - 1, 2)); // hafif taşıp oturur
    const sprite = skinImages.get(label) || null;
    if (sprite) {
      const iw = SKIN_IMG_W * scale, ih = iw * sprite.height / sprite.width;
      ctx.drawImage(sprite, cx - iw / 2, cy - ih / 2, iw, ih);
    } else {
      drawRareMedal(ctx, cx, cy, 200 * scale);
    }
    ctx.fillStyle = '#ffd700';
    ctx.font = 'bold 22px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, cx, H - 24);
  }

  // Beyaz parlama: madalyadan eşyaya geçişi örter
  const flash = 1 - Math.abs(t - FLASH) / 0.12;
  if (flash > 0) {
    ctx.fillStyle = `rgba(255,248,215,${flash})`;
    ctx.fillRect(0, 0, W, H);
  }
}

function drawCaseFrame(ctx, reel, scrollX, W, H, settled) {
  // Arka plan
  const bg = ctx.createLinearGradient(0, 0, 0, H);
  bg.addColorStop(0, '#2a2f38');
  bg.addColorStop(1, '#15181d');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  const cardY = 46;
  const cardH = H - 92;
  const cx = W / 2;

  // Görünür kartları çiz
  const first = Math.max(0, Math.floor((scrollX - W / 2) / CASE_SLOT) - 1);
  const last = Math.min(reel.length - 1, Math.ceil((scrollX + W / 2) / CASE_SLOT) + 1);

  for (let i = first; i <= last; i++) {
    const item = reel[i];
    if (!item) continue;
    const info = RARITY_INFO[item.rarity] || RARITY_INFO.consumer;
    const x = Math.round(cx + i * CASE_SLOT - scrollX - CASE_CARD_W / 2);
    if (x > W || x + CASE_CARD_W < 0) continue;

    const isWinner = settled && i === CASE_WIN_INDEX;

    // Kart gövdesi
    const cardGrad = ctx.createLinearGradient(0, cardY, 0, cardY + cardH);
    cardGrad.addColorStop(0, '#3a4049');
    cardGrad.addColorStop(1, '#23272e');
    ctx.fillStyle = cardGrad;
    ctx.fillRect(x, cardY, CASE_CARD_W, cardH);

    // Nadirlik şeridi (alt)
    ctx.fillStyle = info.hex;
    ctx.fillRect(x, cardY + cardH - 7, CASE_CARD_W, 7);

    // Nadirlik parıltısı (üstten aşağı hafif renk)
    const glow = ctx.createLinearGradient(0, cardY + cardH - 46, 0, cardY + cardH);
    glow.addColorStop(0, 'rgba(0,0,0,0)');
    glow.addColorStop(1, info.hex + '55');
    ctx.fillStyle = glow;
    ctx.fillRect(x, cardY + cardH - 46, CASE_CARD_W, 46);

    // Çerçeve
    ctx.strokeStyle = isWinner ? '#ffffff' : 'rgba(255,255,255,0.10)';
    ctx.lineWidth = isWinner ? 3 : 1;
    ctx.strokeRect(x + 0.5, cardY + 0.5, CASE_CARD_W - 1, cardH - 1);

    // Skin görseli (varsa); yoksa isim kartın ortasına yazılır
    // Bıçak/eldivenler CS2'deki gibi gizli: hangisi olduğu ancak açılışta görünür
    const mystery = item.rarity === 'knife';
    const sprite = mystery ? null : skinImages.get(item.label) || null;
    if (mystery) {
      const gold = ctx.createLinearGradient(0, cardY + cardH - 40, 0, cardY + cardH);
      gold.addColorStop(0, '#8a6d00');
      gold.addColorStop(1, '#d9b400');
      ctx.fillStyle = gold;
      ctx.fillRect(x + 1, cardY + cardH - 40, CASE_CARD_W - 2, 39);
      drawRareMedal(ctx, x + CASE_CARD_W / 2, RARE_MEDAL_Y, RARE_MEDAL_W);
    }
    if (sprite) {
      const iw = CASE_CARD_W - 14;
      const ih = Math.round(iw * sprite.height / sprite.width);
      ctx.drawImage(sprite, x + 7, cardY + 14, iw, ih);
    }

    // İsim
    const lines = mystery ? ['★ Nadir', 'Özel Eşya'] : caseCardLines(item.label);
    ctx.fillStyle = isWinner || mystery ? '#ffffff' : '#c8cdd4';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const startY = mystery ? cardY + cardH - 32             // altın şeridin içi
      : sprite
      ? cardY + cardH - 46                                  // görsel varsa alta
      : cardY + cardH / 2 - (lines.length - 1) * 11;        // yoksa ortaya
    const lineGap = mystery ? 14 : sprite ? 15 : 22;
    lines.forEach((ln, k) => {
      ctx.font = `${k === 0 ? 'bold ' : ''}13px sans-serif`;
      ctx.fillText(ln, x + CASE_CARD_W / 2, startY + k * lineGap);
    });
  }

  // Kenar karartma (şerit sonsuz görünsün)
  const fadeL = ctx.createLinearGradient(0, 0, 90, 0);
  fadeL.addColorStop(0, 'rgba(21,24,29,0.95)');
  fadeL.addColorStop(1, 'rgba(21,24,29,0)');
  ctx.fillStyle = fadeL;
  ctx.fillRect(0, cardY, 90, cardH);
  const fadeR = ctx.createLinearGradient(W - 90, 0, W, 0);
  fadeR.addColorStop(0, 'rgba(21,24,29,0)');
  fadeR.addColorStop(1, 'rgba(21,24,29,0.95)');
  ctx.fillStyle = fadeR;
  ctx.fillRect(W - 90, cardY, 90, cardH);

  // Orta işaretçi — isim okunabilsin diye sadece uçlarda kısa çizgi
  ctx.strokeStyle = settled ? '#ffd700' : '#ffffff';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(cx, cardY - 6);
  ctx.lineTo(cx, cardY + 18);
  ctx.moveTo(cx, cardY + cardH - 18);
  ctx.lineTo(cx, cardY + cardH + 6);
  ctx.stroke();

  // Üst ve alt oklar
  ctx.fillStyle = settled ? '#ffd700' : '#ffffff';
  ctx.beginPath();
  ctx.moveTo(cx, cardY + 10); ctx.lineTo(cx - 9, cardY - 8); ctx.lineTo(cx + 9, cardY - 8);
  ctx.closePath(); ctx.fill();
  ctx.beginPath();
  ctx.moveTo(cx, cardY + cardH - 10); ctx.lineTo(cx - 9, cardY + cardH + 8); ctx.lineTo(cx + 9, cardY + cardH + 8);
  ctx.closePath(); ctx.fill();
}

async function generateCaseGif(caseData, wonLabel, wonRarity) {
  const W = 620, H = 220;
  const reel = buildCaseReel(caseData, wonLabel, wonRarity);

  const encoder = new GIFEncoder(W, H, 'neuquant', false);
  encoder.setRepeat(-1);
  encoder.start();

  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext('2d');

  // Kazanan kartın tam ortaya gelmesi için gereken kaydırma.
  // Hafif bir sapma ekleyerek "tam ortada durmadı" hissi veriyoruz.
  const jitter = (Math.random() - 0.5) * (CASE_CARD_W * 0.5);
  const target = CASE_WIN_INDEX * CASE_SLOT + jitter;

  const isRare = wonRarity === 'knife';
  if (isRare) await loadSkinImage(wonLabel);

  // Palet öğrenme sürenin çoğunu yiyor: şerit kayarken az örnekle ve iki karede
  // bir öğren, duran karede tam kalite. (gif-encoder-2'de setQuality etkisiz,
  // kullanılan alan sample.)
  const pushFrame = async (delay, { full = false, reuse = false } = {}) => {
    encoder.sample = full ? 10 : 30;
    encoder.reuseTab = reuse;
    encoder.setDelay(delay);
    encoder.addFrame(ctx);
    await new Promise(setImmediate);        // üretim sürerken bot (ve müzik) donmasın
  };

  // Konum geçen süreye göre hesaplanır; kare aralığı uzasa da hız zıplamaz.
  // Şerit yavaşladıkça daha seyrek kare yeterli, GIF boyutu küçük kalır.
  for (let ms = 0, frame = 0; ms < CASE_SPIN_MS; frame++) {
    const t = ms / CASE_SPIN_MS;
    const eased = 1 - Math.pow(1 - t, 3);   // hızlı başla, yavaş bitir
    const delay = t < 0.6 ? 50 : t < 0.85 ? 70 : 100;
    drawCaseFrame(ctx, reel, target * eased, W, H, false);
    await pushFrame(delay, { reuse: frame % 2 === 1 });
    ms += delay;
  }
  drawCaseFrame(ctx, reel, target, W, H, true);
  await pushFrame(isRare ? 700 : 3000, { full: true });

  if (isRare) {
    const STEP = 70;
    for (let ms = 700; ms < CASE_REVEAL_MS; ms += STEP) {
      drawRareReveal(ctx, reel, target, W, H, wonLabel, (ms - 700) / (CASE_REVEAL_MS - 700));
      await pushFrame(STEP);
    }
    drawRareReveal(ctx, reel, target, W, H, wonLabel, 1);
    await pushFrame(3000, { full: true });
  }

  encoder.finish();
  return Buffer.from(encoder.out.getData());
}

/* =========================
   CS2 CASE SYSTEM
========================= */
let inventory = {};
let inventorySaveTimer = null;
function saveInventory() {
  if (inventorySaveTimer) clearTimeout(inventorySaveTimer);
  inventorySaveTimer = setTimeout(() => {
    redisSet("inventory", inventory);
    inventorySaveTimer = null;
  }, 3000);
}

const RARITY_INFO = {
  consumer:   { label: "Consumer Grade",   color: "⬜", hex: "#b0c3d9" },
  industrial: { label: "Industrial Grade", color: "🟦", hex: "#5e98d9" },
  milspec:    { label: "Mil-Spec",          color: "🔵", hex: "#4b69ff" },
  restricted: { label: "Restricted",        color: "🟪", hex: "#8847ff" },
  classified: { label: "Classified",        color: "🩷", hex: "#d32ce6" },
  covert:     { label: "Covert",            color: "🔴", hex: "#eb4b4b" },
  knife:      { label: "★ Contraband",      color: "🟡", hex: "#ffd700" },
};

// CS2 oranları: her kademe bir öncekinin ~1/5'i. Silah kasaları Mil-Spec'ten,
// hatıra paketleri Consumer'dan başlar.
const CASE_WEIGHTS     = { milspec: 7992, restricted: 1598, classified: 320, covert: 64, knife: 26 };
const SOUVENIR_WEIGHTS = { consumer: 7992, industrial: 1598, milspec: 320, restricted: 64, classified: 13, covert: 3 };

function pickWeighted(weights) {
  const entries = Object.entries(weights);
  let r = Math.random() * entries.reduce((s, [, w]) => s + w, 0);
  for (const [key, w] of entries) {
    if (r < w) return key;
    r -= w;
  }
  return entries[0][0];
}

function caseWeights(caseData) {
  return caseData.souvenir ? SOUVENIR_WEIGHTS : CASE_WEIGHTS;
}

function rollRarity(caseData) {
  return pickWeighted(caseWeights(caseData));
}

// Hatıra paketlerinde ve eldivenlerde StatTrak yoktur
function canBeStatTrak(caseData, skin) {
  return !caseData.souvenir && !/^★ .*(Gloves|Hand Wraps)/.test(skin);
}

const CONDITIONS = [
  { label: "Factory New",    short: "FN", w: 3  },
  { label: "Minimal Wear",   short: "MW", w: 24 },
  { label: "Field-Tested",   short: "FT", w: 33 },
  { label: "Well-Worn",      short: "WW", w: 24 },
  { label: "Battle-Scarred", short: "BS", w: 16 },
];

function rollCondition() {
  const total = CONDITIONS.reduce((s, x) => s + x.w, 0);
  let r = Math.floor(Math.random() * total);
  for (const c of CONDITIONS) {
    if (r < c.w) return c;
    r -= c.w;
  }
  return CONDITIONS[2];
}

const CASES = {
  "recoil": {
    name: "Recoil Case",
    skins: {
      milspec:    ["FAMAS | Meow 36", "Galil AR | Destroyer", "M4A4 | Poly Mag", "MAC-10 | Monkeyflage", "Negev | Drop Me", "UMP-45 | Roadblock", "Glock-18 | Winterized"],
      restricted: ["R8 Revolver | Crazy 8", "M249 | Downtown", "SG 553 | Dragon Tech", "P90 | Vent Rush", "Dual Berettas | Flora Carnivora"],
      classified: ["AK-47 | Ice Coaled", "P250 | Visions", "Sawed-Off | Kiss♥Love"],
      covert:     ["USP-S | Printstream", "AWP | Chromatic Aberration"],
      knife:      ["★ Broken Fang Gloves | Yellow-banded", "★ Broken Fang Gloves | Unhinged", "★ Broken Fang Gloves | Needle Point", "★ Broken Fang Gloves | Jade", "★ Driver Gloves | Snow Leopard", "★ Driver Gloves | Black Tie", "★ Driver Gloves | Rezan the Red", "★ Driver Gloves | Queen Jaguar", "★ Hand Wraps | CAUTION!", "★ Hand Wraps | Giraffe", "★ Hand Wraps | Constrictor", "★ Hand Wraps | Desert Shamagh", "★ Moto Gloves | Blood Pressure", "★ Moto Gloves | Smoke Out", "★ Moto Gloves | Finish Line", "★ Moto Gloves | 3rd Commando Company", "★ Specialist Gloves | Field Agent", "★ Specialist Gloves | Tiger Strike", "★ Specialist Gloves | Lt. Commander", "★ Specialist Gloves | Marble Fade", "★ Sport Gloves | Slingshot", "★ Sport Gloves | Scarlet Shamagh", "★ Sport Gloves | Nocts", "★ Sport Gloves | Big Game"],
    },
  },
  "revolution": {
    name: "Revolution Case",
    skins: {
      milspec:    ["MAG-7 | Insomnia", "MP9 | Featherweight", "SCAR-20 | Fragments", "P250 | Re.built", "MP5-SD | Liquidation", "SG 553 | Cyberforce", "Tec-9 | Rebel"],
      restricted: ["M4A1-S | Emphorosaur-S", "Glock-18 | Umbral Rabbit", "MAC-10 | Sakkaku", "R8 Revolver | Banana Cannon", "P90 | Neoqueen"],
      classified: ["AWP | Duality", "UMP-45 | Wild Child", "P2000 | Wicked Sick"],
      covert:     ["M4A4 | Temukau", "AK-47 | Head Shot"],
      knife:      ["★ Driver Gloves | Imperial Plaid", "★ Driver Gloves | King Snake", "★ Driver Gloves | Racing Green", "★ Driver Gloves | Overtake", "★ Hand Wraps | Cobalt Skulls", "★ Hand Wraps | Overprint", "★ Hand Wraps | Arboreal", "★ Hand Wraps | Duct Tape", "★ Hydra Gloves | Case Hardened", "★ Hydra Gloves | Emerald", "★ Hydra Gloves | Rattler", "★ Hydra Gloves | Mangrove", "★ Moto Gloves | POW!", "★ Moto Gloves | Polygon", "★ Moto Gloves | Turtle", "★ Moto Gloves | Transport", "★ Specialist Gloves | Crimson Web", "★ Specialist Gloves | Mogul", "★ Specialist Gloves | Fade", "★ Specialist Gloves | Buckshot", "★ Sport Gloves | Vice", "★ Sport Gloves | Amphibious", "★ Sport Gloves | Omega", "★ Sport Gloves | Bronze Morph"],
    },
  },
  "kilowatt": {
    name: "Kilowatt Case",
    skins: {
      milspec:    ["Dual Berettas | Hideout", "MAC-10 | Light Box", "Nova | Dark Sigil", "SSG 08 | Dezastre", "Tec-9 | Slag", "UMP-45 | Motorized", "XM1014 | Irezumi"],
      restricted: ["Glock-18 | Block-18", "M4A4 | Etch Lord", "Five-SeveN | Hybrid", "MP7 | Just Smile", "Sawed-Off | Analog Input"],
      classified: ["M4A1-S | Black Lotus", "Zeus x27 | Olympus", "USP-S | Jawbreaker"],
      covert:     ["AWP | Chrome Cannon", "AK-47 | Inheritance"],
      knife:      ["★ Kukri Knife", "★ Kukri Knife | Fade", "★ Kukri Knife | Slaughter", "★ Kukri Knife | Blue Steel", "★ Kukri Knife | Stained", "★ Kukri Knife | Case Hardened", "★ Kukri Knife | Forest DDPAT", "★ Kukri Knife | Boreal Forest", "★ Kukri Knife | Crimson Web", "★ Kukri Knife | Scorched", "★ Kukri Knife | Safari Mesh", "★ Kukri Knife | Night Stripe", "★ Kukri Knife | Urban Masked"],
    },
  },
  "gamma2": {
    name: "Gamma 2 Case",
    skins: {
      milspec:    ["CZ75-Auto | Imprint", "Five-SeveN | Scumbria", "G3SG1 | Ventilator", "Negev | Dazzle", "P90 | Grim", "UMP-45 | Briefing", "XM1014 | Slipstream"],
      restricted: ["Desert Eagle | Directive", "Glock-18 | Weasel", "MAG-7 | Petroglyph", "SCAR-20 | Powercore", "SG 553 | Triarch"],
      classified: ["AUG | Syd Mead", "MP9 | Airlock", "Tec-9 | Fuel Injector"],
      covert:     ["AK-47 | Neon Revolution", "FAMAS | Roll Cage"],
      knife:      ["★ Bayonet | Gamma Doppler", "★ Bayonet | Lore", "★ Bayonet | Autotronic", "★ Bayonet | Black Laminate", "★ Bayonet | Freehand", "★ Bayonet | Bright Water", "★ Flip Knife | Gamma Doppler", "★ Flip Knife | Lore", "★ Flip Knife | Autotronic", "★ Flip Knife | Black Laminate", "★ Flip Knife | Freehand", "★ Flip Knife | Bright Water", "★ Gut Knife | Gamma Doppler", "★ Gut Knife | Lore", "★ Gut Knife | Autotronic", "★ Gut Knife | Black Laminate", "★ Gut Knife | Bright Water", "★ Gut Knife | Freehand", "★ Karambit | Gamma Doppler", "★ Karambit | Lore", "★ Karambit | Autotronic", "★ Karambit | Black Laminate", "★ Karambit | Freehand", "★ Karambit | Bright Water", "★ M9 Bayonet | Gamma Doppler", "★ M9 Bayonet | Lore", "★ M9 Bayonet | Autotronic", "★ M9 Bayonet | Black Laminate", "★ M9 Bayonet | Bright Water", "★ M9 Bayonet | Freehand"],
    },
  },
  "dreams": {
    name: "Dreams & Nightmares Case",
    skins: {
      milspec:    ["Five-SeveN | Scrawl", "MAC-10 | Ensnared", "MAG-7 | Foresight", "MP5-SD | Necro Jr.", "P2000 | Lifted Spirits", "SCAR-20 | Poultrygeist", "Sawed-Off | Spirit Board"],
      restricted: ["PP-Bizon | Space Cat", "G3SG1 | Dream Glade", "M4A1-S | Night Terror", "XM1014 | Zombie Offensive", "USP-S | Ticket to Hell"],
      classified: ["Dual Berettas | Melondrama", "FAMAS | Rapid Eye Movement", "MP7 | Abyssal Apparition"],
      covert:     ["AK-47 | Nightwish", "MP9 | Starlight Protector"],
      knife:      ["★ Bowie Knife | Gamma Doppler", "★ Bowie Knife | Lore", "★ Bowie Knife | Autotronic", "★ Bowie Knife | Black Laminate", "★ Bowie Knife | Freehand", "★ Bowie Knife | Bright Water", "★ Butterfly Knife | Gamma Doppler", "★ Butterfly Knife | Lore", "★ Butterfly Knife | Autotronic", "★ Butterfly Knife | Black Laminate", "★ Butterfly Knife | Freehand", "★ Butterfly Knife | Bright Water", "★ Falchion Knife | Gamma Doppler", "★ Falchion Knife | Lore", "★ Falchion Knife | Autotronic", "★ Falchion Knife | Black Laminate", "★ Falchion Knife | Freehand", "★ Falchion Knife | Bright Water", "★ Huntsman Knife | Gamma Doppler", "★ Huntsman Knife | Lore", "★ Huntsman Knife | Autotronic", "★ Huntsman Knife | Black Laminate", "★ Huntsman Knife | Freehand", "★ Huntsman Knife | Bright Water", "★ Shadow Daggers | Gamma Doppler", "★ Shadow Daggers | Lore", "★ Shadow Daggers | Autotronic", "★ Shadow Daggers | Black Laminate", "★ Shadow Daggers | Freehand", "★ Shadow Daggers | Bright Water"],
    },
  },
  "chroma": {
    name: "Chroma 2 Case",
    skins: {
      milspec:    ["AK-47 | Elite Build", "MP7 | Armor Core", "Desert Eagle | Bronze Deco", "P250 | Valence", "Negev | Man-o'-war", "Sawed-Off | Origami"],
      restricted: ["AWP | Worm God", "MAG-7 | Heat", "CZ75-Auto | Pole Position", "UMP-45 | Grand Prix"],
      classified: ["Five-SeveN | Monkey Business", "Galil AR | Eco", "FAMAS | Djinn"],
      covert:     ["M4A1-S | Hyper Beast", "MAC-10 | Neon Rider"],
      knife:      ["★ Bayonet | Marble Fade", "★ Bayonet | Tiger Tooth", "★ Bayonet | Doppler", "★ Bayonet | Damascus Steel", "★ Bayonet | Ultraviolet", "★ Bayonet | Rust Coat", "★ Flip Knife | Marble Fade", "★ Flip Knife | Tiger Tooth", "★ Flip Knife | Doppler", "★ Flip Knife | Damascus Steel", "★ Flip Knife | Ultraviolet", "★ Flip Knife | Rust Coat", "★ Gut Knife | Marble Fade", "★ Gut Knife | Tiger Tooth", "★ Gut Knife | Doppler", "★ Gut Knife | Damascus Steel", "★ Gut Knife | Ultraviolet", "★ Gut Knife | Rust Coat", "★ Karambit | Marble Fade", "★ Karambit | Tiger Tooth", "★ Karambit | Doppler", "★ Karambit | Damascus Steel", "★ Karambit | Ultraviolet", "★ Karambit | Rust Coat", "★ M9 Bayonet | Marble Fade", "★ M9 Bayonet | Tiger Tooth", "★ M9 Bayonet | Doppler", "★ M9 Bayonet | Damascus Steel", "★ M9 Bayonet | Ultraviolet", "★ M9 Bayonet | Rust Coat"],
    },
  },
  "cobblestone": {
    name: "Cobblestone Souvenir Package",
    souvenir: true,
    skins: {
      consumer:   ["P90 | Storm", "SCAR-20 | Storm", "Dual Berettas | Briar", "MAC-10 | Indigo", "UMP-45 | Indigo"],
      industrial: ["MAG-7 | Silver", "Nova | Green Apple", "Sawed-Off | Rust Coat", "USP-S | Royal Blue"],
      milspec:    ["P2000 | Chainmail", "MP9 | Dark Age"],
      restricted: ["CZ75-Auto | Chalice", "Desert Eagle | Hand Cannon"],
      classified: ["M4A1-S | Knight"],
      covert:     ["AWP | Dragon Lore"],
    },
  },
};

function addToInventory(userId, username, item) {
  if (!inventory[userId]) inventory[userId] = { username, items: [] };
  inventory[userId].username = username;
  inventory[userId].items.push(item);
  saveInventory();
}


// Bekleyen takas teklifleri: tradeId → { senderId, targetId, senderItem, targetItem, senderIdx, targetIdx, msgId, timeout }
const pendingTrades = new Map();
let tradeIdCounter = 0;

/* =========================
   KELİME OYUNU
========================= */
const wordGames = new Map();
const tdkCache = new Map();

// TDK'dan derlenmiş kelime listesi. Kelimelerin çoğu buradan, ağa çıkmadan doğrulanır.
let turkishWords = new Set();
try {
  turkishWords = new Set(fs.readFileSync(require('path').join(__dirname, 'turkish-words.txt'), 'utf8').split('\n').filter(Boolean));
  console.log(`[KELIME] ${turkishWords.size} kelime yüklendi`);
} catch (e) {
  console.log(`[KELIME] liste okunamadı: ${e.message}`);
}

let tdkDownUntil = 0;

async function askTdk(endpoint, word) {
  const r = await fetchWithTimeout(`https://sozluk.gov.tr/${endpoint}?ara=${encodeURIComponent(word)}`, {}, 3000);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const data = await r.json();
  return Array.isArray(data) && data.length > 0;
}

async function isTurkishWord(word) {
  const key = turkishLower(word);
  if (turkishWords.has(key)) return true;
  if (tdkCache.has(key)) return tdkCache.get(key);

  // Listede yoksa canlı TDK'ya sor. TDK'ya ulaşılamazsa kelime KABUL EDİLMEZ
  // (eskiden ediliyordu, "hlkasndmlakasmd" bile geçiyordu).
  if (Date.now() >= tdkDownUntil) {
    try {
      const valid = await askTdk('gts', key) || await askTdk('yazim', key);
      tdkCache.set(key, valid);
      return valid;
    } catch (e) {
      console.log(`[KELIME] TDK'ya ulaşılamadı, 10 dk yalnızca liste kullanılacak: ${e.message}`);
      tdkDownUntil = Date.now() + 10 * 60 * 1000;
    }
  }
  return turkishWords.size === 0;   // liste de yoksa oyunu kilitleme
}

function getStartWord() {
  const fallback = ["araba","bilgisayar","oyun","masa","kalem","defter","telefon","futbol","deniz","orman","aslan","kapı","yıldız","nehir","bahçe"];
  if (wordPool.length > 0) {
    for (let i = 0; i < 100; i++) {
      const w = wordPool[Math.floor(Math.random() * wordPool.length)].toLowerCase();
      if (turkishWords.size && !turkishWords.has(w)) continue;   // sohbetteki isimlerle başlama
      if (w.length >= 4 && /^[a-zğüşıöç]+$/.test(w) && w[w.length - 1] !== "ğ") return w;
    }
  }
  return fallback[Math.floor(Math.random() * fallback.length)];
}

/* =========================
   TAHMİN OYUNU
========================= */
const guessGames = new Map();

async function handleGuessGame(message, content) {
  const channelId = message.channelId;
  if (!guessGames.has(channelId)) return false;
  const game = guessGames.get(channelId);
  const guess = parseInt(content.trim());
  if (isNaN(guess)) return false;
  if (guess === game.number) {
    guessGames.delete(channelId);
    await message.reply(`doğru! sayı ${game.number} idi 🎉`);
  } else if (guess < game.number) {
    await message.reply("daha büyük");
  } else {
    await message.reply("daha küçük");
  }
  return true;
}

/* =========================
   ROBLOX
========================= */
async function getRobloxPresence() {
  if (!ROBLOX_COOKIE) return null;
  try {
    const r = await fetchWithTimeout(
      `https://presence.roblox.com/v1/presence/users`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: `.ROBLOSECURITY=${ROBLOX_COOKIE}`,
        },
        body: JSON.stringify({ userIds: [parseInt(ROBLOX_USER_ID)] }),
      },
      8000
    );
    if (!r.ok) return null;
    const data = await r.json();
    const p = data?.userPresences?.[0];
    if (!p) return null;
    return {
      online: p.userPresenceType > 0,
      inGame: p.userPresenceType === 2,
      inStudio: p.userPresenceType === 3,
      gameName: p.lastLocation || null,
    };
  } catch {
    return null;
  }
}

/* =========================
   DOĞUM GÜNÜ
========================= */
// roleMenus: { messageId: { guildId, channelId, title, roles: [{emoji, roleId, roleName}] } }
let roleMenus = {};
let roleMenuSaveTimer = null;
function saveRoleMenus() {
  if (roleMenuSaveTimer) clearTimeout(roleMenuSaveTimer);
  roleMenuSaveTimer = setTimeout(() => redisSet("roleMenus", roleMenus), 2000);
}

function buildRoleMenuContent(title, roles) {
  const lines = roles.map(r => `${r.emoji} : ${r.roleName}`);
  return `**Role Menu: ${title}**\nReact to give yourself a role.\n\n${lines.join('\n')}`;
}

// birthdays: { userId: { date: "GG-AA", name, guildId } }
let birthdays = {};
let birthdayLastRun = null; // artık kullanılmıyor, geriye dönük uyumluluk için tutuldu
// sentReminders: { "userId-YYYY": true } — yılda bir kez reminder için
// sentCelebrations: { "userId-YYYY": true } — yılda bir kez kutlama için
let sentReminders = {};
let sentCelebrations = {};

let birthdaySaveTimer = null;
function saveBirthdays() {
  if (birthdaySaveTimer) clearTimeout(birthdaySaveTimer);
  birthdaySaveTimer = setTimeout(() => {
    redisSet("birthdays", birthdays);
  }, 2000);
}

function pad2(n) { return String(n).padStart(2, "0"); }

// "12.05", "12/5", "12-05", "12 5" -> "12-05" (gün-ay), geçersizse null
function parseBirthday(str) {
  if (!str) return null;
  const m = str.trim().match(/^(\d{1,2})\s*[.\/\-\s]\s*(\d{1,2})$/);
  if (!m) return null;
  const day = parseInt(m[1], 10);
  const month = parseInt(m[2], 10);
  if (month < 1 || month > 12) return null;
  const daysInMonth = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (day < 1 || day > daysInMonth[month - 1]) return null;
  return `${pad2(day)}-${pad2(month)}`;
}

function formatBirthday(date) {
  const [d, mo] = date.split("-");
  return `${d}.${mo}`;
}

const TR_MONTHS = ["Ocak","Şubat","Mart","Nisan","Mayıs","Haziran","Temmuz","Ağustos","Eylül","Ekim","Kasım","Aralık"];
function formatBirthdayLong(date) {
  const [d, mo] = date.split("-");
  return `${parseInt(d, 10)} ${TR_MONTHS[parseInt(mo, 10) - 1]}`;
}

// Türkiye saatine göre gün-ay döndürür
function trDayMonth(offsetDays = 0) {
  const now = new Date();
  const tr = new Date(now.toLocaleString("en-US", { timeZone: "Europe/Istanbul" }));
  tr.setDate(tr.getDate() + offsetDays);
  return { key: `${pad2(tr.getDate())}-${pad2(tr.getMonth() + 1)}`, year: tr.getFullYear() };
}

// Bir guild için kutlama/sohbet kanalını döndürür (config -> system -> ilk uygun kanal)
async function findAnnounceChannel(guildId) {
  try {
    const guild = await client.guilds.fetch(guildId);
    const me = guild.members.me || (await guild.members.fetchMe());
    const configuredId = getSohbetChannelId(guildId);
    if (configuredId) {
      try {
        const ch = await guild.channels.fetch(configuredId);
        if (ch?.isTextBased?.() && ch.permissionsFor(me)?.has("SendMessages")) return ch;
      } catch {}
    }
    if (guild.systemChannel?.permissionsFor(me)?.has("SendMessages")) return guild.systemChannel;
    const channels = await guild.channels.fetch();
    for (const ch of channels.values()) {
      if (ch?.isTextBased?.() && ch.permissionsFor(me)?.has("SendMessages")) return ch;
    }
  } catch {}
  return null;
}

async function checkBirthdays() {
  if (Object.keys(birthdays).length === 0) return;

  const today = trDayMonth(0);
  const tomorrow = trDayMonth(1);
  console.log(`[BDAY] Kontrol: bugün=${today.key} yarın=${tomorrow.key}`);

  const entries = Object.entries(birthdays);

  // 1. Yarın doğum günü olanlar -> diğer kayıtlı kullanıcılara DM (yılda bir)
  const tomorrowPeople = entries.filter(([, b]) => b.date === tomorrow.key);
  for (const [uid, info] of tomorrowPeople) {
    const reminderKey = `${uid}-${tomorrow.year}`;
    if (sentReminders[reminderKey]) continue; // bu yıl zaten gönderildi
    sentReminders[reminderKey] = true;
    redisSet("bdaySent", { reminders: sentReminders, celebrations: sentCelebrations });
    const name = info.name || "birinin";
    console.log(`[BDAY] Yarın ${name} doğum günü, reminder gönderiliyor...`);
    for (const [otherId] of entries) {
      if (otherId === uid) continue;
      try {
        const user = await client.users.fetch(otherId);
        await user.send(`🎂 Yarın **${name}**'in doğum günü! Kutlamayı unutma 🎉`);
      } catch {}
      await sleep(500);
    }
  }

  // 2. Bugün doğum günü olanlar -> sohbet kanalına kutlama (yılda bir)
  const todayPeople = entries.filter(([, b]) => b.date === today.key);
  for (const [uid, info] of todayPeople) {
    const celebKey = `${uid}-${today.year}`;
    if (sentCelebrations[celebKey]) continue; // bu yıl zaten kutlandı
    sentCelebrations[celebKey] = true;
    redisSet("bdaySent", { reminders: sentReminders, celebrations: sentCelebrations });
    const channel = await findAnnounceChannel(info.guildId);
    if (channel) {
      try {
        await channel.send(`🎉🎂 İyi ki doğdun <@${uid}>! Mutlu yıllar! 🥳🎈`);
      } catch {}
    }
  }
}

/* =========================
   MÜZİK (yt-dlp)
========================= */
const musicQueues = new Map();

const YT_COOKIE_FILE = "/root/AecBot/yt-cookies.txt";
if (process.env.YOUTUBE_COOKIE) {
  try {
    let content = process.env.YOUTUBE_COOKIE.replace(/\\n/g, "\n");
    if (!content.includes("\n")) {
      const entries = content.split(/ (?=\.youtube\.com\t)/);
      content = "# Netscape HTTP Cookie File\n" + entries.join("\n");
    }
    fs.writeFileSync(YT_COOKIE_FILE, content);
  } catch {}
}
function ytdlpCookieArgs() {
  return fs.existsSync(YT_COOKIE_FILE) ? ["--cookies", YT_COOKIE_FILE] : [];
}

async function ytdlpGetInfo(url) {
  try {
    const r = await fetchWithTimeout(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`, {}, 5000
    );
    if (r.ok) { const d = await r.json(); return d.title || url; }
  } catch {}
  return url;
}

async function ytdlpSearch(query) {
  try {
    const results = await playdl.search(query, { source: { youtube: "video" }, limit: 1 });
    if (results.length > 0) return { title: results[0].title, url: results[0].url };
  } catch {}
  return new Promise((resolve, reject) => {
    const args = ["--no-playlist", "--print", "%(title)s", "--print", "%(webpage_url)s",
      "--no-warnings", "--extractor-args", "youtube:player_client=ios,web",
      "--socket-timeout", "10", ...ytdlpCookieArgs(), `ytsearch1:${query}`];
    const proc = spawn("yt-dlp", args);
    let stdout = "", stderr = "";
    proc.stdout.on("data", d => { stdout += d; });
    proc.stderr.on("data", d => { stderr += d; });
    proc.on("close", code => {
      if (code !== 0) return reject(new Error(stderr.slice(0, 200) || "yt-dlp hata: " + code));
      const lines = stdout.trim().split("\n");
      if (lines.length < 2) return reject(new Error("Sonuç bulunamadı"));
      resolve({ title: lines[0], url: lines[1] });
    });
    proc.on("error", reject);
    setTimeout(() => { proc.kill(); reject(new Error("timeout")); }, 20000);
  });
}

function ytdlpTempFile(url, cookieArgs) {
  const tmpFile = `/tmp/aecbot_${Date.now()}.webm`;
  return new Promise((resolve, reject) => {
    const ytdlp = spawn("yt-dlp", [
      "--js-runtimes", "node",
      "-f", "bestaudio[ext=webm]/bestaudio[ext=opus]/bestaudio",
      "--no-playlist",
      ...cookieArgs,
      "-o", tmpFile, url
    ]);
    let err = "";
    ytdlp.stderr.on("data", d => { err += d; });
    ytdlp.on("error", reject);
    const dlTimer = setTimeout(() => { ytdlp.kill(); reject(new Error("yt-dlp download timeout")); }, 120000);
    ytdlp.on("close", code => {
      clearTimeout(dlTimer);
      if (code !== 0) {
        fs.unlink(tmpFile, () => {});
        console.log("[yt-dlp]", err.slice(-300));
        return reject(new Error(err.slice(-200)));
      }
      const ffmpeg = spawn("ffmpeg", [
        "-i", tmpFile, "-vn", "-f", "s16le", "-ar", "48000", "-ac", "2",
        "-loglevel", "warning", "pipe:1"
      ]);
      let resolved = false;
      ffmpeg.stderr.on("data", d => console.log("[ffmpeg]", d.toString().slice(0, 150)));
      ffmpeg.on("error", e => { if (!resolved) { resolved = true; fs.unlink(tmpFile, () => {}); reject(e); } });
      ffmpeg.stdout.once("readable", () => {
        if (!resolved) {
          resolved = true;
          const resource = createAudioResource(ffmpeg.stdout, { inputType: StreamType.Raw });
          ffmpeg.on("close", () => fs.unlink(tmpFile, () => {}));
          resolve(resource);
        }
      });
      setTimeout(() => {
        if (!resolved) { resolved = true; ffmpeg.kill(); fs.unlink(tmpFile, () => {}); reject(new Error("ffmpeg timeout")); }
      }, 15000);
    });
  });
}

const INVIDIOUS_INSTANCES = [
  "https://invidious.privacyredirect.com",
  "https://invidious.nerdvpn.de",
  "https://yewtu.be",
  "https://invidious.slipfox.xyz",
  "https://inv.tux.pizza",
  "https://iv.datura.network",
];

const PIPED_INSTANCES = [
  "https://pipedapi.kavin.rocks",
  "https://pipedapi.adminforge.de",
  "https://pipedapi.tokhmi.xyz",
];

async function isAudioUrlValid(url) {
  try {
    const r = await fetchWithTimeout(url, { method: "HEAD" }, 1500);
    if (!r.ok) return false;
    const ct = r.headers.get("content-type") || "";
    return ct.includes("audio") || ct.includes("video") || ct.includes("octet");
  } catch {
    return false;
  }
}

// Tüm instance + itag kombinasyonlarını paralel dene, ilk çalışanı al
async function getInvidiousAudioUrl(videoId) {
  const itags = [251, 140];
  const attempts = [];
  for (const instance of INVIDIOUS_INSTANCES) {
    for (const itag of itags) {
      attempts.push((async () => {
        const url = `${instance}/latest_version?id=${videoId}&itag=${itag}&local=true`;
        const valid = await isAudioUrlValid(url);
        if (!valid) throw new Error("invalid");
        console.log(`[MÜZİK] Invidious stream: ${instance} itag=${itag}`);
        return url;
      })());
    }
  }
  try {
    return await Promise.any(attempts);
  } catch {
    console.log("[MÜZİK] Tüm Invidious instance'ları başarısız");
    return null;
  }
}

async function getPipedAudioUrl(videoId) {
  const attempts = PIPED_INSTANCES.map(async instance => {
    const r = await fetchWithTimeout(`${instance}/streams/${videoId}`, {}, 2500);
    if (!r.ok) throw new Error("not ok");
    const data = await r.json();
    if (data.error) throw new Error(data.error);
    const streams = (data.audioStreams || []).sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
    if (!streams.length) throw new Error("no streams");
    const audioUrl = streams[0].url;
    if (!audioUrl) throw new Error("no url");
    const valid = await isAudioUrlValid(audioUrl);
    if (!valid) throw new Error("url erişilemez");
    console.log(`[MÜZİK] Piped stream: ${instance}`);
    return audioUrl;
  });
  try {
    return await Promise.any(attempts);
  } catch {
    console.log("[MÜZİK] Tüm Piped instance'ları başarısız");
    return null;
  }
}

function ffmpegFromUrl(audioUrl) {
  return new Promise((resolve, reject) => {
    const ffmpeg = spawn("ffmpeg", [
      "-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "5",
      "-i", audioUrl,
      "-vn", "-f", "s16le", "-ar", "48000", "-ac", "2",
      "-loglevel", "warning", "pipe:1"
    ]);
    let resolved = false;
    let stderrBuf = "";
    ffmpeg.stderr.on("data", d => {
      const s = d.toString();
      stderrBuf += s;
      console.log("[ffmpeg-inv]", s.slice(0, 150));
    });
    ffmpeg.on("error", err => { if (!resolved) { resolved = true; reject(err); } });
    ffmpeg.on("close", code => {
      if (!resolved) {
        resolved = true;
        reject(new Error(`ffmpeg erken çıktı (kod ${code}): ${stderrBuf.slice(0, 120)}`));
      }
    });
    ffmpeg.stdout.once("readable", () => {
      if (!resolved) {
        // Çok hızlı kapanma varsa yakında close eventi gelecek, küçük bekleme
        setTimeout(() => {
          if (!resolved) { resolved = true; resolve(createAudioResource(ffmpeg.stdout, { inputType: StreamType.Raw })); }
        }, 200);
      }
    });
    const timer = setTimeout(() => {
      if (!resolved) { resolved = true; ffmpeg.kill(); reject(new Error("ffmpeg 30s timeout")); }
    }, 30000);
    ffmpeg.stdout.on("close", () => clearTimeout(timer));
  });
}

async function soundcloudStream(query) {
  // play-dl ile SoundCloud'da ara ve direkt stream et (yt-dlp gerektirmez)
  const results = await playdl.search(query, { source: { soundcloud: "tracks" }, limit: 1 });
  if (!results || !results[0]) throw new Error("SoundCloud'da bulunamadı");
  const scUrl = results[0].url;
  console.log("[MÜZİK] SoundCloud:", results[0].name);
  const stream = await playdl.stream(scUrl);
  return createAudioResource(stream.stream, { inputType: stream.type });
}

async function ytdlpCreateResource(url, title) {
  const ytVidMatch = url.match(/(?:youtu\.be\/|[?&]v=)([a-zA-Z0-9_-]{11})/);
  if (ytVidMatch) {
    const videoId = ytVidMatch[1];
    // 1. Invidious proxy
    try {
      const audioUrl = await getInvidiousAudioUrl(videoId);
      if (audioUrl) return await ffmpegFromUrl(audioUrl);
    } catch (e) {
      console.log("[MÜZİK] Invidious stream başarısız:", e.message?.slice(0, 80));
    }
    // 2. Piped.video proxy
    try {
      const audioUrl = await getPipedAudioUrl(videoId);
      if (audioUrl) return await ffmpegFromUrl(audioUrl);
    } catch (e) {
      console.log("[MÜZİK] Piped stream başarısız:", e.message?.slice(0, 80));
    }
  }
  // 3. yt-dlp temp dosya → ffmpeg
  const cookieArgs = ytdlpCookieArgs();
  try {
    return await ytdlpTempFile(url, cookieArgs);
  } catch (e) {
    console.log("[MÜZİK] yt-dlp başarısız:", e.message?.slice(0, 80));
    if (cookieArgs.length > 0) {
      try {
        return await ytdlpTempFile(url, []);
      } catch (e2) {
        console.log("[MÜZİK] yt-dlp cookie'siz de başarısız:", e2.message?.slice(0, 80));
      }
    }
  }
  // 4. Son çare: SoundCloud
  const scQuery = title || url;
  console.log("[MÜZİK] SoundCloud fallback:", scQuery.slice(0, 60));
  return await soundcloudStream(scQuery);
}

async function playNext(guildId) {
  const state = musicQueues.get(guildId);
  if (!state) return;
  if (state.queue.length === 0) {
    state.current = null;
    // Hemen çıkma — 3 dakika bekle, yeni şarkı gelmezse ayrıl
    if (state.idleTimer) clearTimeout(state.idleTimer);
    state.idleTimer = setTimeout(() => {
      const s = musicQueues.get(guildId);
      if (s && s.queue.length === 0 && !s.current) {
        try { s.connection.destroy(); } catch {}
        musicQueues.delete(guildId);
      }
    }, 3 * 60 * 1000);
    return;
  }
  if (state.idleTimer) { clearTimeout(state.idleTimer); state.idleTimer = null; }
  const song = state.queue.shift();
  state.current = song;
  try {
    const resource = await ytdlpCreateResource(song.url, song.title);
    state.player.play(resource);
    if (state.textChannel) await state.textChannel.send(`▶️ Şimdi çalıyor: **${song.title}**`);
  } catch (e) {
    console.error("[MÜZİK] playNext hatası:", e.message?.slice(0, 200));
    if (state.textChannel) await state.textChannel.send("❌ Çalarken hata oluştu, atlanıyor...");
    playNext(guildId);
  }
}

/* =========================
   SLASH KOMUT TANIMLARI
========================= */
const SLASH_COMMANDS = [
  { name: 'çal', description: 'Bir şarkı çal', options: [{ name: 'şarkı', description: 'Şarkı adı, YouTube veya Spotify linki', type: ApplicationCommandOptionType.String, required: true }] },
  { name: 'dur', description: 'Müziği duraklat' },
  { name: 'devam', description: 'Müziği devam ettir' },
  { name: 'atla', description: 'Mevcut şarkıyı atla' },
  { name: 'kuyruk', description: 'Müzik kuyruğunu göster' },
  { name: 'çık', description: 'Ses kanalından çık' },
  { name: 'tahmin', description: 'Sayı tahmin oyunu başlat' },
  { name: 'kelime', description: 'Kelime oyunu başlat' },
  { name: 'kelimeson', description: 'Kelime oyununu bitir' },
  { name: 'kasalar', description: 'CS2 kasalarını listele' },
  { name: 'kasa', description: 'CS2 kasası aç', options: [{ name: 'tip', description: 'Kasa türü', type: ApplicationCommandOptionType.String, required: true, choices: [
    { name: 'Recoil Case', value: 'recoil' }, { name: 'Revolution Case', value: 'revolution' },
    { name: 'Kilowatt Case', value: 'kilowatt' }, { name: 'Gamma 2 Case', value: 'gamma2' },
    { name: 'Dreams & Nightmares', value: 'dreams' }, { name: 'Chroma 2 Case', value: 'chroma' },
    { name: 'Cobblestone Package', value: 'cobblestone' }
  ]}]},
  { name: 'envanter', description: 'CS2 envanterini gör', options: [{ name: 'kişi', description: 'Kullanıcı (boş = kendin)', type: ApplicationCommandOptionType.User, required: false }] },
  { name: 'takas', description: 'Başka bir kullanıcıyla item takası yap', options: [
    { name: 'kişi', description: 'Takas yapılacak kişi', type: ApplicationCommandOptionType.User, required: true },
    { name: 'ver', description: 'Kendi envanter numaranı ver (0 = sadece ver, takas alma)', type: ApplicationCommandOptionType.Integer, required: true, minValue: 0 },
    { name: 'al', description: 'Karşının envanter numarası (0 = sadece ver, karşılık alma)', type: ApplicationCommandOptionType.Integer, required: false, minValue: 1 },
  ]},
  { name: 'hafıza', description: 'Eski bir mesajı hatırla' },
  { name: 'gökhan', description: "Gökhan Roblox'ta mı?" },
  { name: 'roblox', description: 'Roblox oyun durumu' },
  {
    name: 'doğumgünü',
    description: 'Doğum günü işlemleri',
    options: [
      {
        name: 'ekle',
        description: 'Doğum günü kaydet',
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          { name: 'tarih', description: 'Gün.Ay (örn: 12.05)', type: ApplicationCommandOptionType.String, required: true },
          { name: 'kişi', description: 'Kimin doğum günü (boş = kendin)', type: ApplicationCommandOptionType.User, required: false },
        ],
      },
      {
        name: 'sil',
        description: 'Doğum günü kaldır',
        type: ApplicationCommandOptionType.Subcommand,
        options: [{ name: 'kişi', description: 'Kimin (boş = kendin)', type: ApplicationCommandOptionType.User, required: false }],
      },
      { name: 'liste', description: 'Kayıtlı doğum günleri', type: ApplicationCommandOptionType.Subcommand },
    ],
  },
  {
    name: 'ayar',
    description: 'Sunucu kanal ayarları (yönetici)',
    options: [
      {
        name: 'sohbet',
        description: 'Kutlama/sohbet kanalını ayarla',
        type: ApplicationCommandOptionType.Subcommand,
        options: [{ name: 'kanal', description: 'Kanal', type: ApplicationCommandOptionType.Channel, required: true, channelTypes: [ChannelType.GuildText] }],
      },
      {
        name: 'seed',
        description: 'Öğrenme (seed) kanalını ayarla',
        type: ApplicationCommandOptionType.Subcommand,
        options: [{ name: 'kanal', description: 'Kanal', type: ApplicationCommandOptionType.Channel, required: true, channelTypes: [ChannelType.GuildText] }],
      },
      { name: 'göster', description: 'Mevcut ayarları göster', type: ApplicationCommandOptionType.Subcommand },
    ],
  },
  {
    name: 'roller',
    description: 'Rol menüsü sistemi (yönetici)',
    defaultMemberPermissions: String(PermissionFlagsBits.ManageGuild),
    options: [
      {
        name: 'oluştur',
        description: 'Yeni rol menüsü oluştur',
        type: ApplicationCommandOptionType.Subcommand,
        options: [{ name: 'başlık', description: 'Menü başlığı (örn: roller)', type: ApplicationCommandOptionType.String, required: true }],
      },
      {
        name: 'ekle',
        description: 'Rol menüsüne emoji-rol çifti ekle',
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          { name: 'mesaj', description: 'Rol menüsü mesaj ID', type: ApplicationCommandOptionType.String, required: true },
          { name: 'emoji', description: 'Emoji (Unicode veya sunucu emojisi)', type: ApplicationCommandOptionType.String, required: true },
          { name: 'rol', description: 'Verilecek rol', type: ApplicationCommandOptionType.Role, required: true },
        ],
      },
      {
        name: 'çıkar',
        description: 'Rol menüsünden emoji-rol çiftini kaldır',
        type: ApplicationCommandOptionType.Subcommand,
        options: [
          { name: 'mesaj', description: 'Rol menüsü mesaj ID', type: ApplicationCommandOptionType.String, required: true },
          { name: 'emoji', description: 'Kaldırılacak emoji', type: ApplicationCommandOptionType.String, required: true },
        ],
      },
      {
        name: 'sil',
        description: 'Rol menüsünü tamamen sil',
        type: ApplicationCommandOptionType.Subcommand,
        options: [{ name: 'mesaj', description: 'Rol menüsü mesaj ID', type: ApplicationCommandOptionType.String, required: true }],
      },
    ],
  },
  { name: 'çark', description: 'Çark çevir ve rastgele seç', options: [
    { name: 'seçenekler', description: 'Virgülle ayır: Pizza, Burger, Sushi', type: ApplicationCommandOptionType.String, required: true },
  ]},
  { name: 'seed-yenile', description: 'Seed kanallarını sıfırdan tara ve Markov modelini yenile (yönetici)', defaultMemberPermissions: String(PermissionFlagsBits.ManageGuild) },
  { name: 'yardım', description: 'Komut listesi' },
];

/* =========================
   SEED FONKSIYONU
========================= */
const COMBINE_GAP_MS = 5 * 60 * 1000;

async function runSeed() {
  if (seedState.running) return;
  try {
    const rawMessages = [];
    memory.length = 0;
    memorySet.clear();
    seedState.running = true;
    seedState.done = false;
    seedState.error = null;
    seedState.collected = 0;
    seedState.fetchCount = 0;
    seedState.startedAt = Date.now();
    const cutoff = Date.now() - SEED_DAYS * 24 * 60 * 60 * 1000;

    const channelNames = [];
    for (const channelId of seedChannelIds) {
      let channel;
      try { channel = await client.channels.fetch(channelId); } catch { continue; }
      if (!channel?.isTextBased()) continue;
      channelNames.push(channel.name);
      console.log(`[SEED] ${channel.name} kanalından mesajlar yükleniyor...`);

      let seedPending = null;
      function flushSeedPending() {
        if (!seedPending) return;
        const { username, text } = seedPending;
        if (!containsReligiousAbuse(text)) {
          rawMessages.push(text);
          const entry = `${username}: ${text}`;
          if (!memorySet.has(normalizeText(entry))) {
            memory.push(entry);
            memorySet.add(normalizeText(entry));
          }
        }
        seedPending = null;
      }

      let lastId = null;
      let fetched = 0;
      while (fetched < SEED_MAX) {
        const opts = { limit: 100 };
        if (lastId) opts.before = lastId;
        let msgs;
        try { msgs = await channel.messages.fetch(opts); } catch (e) { seedState.error = e.message; break; }
        if (msgs.size === 0) break;
        let tooOld = false;
        for (const m of msgs.values()) {
          if (m.createdTimestamp < cutoff) { tooOld = true; flushSeedPending(); break; }
          if (m.author.bot || !m.content || m.content.length > MAX_WORDS_PER_MESSAGE * 8) { flushSeedPending(); continue; }
          const txt = m.content.trim();
          if (!txt) continue;
          if (seedPending && seedPending.authorId === m.author.id && (seedPending.timestamp - m.createdTimestamp) < COMBINE_GAP_MS) {
            seedPending.text = txt + " " + seedPending.text;
            seedPending.timestamp = m.createdTimestamp;
          } else {
            flushSeedPending();
            seedPending = { authorId: m.author.id, username: m.author.username, timestamp: m.createdTimestamp, text: txt };
          }
        }
        fetched += msgs.size;
        seedState.collected = rawMessages.length;
        seedState.fetchCount = fetched;
        seedState.lastUpdateAt = Date.now();
        lastId = msgs.last()?.id;
        if (tooOld) break;
        await sleep(120);
      }
      flushSeedPending();
    }

    seedState.channelName = channelNames.join(", ");
    buildMarkov(rawMessages);
    if (memory.length > MAX_MEMORY_MESSAGES) memory.splice(0, memory.length - MAX_MEMORY_MESSAGES);
    saveSeedMemory();
    seedState.running = false;
    seedState.done = true;
    console.log(`[SEED] Tamamlandı: ${rawMessages.length} mesaj, ${memory.length} hafıza`);
  } catch (e) {
    seedState.running = false;
    seedState.error = e.message;
    console.error("[SEED] Hata:", e.message);
  }
}

/* =========================
   DİSCORD
========================= */
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.DirectMessages,
    GatewayIntentBits.GuildMessageReactions,
    GatewayIntentBits.GuildVoiceStates,
  ],
  partials: [Partials.Channel, Partials.Message, Partials.Reaction],
});


client.once("ready", async () => {
  console.log(`[BOT] ${client.user.tag} hazır`);

  await client.application.commands.set(SLASH_COMMANDS);
  console.log('[BOT] Slash komutları kaydedildi');

  // SoundCloud client_id otomatik al
  try {
    const scId = await playdl.getFreeClientID();
    playdl.setToken({ soundcloud: { client_id: scId } });
    console.log('[BOT] SoundCloud client_id alındı');
  } catch (e) {
    console.log('[BOT] SoundCloud client_id alınamadı:', e.message?.slice(0, 60));
  }

  // Doğum günü kontrolü (her saat başı; içeride günde 1 kez çalışır)
  setInterval(checkBirthdays, 60 * 60 * 1000);
  setTimeout(checkBirthdays, 10 * 1000);

  const [savedInventory, savedBirthdays, savedBdayRun, savedGuildConfig, savedSeed, savedRoleMenus, savedBdaySent] = await Promise.all([
    redisGet("inventory"),
    redisGet("birthdays"),
    redisGet("birthdayLastRun"),
    redisGet("guildConfig"),
    redisGet("seedMemory"),
    redisGet("roleMenus"),
    redisGet("bdaySent"),
  ]);
  if (savedGuildConfig) {
    guildConfig = savedGuildConfig;
    rebuildSeedChannelIds();
    console.log(`[AYAR] ${Object.keys(guildConfig).length} sunucu ayarı yüklendi`);
  }
  if (savedBirthdays) {
    birthdays = savedBirthdays;
    console.log(`[DOĞUMGÜNÜ] ${Object.keys(birthdays).length} kayıt yüklendi`);
  }
  if (savedBdayRun) birthdayLastRun = savedBdayRun;
  if (savedBdaySent) {
    sentReminders = savedBdaySent.reminders || {};
    sentCelebrations = savedBdaySent.celebrations || {};
    console.log(`[DOĞUMGÜNÜ] ${Object.keys(sentReminders).length} reminder, ${Object.keys(sentCelebrations).length} kutlama kaydı yüklendi`);
  }
  if (savedRoleMenus) {
    roleMenus = savedRoleMenus;
    console.log(`[ROLLER] ${Object.keys(roleMenus).length} rol menüsü yüklendi`);
  }
  if (savedInventory) {
    inventory = savedInventory;
    console.log(`[ENVANTER] Redis'ten yüklendi`);
  }

  // Seed Redis cache'inde varsa Discord'dan çekme, hızlı başlat
  if (savedSeed && Array.isArray(savedSeed) && savedSeed.length > 0) {
    const rawMessages = [];
    for (const entry of savedSeed) {
      if (!memorySet.has(normalizeText(entry))) {
        memory.push(entry);
        memorySet.add(normalizeText(entry));
      }
      const idx = entry.indexOf(": ");
      rawMessages.push(idx >= 0 ? entry.slice(idx + 2) : entry);
    }
    buildMarkov(rawMessages);
    seedState.running = false;
    seedState.done = true;
    console.log(`[SEED] Redis cache'inden yüklendi: ${memory.length} mesaj (Discord taraması atlandı)`);
  } else {
    runSeed();
  }
});

/* =========================
   HTTP SUNUCU
========================= */
http.createServer((req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const key = url.searchParams.get("key");

  if (url.pathname === "/health") {
    res.writeHead(200);
    res.end("ok");
    return;
  }

  if (CMD_KEY && key !== CMD_KEY) {
    res.writeHead(401);
    res.end("unauthorized");
    return;
  }

  if (url.pathname === "/status") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      uptime: Math.floor(process.uptime()),
      memoryEntries: memory.length,
      markovTrigrams: markovChain.size,
      wordPoolSize: wordPool.length,
      seed: seedState,
    }));
    return;
  }

  res.writeHead(404);
  res.end("not found");
}).listen(PORT, () => console.log(`[HTTP] Port ${PORT}`));

/* =========================
   INTERACTION HANDLER
========================= */
client.on('interactionCreate', async (interaction) => {
  // Takas butonları
  if (interaction.isButton() && (interaction.customId.startsWith('takas_accept_') || interaction.customId.startsWith('takas_decline_'))) {
    const tradeId = parseInt(interaction.customId.split('_')[2]);
    const trade = pendingTrades.get(tradeId);
    if (!trade) { await interaction.reply({ content: 'Bu takas teklifi süresi dolmuş veya geçersiz.', flags: 64 }); return; }
    if (interaction.user.id !== trade.targetId) { await interaction.reply({ content: 'Bu teklif sana ait değil.', flags: 64 }); return; }

    clearTimeout(trade.timeout);
    pendingTrades.delete(tradeId);

    const senderInv = inventory[trade.senderId];
    const targetInv = inventory[trade.targetId];

    if (interaction.customId.startsWith('takas_decline_')) {
      await interaction.update({ content: `❌ **Takas reddedildi.**`, components: [] });
      return;
    }

    // Kabul — itemi doğrula ve takas et
    if (!senderInv || !senderInv.items[trade.senderIdx]) {
      await interaction.update({ content: '❌ Teklif eden kullanıcının itemi artık mevcut değil.', components: [] }); return;
    }
    if (trade.targetIdx !== null && (!targetInv || !targetInv.items[trade.targetIdx])) {
      await interaction.update({ content: '❌ Senin iteminiz artık mevcut değil.', components: [] }); return;
    }

    const senderItem = senderInv.items[trade.senderIdx];
    if (trade.targetIdx !== null) {
      const targetItem = targetInv.items[trade.targetIdx];
      senderInv.items.splice(trade.senderIdx, 1);
      targetInv.items.splice(trade.targetIdx, 1);
      if (!inventory[trade.targetId]) inventory[trade.targetId] = { username: interaction.user.username, items: [] };
      if (!inventory[trade.senderId]) inventory[trade.senderId] = { username: trade.senderName, items: [] };
      inventory[trade.targetId].items.push(senderItem);
      inventory[trade.senderId].items.push(targetItem);
      saveInventory();
      await interaction.update({ content: `✅ **Takas tamamlandı!**\n<@${trade.senderId}> → **${senderItem.name}** ↔ <@${trade.targetId}> → **${targetItem.name}**`, components: [], allowedMentions: { parse: [] } });
    } else {
      // Karşılıksız transfer (hediye)
      senderInv.items.splice(trade.senderIdx, 1);
      if (!inventory[trade.targetId]) inventory[trade.targetId] = { username: interaction.user.username, items: [] };
      inventory[trade.targetId].items.push(senderItem);
      saveInventory();
      await interaction.update({ content: `✅ **Transfer tamamlandı!**\n<@${trade.senderId}> → <@${trade.targetId}>: **${senderItem.name}**`, components: [], allowedMentions: { parse: [] } });
    }
    return;
  }

  if (!interaction.isChatInputCommand()) return;
  const cmd = interaction.commandName;

  // === MÜZİK ===
  if (cmd === 'çal') {
    const voiceChannel = interaction.member?.voice?.channel;
    if (!voiceChannel) { await interaction.reply({ content: 'Önce bir ses kanalına gir!', flags: 64 }); return; }
    let query = interaction.options.getString('şarkı');
    const ytVidMatch = query.match(/(?:youtu\.be\/|[?&]v=)([a-zA-Z0-9_-]{11})/);
    if (ytVidMatch && query.includes('list=')) query = `https://www.youtube.com/watch?v=${ytVidMatch[1]}`;
    await interaction.deferReply();
    let song;
    try {
      const urlType = await playdl.validate(query).catch(() => null);
      if (urlType === 'yt_video' || (ytVidMatch && (urlType === 'yt_playlist' || !urlType))) {
        const videoUrl = ytVidMatch ? `https://www.youtube.com/watch?v=${ytVidMatch[1]}` : query;
        const title = await ytdlpGetInfo(videoUrl);
        song = { url: videoUrl, title: title || videoUrl };
      } else if (urlType === 'sp_track') {
        const spData = await playdl.spotify(query);
        const searchQ = `${spData.name} ${spData.artists?.[0]?.name || ''}`.trim();
        const result = await ytdlpSearch(searchQ);
        song = { url: result.url, title: `${spData.name}${spData.artists?.[0]?.name ? ' - ' + spData.artists[0].name : ''}` };
      } else {
        song = await ytdlpSearch(query);
      }
    } catch (e) {
      await interaction.editReply(`❌ Şarkı bulunamadı: ${e.message?.slice(0, 100)}`);
      return;
    }
    if (!musicQueues.has(interaction.guildId)) {
      const connection = joinVoiceChannel({
        channelId: voiceChannel.id,
        guildId: interaction.guildId,
        adapterCreator: interaction.guild.voiceAdapterCreator,
      });
      const ap = createAudioPlayer();
      connection.subscribe(ap);
      ap.on(AudioPlayerStatus.Idle, () => playNext(interaction.guildId));
      musicQueues.set(interaction.guildId, { connection, player: ap, queue: [], current: null, textChannel: interaction.channel });
    }
    const state = musicQueues.get(interaction.guildId);
    state.queue.push(song);
    if (!state.current) {
      await interaction.editReply(`▶️ Yükleniyor: **${song.title}**`);
      playNext(interaction.guildId);
    } else {
      await interaction.editReply(`➕ Kuyruğa eklendi: **${song.title}**`);
    }
    return;
  }

  if (cmd === 'dur') {
    const state = musicQueues.get(interaction.guildId);
    if (!state?.current) { await interaction.reply('Şu an çalan bir şey yok.'); return; }
    state.player.pause();
    await interaction.reply('⏸️ Duraklatıldı.');
    return;
  }

  if (cmd === 'devam') {
    const state = musicQueues.get(interaction.guildId);
    if (!state) { await interaction.reply('Şu an çalan bir şey yok.'); return; }
    state.player.unpause();
    await interaction.reply('▶️ Devam ediyor.');
    return;
  }

  if (cmd === 'atla') {
    const state = musicQueues.get(interaction.guildId);
    if (!state?.current) { await interaction.reply('Atlanacak bir şey yok.'); return; }
    state.player.stop();
    await interaction.reply('⏭️ Atlandı.');
    return;
  }

  if (cmd === 'kuyruk') {
    const state = musicQueues.get(interaction.guildId);
    if (!state?.current) { await interaction.reply('Kuyruk boş.'); return; }
    const lines = [`▶️ **${state.current.title}** (çalıyor)`];
    state.queue.forEach((s, i) => lines.push(`${i + 1}. ${s.title}`));
    await interaction.reply(lines.slice(0, 20).join('\n'));
    return;
  }

  if (cmd === 'çık') {
    const state = musicQueues.get(interaction.guildId);
    if (!state) { await interaction.reply('Ses kanalında değilim.'); return; }
    state.queue = [];
    state.player.stop();
    try { state.connection.destroy(); } catch {}
    musicQueues.delete(interaction.guildId);
    await interaction.reply('👋 Ses kanalından çıkıldı.');
    return;
  }


  if (cmd === 'tahmin') {
    const num = Math.floor(Math.random() * 100) + 1;
    guessGames.set(interaction.channelId, { number: num });
    await interaction.reply('1 ile 100 arasında bir sayı tuttum. Beni mention yaparak tahmin et!');
    return;
  }

  if (cmd === 'kelime') {
    const word = getStartWord();
    wordGames.set(interaction.channelId, { lastWord: word, requiredLetter: wordLastLetter(word), usedWords: new Set([word]), lastPlayerId: null });
    await interaction.reply(`kelime oyunu başladı! **${word}** — sıradaki kelime **'${wordLastLetter(word)}'** ile başlamalı`);
    return;
  }

  if (cmd === 'kelimeson') {
    if (wordGames.has(interaction.channelId)) wordGames.delete(interaction.channelId);
    await interaction.reply('kelime oyunu bitti');
    return;
  }

  // === CS2 ===
  if (cmd === 'kasalar') {
    const lines = Object.entries(CASES).map(([key, c]) => `**${c.name}** — \`/kasa ${key}\``);
    await interaction.reply(`**CS2 Kasaları:**\n${lines.join('\n')}`);
    return;
  }

  if (cmd === 'kasa') {
    const key = interaction.options.getString('tip');
    const caseData = CASES[key];
    if (!caseData) { await interaction.reply('Bilinmeyen kasa.'); return; }
    await interaction.deferReply();

    // Bu kasa ilk kez açılıyorsa görselleri indir; sonrakiler cache'ten gelir
    try { await preloadCaseImages(caseData); }
    catch (e) { console.log('[KASA] görsel ön-yükleme hatası:', e.message); }

    const rarity = rollRarity(caseData);
    const skinPool = caseData.skins[rarity];
    const skin = skinPool[Math.floor(Math.random() * skinPool.length)];
    const condition = rollCondition();
    const isStatTrak = canBeStatTrak(caseData, skin) && Math.random() < 0.1;
    const stPrefix = isStatTrak ? 'StatTrak™ ' : '';
    const fullName = `${stPrefix}${skin} (${condition.short})`;
    const info = RARITY_INFO[rarity];

    addToInventory(interaction.user.id, interaction.user.username, { name: fullName, rarity, case: caseData.name, date: new Date().toISOString() });

    const stNote = isStatTrak ? ' ✨ *StatTrak™*' : '';
    const caption = `🎁 **${caseData.name}** açıldı!\n\n${info.color} **${info.label}**\n🔫 **${fullName}**${stNote}\n\n📦 Envantere eklendi — \`/envanter\``;

    try {
      const gif = await generateCaseGif(caseData, skin, rarity);
      const att = new AttachmentBuilder(gif, { name: 'kasa.gif' });
      await interaction.editReply({ content: `🎁 **${caseData.name}** açılıyor...`, files: [att] });
      // Sonucu şerit durunca yaz; pay, GIF'in kullanıcıda yüklenme süresi için.
      // Sadece metin düzenlendiği için GIF mesajda kalır.
      await new Promise(r => setTimeout(r, CASE_SPIN_MS + (rarity === 'knife' ? CASE_REVEAL_MS : 0) + 1500));
    } catch (err) {
      console.error('[KASA GIF]', err);
    }
    await interaction.editReply({ content: caption })
      .catch(e => console.log('[KASA] sonuç yazılamadı:', e.message));   // mesaj silinmiş olabilir
    return;
  }

  if (cmd === 'envanter') {
    await interaction.deferReply();
    const targetUser = interaction.options.getUser('kişi') || interaction.user;
    const targetId = targetUser.id;
    const targetName = targetUser.username;
    const inv = inventory[targetId];
    if (!inv || inv.items.length === 0) {
      await interaction.editReply(targetId === interaction.user.id ? 'envanterin boş! kasa açarak nadir skinler kazanabilirsin.' : `**${targetName}** kullanıcısının envanteri boş.`);
      return;
    }
    const rarityOrder = ['knife','covert','classified','restricted','milspec','industrial','consumer'];
    const sorted = [...inv.items].sort((a, b) => rarityOrder.indexOf(a.rarity) - rarityOrder.indexOf(b.rarity));
    const lines = sorted.map((item, i) => `${i + 1}. ${RARITY_INFO[item.rarity]?.color || ''} ${item.name}`);
    const chunks = [];
    let chunk = [];
    for (const line of lines) {
      chunk.push(line);
      if (chunk.length === 15) { chunks.push(chunk.join('\n')); chunk = []; }
    }
    if (chunk.length) chunks.push(chunk.join('\n'));
    await interaction.editReply(`**${targetName}** envanteri (${sorted.length} item):\n${chunks[0]}`);
    for (let i = 1; i < chunks.length; i++) await interaction.followUp(chunks[i]);
    return;
  }


  if (cmd === 'takas') {
    const targetUser = interaction.options.getUser('kişi');
    const verNum = interaction.options.getInteger('ver');
    const alNum = interaction.options.getInteger('al') ?? null;

    if (targetUser.id === interaction.user.id) { await interaction.reply({ content: 'Kendine takas yapamazsın.', flags: 64 }); return; }
    if (targetUser.bot) { await interaction.reply({ content: 'Botlara takas yapamazsın.', flags: 64 }); return; }

    const senderInv = inventory[interaction.user.id];
    if (verNum > 0 && (!senderInv || senderInv.items.length === 0)) { await interaction.reply({ content: 'Envanterin boş.', flags: 64 }); return; }

    const rarityOrder = ['knife','covert','classified','restricted','milspec','industrial','consumer'];
    let senderSorted = [], targetSorted = [];
    if (verNum > 0) {
      senderSorted = [...(senderInv?.items || [])].map((item, origIdx) => ({ item, origIdx }))
        .sort((a, b) => rarityOrder.indexOf(a.item.rarity) - rarityOrder.indexOf(b.item.rarity));
      if (verNum > senderSorted.length) { await interaction.reply({ content: `Geçersiz numara. Envanterin ${senderSorted.length} item içeriyor.`, flags: 64 }); return; }
    }

    let targetOrigIdx = null;
    let targetItemDisplay = '_Karşılıksız transfer_';
    if (alNum !== null) {
      const targetInv = inventory[targetUser.id];
      if (!targetInv || targetInv.items.length === 0) { await interaction.reply({ content: `**${targetUser.username}** kullanıcısının envanteri boş.`, flags: 64 }); return; }
      targetSorted = [...targetInv.items].map((item, origIdx) => ({ item, origIdx }))
        .sort((a, b) => rarityOrder.indexOf(a.item.rarity) - rarityOrder.indexOf(b.item.rarity));
      if (alNum > targetSorted.length) { await interaction.reply({ content: `Geçersiz numara. **${targetUser.username}** kullanıcısının envanterinde ${targetSorted.length} item var.`, flags: 64 }); return; }
      targetOrigIdx = targetSorted[alNum - 1].origIdx;
      const ti = targetSorted[alNum - 1].item;
      const tiInfo = RARITY_INFO[ti.rarity] || RARITY_INFO.milspec;
      targetItemDisplay = `${tiInfo.color} **${ti.name}**`;
    }

    const senderOrigIdx = verNum > 0 ? senderSorted[verNum - 1].origIdx : null;
    let senderItemDisplay = '_Karşılıksız transfer_';
    if (verNum > 0) {
      const si = senderSorted[verNum - 1].item;
      const siInfo = RARITY_INFO[si.rarity] || RARITY_INFO.milspec;
      senderItemDisplay = `${siInfo.color} **${si.name}**`;
    }

    const tradeId = ++tradeIdCounter;
    const timeout = setTimeout(async () => {
      if (pendingTrades.has(tradeId)) {
        pendingTrades.delete(tradeId);
        try {
          const ch = interaction.channel;
          const msg = await ch.messages.fetch(pendingTrades.get(tradeId)?.msgId).catch(() => null);
          if (msg) await msg.edit({ content: '⏰ Takas teklifi süresi doldu.', components: [] });
        } catch {}
      }
    }, 60000);

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`takas_accept_${tradeId}`).setLabel('✅ Kabul').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`takas_decline_${tradeId}`).setLabel('❌ Reddet').setStyle(ButtonStyle.Danger),
    );

    const content = [
      `**Takas Teklifi** — <@${targetUser.id}>, kabul ediyor musun? *(60 sn)*`,
      ``,
      `<@${interaction.user.id}> veriyor: ${senderItemDisplay}`,
      `<@${targetUser.id}> veriyor: ${targetItemDisplay}`,
    ].join('\n');

    const msg = await interaction.reply({ content, components: [row], fetchReply: true, allowedMentions: { users: [targetUser.id] } });
    pendingTrades.set(tradeId, {
      senderId: interaction.user.id,
      senderName: interaction.user.username,
      targetId: targetUser.id,
      senderIdx: senderOrigIdx,
      targetIdx: targetOrigIdx,
      msgId: msg.id,
      timeout,
    });
    return;
  }

  // === DİĞER ===

  if (cmd === 'hafıza') {
    const usable = memory.filter(m => m.includes(': ') && m.length > 15 && m.length < 200);
    if (usable.length === 0) { await interaction.reply('henüz hafızam boş'); return; }
    const entry = usable[Math.floor(Math.random() * usable.length)];
    const colon = entry.indexOf(': ');
    const who = entry.slice(0, colon);
    const said = entry.slice(colon + 2);
    await interaction.reply(`bir zamanlar **${who}** şöyle demişti:\n> ${said}`);
    return;
  }

  if (cmd === 'gökhan') {
    await interaction.deferReply();
    const presence = await getRobloxPresence();
    if (!presence) { await interaction.editReply('Roblox durumu çekemedim.'); return; }
    if (!presence.online) { await interaction.editReply('offline.'); return; }
    if (presence.inGame) await interaction.editReply(`Gökhan yine Robloxta aq.\nOyun: ${presence.gameName || 'bilinmiyor'}`);
    else await interaction.editReply('Gökhan Studio\'da nabıyon aq.');
    return;
  }

  if (cmd === 'roblox') {
    await interaction.deferReply();
    const presence = await getRobloxPresence();
    if (!presence) { await interaction.editReply('bilgi alınamadı'); return; }
    if (!presence.online) { await interaction.editReply('şu an çevrimdışı'); return; }
    if (presence.inGame) await interaction.editReply(`oyunda: **${presence.gameName || 'bilinmiyor'}**`);
    else await interaction.editReply('çevrimiçi ama oyunda değil');
    return;
  }

  if (cmd === 'doğumgünü') {
    const sub = interaction.options.getSubcommand();
    if (sub === 'ekle') {
      const raw = interaction.options.getString('tarih');
      const date = parseBirthday(raw);
      if (!date) { await interaction.reply({ content: 'Geçersiz tarih. Örnek: `12.05`', flags: 64 }); return; }
      const target = interaction.options.getUser('kişi') || interaction.user;
      birthdays[target.id] = {
        date,
        name: target.username,
        guildId: interaction.guildId,
      };
      saveBirthdays();
      const who = target.id === interaction.user.id ? 'Senin doğum günün' : `<@${target.id}> için doğum günü`;
      await interaction.reply({ content: `🎂 ${who} kaydedildi: **${formatBirthday(date)}**`, allowedMentions: { parse: [] } });
      return;
    }
    if (sub === 'sil') {
      const target = interaction.options.getUser('kişi') || interaction.user;
      if (birthdays[target.id]) {
        delete birthdays[target.id];
        saveBirthdays();
        await interaction.reply({ content: 'Doğum günü silindi.', flags: 64 });
      } else {
        await interaction.reply({ content: 'Kayıtlı doğum günü yok.', flags: 64 });
      }
      return;
    }
    if (sub === 'liste') {
      const now = trDayMonth(0);
      const [todayDay, todayMonth] = now.key.split("-").map(Number);
      const list = Object.entries(birthdays)
        .sort((a, b) => {
          const [ad, am] = a[1].date.split("-").map(Number);
          const [bd, bm] = b[1].date.split("-").map(Number);
          return am !== bm ? am - bm : ad - bd;
        })
        .map(([uid, b]) => {
          const [d, m] = b.date.split("-").map(Number);
          const upcoming = m === todayMonth && d >= todayDay;
          const label = `${formatBirthdayLong(b.date)} — <@${uid}>`;
          return `• ${upcoming ? `**${label}**` : label}`;
        });
      if (list.length === 0) { await interaction.reply('Henüz kayıtlı doğum günü yok.'); return; }
      await interaction.reply({ content: `🎂 **Doğum Günleri**\n${list.join('\n')}`, allowedMentions: { parse: [] } });
      return;
    }
    return;
  }

  if (cmd === 'ayar') {
    if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
      await interaction.reply({ content: 'Bu komut için "Sunucuyu Yönet" yetkisi gerekir.', flags: 64 });
      return;
    }
    const sub = interaction.options.getSubcommand();
    if (sub === 'sohbet' || sub === 'seed') {
      const channel = interaction.options.getChannel('kanal');
      if (!channel?.isTextBased?.()) { await interaction.reply({ content: 'Metin kanalı seç.', flags: 64 }); return; }
      if (!guildConfig[interaction.guildId]) guildConfig[interaction.guildId] = {};
      if (sub === 'sohbet') guildConfig[interaction.guildId].sohbetChannelId = channel.id;
      else guildConfig[interaction.guildId].seedChannelId = channel.id;
      saveGuildConfig();
      await interaction.reply({ content: `✅ ${sub === 'sohbet' ? 'Sohbet/kutlama' : 'Öğrenme (seed)'} kanalı <#${channel.id}> olarak ayarlandı.`, flags: 64 });
      return;
    }
    if (sub === 'göster') {
      const cfg = guildConfig[interaction.guildId] || {};
      const sohbet = cfg.sohbetChannelId ? `<#${cfg.sohbetChannelId}>` : '_ayarlanmamış_';
      const seed = cfg.seedChannelId ? `<#${cfg.seedChannelId}>` : '_ayarlanmamış_';
      await interaction.reply({ content: `**Sunucu Ayarları**\nSohbet/kutlama: ${sohbet}\nÖğrenme (seed): ${seed}`, flags: 64 });
      return;
    }
    return;
  }

  if (cmd === 'çark') {
    const raw = interaction.options.getString('seçenekler');
    const options = raw.split(/[,\n]+/).map(s => s.trim()).filter(Boolean);
    if (options.length < 2) { await interaction.reply({ content: 'En az 2 seçenek gir. Virgülle ayır: `Pizza, Burger, Sushi`', flags: 64 }); return; }
    if (options.length > 20) { await interaction.reply({ content: 'En fazla 20 seçenek girebilirsin.', flags: 64 }); return; }
    await interaction.deferReply();
    const winnerIdx = Math.floor(Math.random() * options.length);
    const gif = await generateWheelGif(options, winnerIdx);
    const attachment = new AttachmentBuilder(gif, { name: 'cark.gif' });
    await interaction.editReply({ content: `🎡 **${options[winnerIdx]}** seçildi!`, files: [attachment] });
    return;
  }

  if (cmd === 'seed-yenile') {
    if (seedState.running) {
      await interaction.reply({ content: `⏳ Seed zaten çalışıyor (${seedState.collected} mesaj toplandı).`, flags: 64 });
      return;
    }
    await interaction.reply({ content: `🔄 Seed başlatıldı — kanallar: **${[...seedChannelIds].join(', ')}**\nBu işlem birkaç dakika sürebilir.`, flags: 64 });
    runSeed();
    return;
  }

  if (cmd === 'roller') {
    const sub = interaction.options.getSubcommand();

    // Mesaj ID veya başlık adına göre menü bul
    function findMenu(input) {
      const guildId = interaction.guildId;
      if (roleMenus[input]?.guildId === guildId) return [input, roleMenus[input]];
      const lower = input.toLowerCase();
      const found = Object.entries(roleMenus).find(([, m]) => m.guildId === guildId && m.title.toLowerCase() === lower);
      return found || [null, null];
    }

    if (sub === 'oluştur') {
      const title = interaction.options.getString('başlık');
      const msg = await interaction.channel.send(`**Role Menu: ${title}**\nReact to give yourself a role.\n\n_Henüz rol eklenmedi. \`/roller ekle\` ile ekleyin._`);
      roleMenus[msg.id] = { guildId: interaction.guildId, channelId: interaction.channelId, title, roles: [] };
      saveRoleMenus();
      await interaction.reply({ content: `Rol menüsü oluşturuldu!\nEklemek için: \`/roller ekle mesaj:${title} emoji:🎮 rol:@RolAdı\``, flags: 64 });
      return;
    }
    if (sub === 'ekle') {
      const input = interaction.options.getString('mesaj');
      const emoji = interaction.options.getString('emoji').trim();
      const role = interaction.options.getRole('rol');
      const [msgId, menu] = findMenu(input);
      if (!menu) { await interaction.reply({ content: 'Rol menüsü bulunamadı. Başlık adını veya mesaj ID\'sini kontrol et.', flags: 64 }); return; }
      if (menu.roles.some(r => r.emoji === emoji)) {
        await interaction.reply({ content: 'Bu emoji zaten menüde var.', flags: 64 }); return;
      }
      menu.roles.push({ emoji, roleId: role.id, roleName: role.name });
      try {
        const ch = await client.channels.fetch(menu.channelId);
        const msg = await ch.messages.fetch(msgId);
        await msg.edit(buildRoleMenuContent(menu.title, menu.roles));
        await msg.react(emoji);
      } catch (e) {
        await interaction.reply({ content: `Mesaj güncellenemedi: ${e.message}`, flags: 64 }); return;
      }
      saveRoleMenus();
      await interaction.reply({ content: `${emoji} → **${role.name}** eklendi.`, flags: 64 });
      return;
    }
    if (sub === 'çıkar') {
      const input = interaction.options.getString('mesaj');
      const emoji = interaction.options.getString('emoji').trim();
      const [msgId, menu] = findMenu(input);
      if (!menu) { await interaction.reply({ content: 'Rol menüsü bulunamadı.', flags: 64 }); return; }
      const before = menu.roles.length;
      menu.roles = menu.roles.filter(r => r.emoji !== emoji);
      if (menu.roles.length === before) {
        await interaction.reply({ content: 'Bu emoji menüde yok.', flags: 64 }); return;
      }
      try {
        const ch = await client.channels.fetch(menu.channelId);
        const msg = await ch.messages.fetch(msgId);
        const content = menu.roles.length > 0 ? buildRoleMenuContent(menu.title, menu.roles) : `**Role Menu: ${menu.title}**\nReact to give yourself a role.\n\n_Henüz rol eklenmedi._`;
        await msg.edit(content);
      } catch {}
      saveRoleMenus();
      await interaction.reply({ content: `${emoji} menüden çıkarıldı.`, flags: 64 });
      return;
    }
    if (sub === 'sil') {
      const input = interaction.options.getString('mesaj');
      const [msgId, menu] = findMenu(input);
      if (!menu) { await interaction.reply({ content: 'Rol menüsü bulunamadı.', flags: 64 }); return; }
      try {
        const ch = await client.channels.fetch(menu.channelId);
        const msg = await ch.messages.fetch(msgId);
        await msg.delete();
      } catch {}
      delete roleMenus[msgId];
      saveRoleMenus();
      await interaction.reply({ content: 'Rol menüsü silindi.', flags: 64 });
      return;
    }
    return;
  }

  if (cmd === 'yardım') {
    await interaction.reply([
      '**komutlar:**',
      '`/kasalar` / `/kasa` / `/envanter` / `/takas` — CS2 (kasalar bedava)',
      '`/çal` / `/dur` / `/devam` / `/atla` / `/kuyruk` / `/çık` — müzik',
      '`/kelime` / `/kelimeson` / `/tahmin` — oyunlar',
      '`/çark` — çark çevir',
      '`/doğumgünü` — doğum günü ekle/sil/liste',
      '`/hafıza` / `/gökhan` / `/roblox` — diğer',
      '`/ayar` — sohbet/seed kanalı ayarla (yönetici)',
      '`/roller` — reaction rol menüsü oluştur/yönet (yönetici)',
    ].join('\n'));
    return;
  }
});

/* =========================
   REACTION ROLE
========================= */
async function handleReactionRole(reaction, user, add) {
  if (user.bot) return;
  if (reaction.partial) { try { await reaction.fetch(); } catch { return; } }
  const menu = roleMenus[reaction.message.id];
  if (!menu) return;
  const emoji = reaction.emoji.id ? `<:${reaction.emoji.name}:${reaction.emoji.id}>` : reaction.emoji.name;
  const entry = menu.roles.find(r => r.emoji === emoji);
  if (!entry) return;
  try {
    const guild = await client.guilds.fetch(menu.guildId);
    const member = await guild.members.fetch(user.id);
    if (add) await member.roles.add(entry.roleId);
    else await member.roles.remove(entry.roleId);
  } catch {}
}

client.on('messageReactionAdd', (reaction, user) => handleReactionRole(reaction, user, true));
client.on('messageReactionRemove', (reaction, user) => handleReactionRole(reaction, user, false));

/* =========================
   MESAJ İŞLEYİCİ
========================= */
client.on("messageCreate", async (message) => {
  if (message.author.bot) return;

  const isDM = !message.guild;
  const content = message.content.trim();
  const lower = content.toLowerCase();

  if (isDM && !lower.startsWith("*")) {
    console.log(`DM from admin: ${content}`);
    const targetChannel = await client.channels.fetch(SEED_CHANNEL_ID);
    if (targetChannel?.isTextBased()) {
      let text = content;
      const mentions = [...content.matchAll(/@([^\s@#]+)/g)];
      for (const m of mentions) {
        try {
          const results = await targetChannel.guild.members.fetch({ query: m[1], limit: 5 });
          const match = results.find(mb =>
            mb.user.username.toLowerCase() === m[1].toLowerCase() ||
            mb.displayName.toLowerCase() === m[1].toLowerCase()
          ) || results.first();
          if (match) text = text.replace(m[0], `<@${match.id}>`);
        } catch { }
      }
      await targetChannel.send(text);
    }
    return;
  }

  if (message.author.id === ADMIN_USER_ID || isDM) {
    if (lower === "*reaction on") {
      reactionsEnabled = true;
      await message.reply("reaction açıldı");
      return;
    }
    if (lower === "*reaction off") {
      reactionsEnabled = false;
      await message.reply("reaction kapatıldı");
      return;
    }
    if (lower === "*reaction status") {
      await message.reply(`reaction: ${reactionsEnabled ? "açık" : "kapalı"}`);
      return;
    }
    if (lower === "*seed status") {
      const s = seedState;
      const lines = [
        `durum: ${s.running ? "çalışıyor" : s.done ? "tamamlandı" : "başlamadı"}`,
        `toplanan: ${s.collected}`,
        `fetch: ${s.fetchCount}`,
        s.error ? `hata: ${s.error}` : null,
        s.startedAt ? `süre: ${formatDuration(Date.now() - s.startedAt)}` : null,
      ].filter(Boolean);
      await message.reply(lines.join("\n"));
      return;
    }
    if (lower === "*bday test") {
      const today = trDayMonth(0);
      const tomorrow = trDayMonth(1);
      const entries = Object.entries(birthdays);
      const tomorrowPeople = entries.filter(([, b]) => b.date === tomorrow.key);
      const todayPeople = entries.filter(([, b]) => b.date === today.key);
      const remKey = tomorrowPeople.map(([uid]) => `${uid}-${tomorrow.year}`);
      const celKey = todayPeople.map(([uid]) => `${uid}-${today.year}`);
      await message.reply(
        `📅 Bugün: ${today.key} | Yarın: ${tomorrow.key}\n` +
        `Toplam kayıt: ${entries.length}\n` +
        `Yarın doğum günü: ${tomorrowPeople.map(([, b]) => b.name).join(', ') || 'yok'}\n` +
        `Reminder gönderildi mi: ${remKey.map(k => `${k}=${!!sentReminders[k]}`).join(', ') || '-'}\n` +
        `Bugün doğum günü: ${todayPeople.map(([, b]) => b.name).join(', ') || 'yok'}\n` +
        `Kutlama gönderildi mi: ${celKey.map(k => `${k}=${!!sentCelebrations[k]}`).join(', ') || '-'}`
      );
      return;
    }
    if (lower === "*bday run") {
      sentReminders = {};
      sentCelebrations = {};
      await message.reply("sentReminders/Celebrations sıfırlandı, checkBirthdays çalıştırılıyor...");
      await checkBirthdays();
      await message.reply("checkBirthdays tamamlandı.");
      return;
    }
    if (lower === "*redis test") {
      if (!UPSTASH_URL) { await message.reply("UPSTASH_REDIS_REST_URL env var eksik"); return; }
      try {
        await redisSet("ping", { ts: Date.now() });
        const result = await redisGet("ping");
        await message.reply(result ? `Redis bağlantısı OK ✅\n${Object.keys(inventory).length} envanter kaydı` : "Redis set OK ama get null döndü ❌");
      } catch (e) {
        await message.reply(`Redis hatası ❌: ${e.message}`);
      }
      return;
    }
  }

  if (seedChannelIds.has(message.channel.id) && content.length > 0) {
    if (!containsReligiousAbuse(content)) {
      const username = message.author.username || "biri";
      const entry = `${username}: ${content}`;
      const last = memory[memory.length - 1];
      const lastTs = memory._lastTs || 0;
      const now = Date.now();
      const sameUserRecent = last && last.startsWith(username + ": ") && (now - lastTs) < 5 * 60 * 1000;
      if (sameUserRecent) {
        memory[memory.length - 1] = last + " " + content;
        memorySet.add(normalizeText(memory[memory.length - 1]));
        memory._lastTs = now;
      } else {
        memory.push(entry);
        memorySet.add(normalizeText(entry));
        memory._lastTs = now;
        if (memory.length > MAX_MEMORY_MESSAGES) {
          const removed = memory.shift();
          memorySet.delete(normalizeText(removed));
        }
      }
      saveSeedMemory();
    }
  }

  if (wordGames.has(message.channelId) && !message.mentions.has(client.user)) {
    const game = wordGames.get(message.channelId);
    const word = turkishLower(content.trim());
    if (isWordOnly(word)) {
      if (message.author.id === game.lastPlayerId) {
        await message.react("🚫");
        await message.reply("aynı kişi üst üste oynayamaz!");
        return;
      }
      if (game.usedWords.has(word)) {
        await message.react("❌");
        await message.reply(`**${word}** zaten kullanıldı!`);
      } else if (word[0] !== game.requiredLetter) {
        await message.react("❌");
        await message.reply(`kelime **'${game.requiredLetter}'** harfiyle başlamalı! ('${word}' geçersiz)`);
      } else if (wordLastLetter(word) === "ğ") {
        await message.react("❌");
        await message.reply("ğ ile biten kelime kabul edilmez, çıkmaz sokak!");
      } else {
        const valid = await isTurkishWord(word);
        if (!valid) {
          await message.react("❌");
          await message.reply(`**${word}** sözlükte bulunamadı!`);
        } else {
          game.usedWords.add(word);
          game.lastWord = word;
          game.requiredLetter = wordLastLetter(word);
          game.lastPlayerId = message.author.id;
          await message.react("✅");
        }
      }
      return;
    }
  }

  if (message.mentions.has(client.user) && Math.random() < MENTION_RESPONSE_CHANCE) {
    if (await handleGuessGame(message, content)) return;
    const choiceAnswer = handleSimpleChoiceQuestion(content);
    if (choiceAnswer) { await message.reply(choiceAnswer); return; }
    const out = generateMarkov() || randomSentence();
    if (out) { await message.reply(out); return; }
    return;
  }

  let isReplyToBot = false;
  if (message.reference?.messageId) {
    try {
      const refMsg = await message.channel.messages.fetch(message.reference.messageId);
      if (refMsg.author.id === client.user.id) isReplyToBot = true;
    } catch {}
  }
  // Sunucu başına counter
  const guildId = message.guildId;
  if (!guildCounters.has(guildId)) guildCounters.set(guildId, { count: 0, target: Math.floor(Math.random() * 31) + 20 });
  const gc = guildCounters.get(guildId);
  let shouldRespond = false;
  gc.count++;
  if (gc.count >= gc.target) {
    gc.count = 0;
    gc.target = Math.floor(Math.random() * 31) + 20;
    shouldRespond = true;
  }

  // Bot'a reply → Markov
  if (isReplyToBot) {
    const markov = generateMarkov();
    if (markov && !botRecentSet.has(markov)) {
      botRecentSet.add(markov);
      if (botRecentSet.size > BOT_RECENT_LIMIT) botRecentSet.delete(botRecentSet.values().next().value);
      await message.reply(markov);
    }
    return;
  }

  // Counter tetiklendi → tüm seed'den Markov
  if (shouldRespond) {
    const markov = generateMarkov();
    if (markov && markov.split(" ").length >= 3 && !botRecentSet.has(markov)) {
      botRecentSet.add(markov);
      if (botRecentSet.size > BOT_RECENT_LIMIT) botRecentSet.delete(botRecentSet.values().next().value);
      await message.channel.send(markov);
    }
  }

  if (reactionsEnabled && message.author.id === TARGET_USER_ID) {
    try {
      await message.react(EMOJI_1);
      await message.react(EMOJI_2);
    } catch {}
  }
});

client.login(process.env.DISCORD_TOKEN);
