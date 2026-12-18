import 'dotenv/config';

// Normalisasi nomor WhatsApp: buang karakter non-digit, "0" depan jadi "62".
export function normalizePhone(input) {
  let digits = String(input ?? '').replace(/\D/g, '');
  if (digits.startsWith('0')) digits = '62' + digits.slice(1);
  return digits;
}

export const config = {
  port: Number(process.env.PORT) || 3000,

  // WhatsApp Cloud API (Meta Graph API)
  whatsappToken: process.env.WHATSAPP_TOKEN || '',
  whatsappPhoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID || '',
  whatsappVerifyToken: process.env.WHATSAPP_VERIFY_TOKEN || '',
  whatsappApiVersion: process.env.WHATSAPP_API_VERSION || 'v21.0',

  // AI (OpenAI-compatible chat completions)
  aiBaseUrl: (process.env.AI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, ''),
  aiApiKey: process.env.AI_API_KEY || '',
  aiModel: process.env.AI_MODEL || '',

  // Opsional: batasi bot hanya membalas nomor ini (pisahkan pakai koma).
  allowedNumbers: (process.env.ALLOWED_NUMBERS || '')
    .split(',')
    .map(normalizePhone)
    .filter(Boolean),
};

const REQUIRED = [
  ['WHATSAPP_TOKEN', config.whatsappToken],
  ['WHATSAPP_PHONE_NUMBER_ID', config.whatsappPhoneNumberId],
  ['WHATSAPP_VERIFY_TOKEN', config.whatsappVerifyToken],
  ['AI_API_KEY', config.aiApiKey],
  ['AI_MODEL', config.aiModel],
];

// Mengembalikan nama variabel yang belum diisi (tanpa nilai secret).
export function missingEnv() {
  return REQUIRED.filter(([, value]) => !value).map(([name]) => name);
}
