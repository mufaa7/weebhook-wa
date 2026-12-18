import express from 'express';
import { config, missingEnv, normalizePhone } from './config.js';
import { generateReply } from './ai.js';
import { sendTextMessage } from './whatsapp.js';

const app = express();
app.use(express.json());

// Verifikasi webhook dari Meta (saat mendaftarkan callback URL).
app.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === config.whatsappVerifyToken && challenge) {
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

// Menerima pesan masuk.
app.post('/webhook', (req, res) => {
  // Meta butuh respons cepat, jadi proses balasan dijalankan setelahnya.
  res.sendStatus(200);
  void handleIncoming(req.body);
});

app.get('/health', (_req, res) => res.status(200).send('ok'));

function isAllowed(waId) {
  if (config.allowedNumbers.length === 0) return true;
  return config.allowedNumbers.includes(normalizePhone(waId));
}

async function handleIncoming(body) {
  try {
    const messages = extractMessages(body);
    for (const message of messages) {
      // Untuk versi awal hanya balas pesan teks; tipe lain dilewati.
      if (message.type !== 'text') continue;
      if (!isAllowed(message.from)) continue;
      const text = message.text?.body ?? '';
      const reply = await generateReply(message.from, text);
      await sendTextMessage(message.from, reply);
    }
  } catch (err) {
    console.error('[whatsapp] gagal memproses pesan:', err.message);
  }
}

function extractMessages(body) {
  const found = [];
  for (const entry of body?.entry ?? []) {
    for (const change of entry?.changes ?? []) {
      if (change?.field !== 'messages') continue;
      for (const message of change?.value?.messages ?? []) {
        found.push(message);
      }
    }
  }
  return found;
}

const missing = missingEnv();
if (missing.length > 0) {
  console.error(
    'Konfigurasi belum lengkap. Salin .env.example ke .env lalu isi variabel berikut: ' +
      missing.join(', ')
  );
  process.exit(1);
}

app.listen(config.port, () => {
  console.log(`Bot jalan di port ${config.port}`);
  console.log(`Webhook: GET/POST http://localhost:${config.port}/webhook`);
});
