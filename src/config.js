import 'dotenv/config';

// Normalisasi nomor WhatsApp: buang karakter non-digit, "0" depan jadi "62".
export function normalizePhone(input) {
  let digits = String(input ?? '').replace(/\D/g, '');
  if (digits.startsWith('0')) digits = '62' + digits.slice(1);
  return digits;
}

function parseNonNegativeNumber(value, fallback) {
  if (value === undefined || String(value).trim() === '') return fallback;
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? num : fallback;
}

export const config = {
  port: Number(process.env.PORT) || 3000,

  // WhatsApp Cloud API (Meta Graph API)
  whatsappToken: process.env.WHATSAPP_TOKEN || '',
  whatsappPhoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID || '',
  whatsappVerifyToken: process.env.WHATSAPP_VERIFY_TOKEN || '',
  whatsappApiVersion: process.env.WHATSAPP_API_VERSION || 'v23.0',

  // AI (OpenAI-compatible chat completions)
  aiBaseUrl: (process.env.AI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, ''),
  aiApiKey: process.env.AI_API_KEY || '',
  aiModel: process.env.AI_MODEL || '',
  aiVisionModel: (process.env.AI_VISION_MODEL || '').trim(),

  // Opsional: batasi bot hanya membalas nomor ini (pisahkan pakai koma).
  allowedNumbers: (process.env.ALLOWED_NUMBERS || '')
    .split(',')
    .map(normalizePhone)
    .filter(Boolean),

  // Opsional: nomor yang tidak pernah dibalas bot walau mode sibuk ON.
  ignoreNumbers: (process.env.IGNORE_NUMBERS || '')
    .split(',')
    .map(normalizePhone)
    .filter(Boolean),

  // Mode Baileys (scan QR) — pengaturan "hanya balas saat sibuk".
  busyModeDefault: process.env.BUSY_MODE_DEFAULT === 'true',
  replyDelaySeconds: parseNonNegativeNumber(process.env.REPLY_DELAY_SECONDS, 30),
  ownerPauseMinutes: parseNonNegativeNumber(process.env.OWNER_PAUSE_MINUTES, 60),
  activeHours: (process.env.ACTIVE_HOURS || '').trim(),
  replyInGroups: process.env.REPLY_IN_GROUPS === 'true',

  // Foto (vision hemat token) dan telepon tak terjawab (aktif default).
  enableMediaVision: process.env.ENABLE_MEDIA_VISION !== 'false',
  missedCallReply: process.env.MISSED_CALL_REPLY !== 'false',
  missedCallDelaySeconds: parseNonNegativeNumber(process.env.MISSED_CALL_DELAY_SECONDS, 6),
  missedCallCooldownMinutes: parseNonNegativeNumber(process.env.MISSED_CALL_COOLDOWN_MINUTES, 10),
};

const REQUIRED_META = [
  ['WHATSAPP_TOKEN', config.whatsappToken],
  ['WHATSAPP_PHONE_NUMBER_ID', config.whatsappPhoneNumberId],
  ['WHATSAPP_VERIFY_TOKEN', config.whatsappVerifyToken],
  ['AI_API_KEY', config.aiApiKey],
  ['AI_MODEL', config.aiModel],
];

const REQUIRED_AI = [
  ['AI_API_KEY', config.aiApiKey],
  ['AI_MODEL', config.aiModel],
];

// Mengembalikan nama variabel Meta + AI yang belum diisi (tanpa nilai secret).
export function missingEnv() {
  return REQUIRED_META.filter(([, value]) => !value).map(([name]) => name);
}

// Mengembalikan nama variabel AI yang belum diisi untuk mode Baileys (tanpa nilai secret).
export function missingAiEnv() {
  return REQUIRED_AI.filter(([, value]) => !value).map(([name]) => name);
}
