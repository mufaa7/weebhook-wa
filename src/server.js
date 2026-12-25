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

  console.log('[webhook] GET verify:', { mode, token_ok: token === config.whatsappVerifyToken });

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

// Halaman kebijakan privasi sederhana untuk syarat aktivasi aplikasi Meta.
app.get('/privacy', (_req, res) => {
  res
    .status(200)
    .type('html')
    .send(`<!doctype html>
<html lang="id">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Kebijakan Privasi - Bot WhatsApp</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 720px; margin: 40px auto; padding: 0 20px; line-height: 1.6; color: #1f2937; }
    h1 { font-size: 1.5rem; }
    h2 { font-size: 1.1rem; margin-top: 24px; }
  </style>
</head>
<body>
  <h1>Kebijakan Privasi</h1>
  <p>Terakhir diperbarui: 25 Desember 2026</p>
  <p>Layanan ini adalah bot auto-reply WhatsApp yang membalas pesan teks secara otomatis menggunakan model AI.</p>
  <h2>Data yang Diproses</h2>
  <ul>
    <li>Nomor WhatsApp pengirim (sebagai penanda riwayat percakapan).</li>
    <li>Isi pesan teks yang dikirim ke nomor WhatsApp layanan ini.</li>
  </ul>
  <h2>Penggunaan Data</h2>
  <p>Pesan dikirimkan ke penyedia API AI yang dikonfigurasi oleh pemilik layanan semata-mata untuk menghasilkan balasan otomatis dan tidak dijual kepada pihak ketiga.</p>
  <h2>Penyimpanan &amp; Retensi</h2>
  <p>Maksimal 10 pesan terakhir per nomor disimpan secara lokal pada server pemilik layanan untuk menjaga konteks percakapan. Pesan lama dihapus otomatis ketika pesan baru masuk.</p>
  <h2>Penghapusan Data</h2>
  <p>Untuk meminta penghapusan riwayat percakapan, silakan hubungi pemilik nomor WhatsApp layanan ini secara langsung.</p>
</body>
</html>`);
});

function isAllowed(waId) {
  if (config.allowedNumbers.length === 0) return true;
  return config.allowedNumbers.includes(normalizePhone(waId));
}

const SEEN_MESSAGE_IDS_LIMIT = 500;
const seenMessageIds = new Set();

function markMessageSeen(id) {
  if (!id) return true;
  if (seenMessageIds.has(id)) return false;
  seenMessageIds.add(id);
  if (seenMessageIds.size > SEEN_MESSAGE_IDS_LIMIT) {
    const oldest = seenMessageIds.values().next().value;
    seenMessageIds.delete(oldest);
  }
  return true;
}

async function handleIncoming(body) {
  try {
    const { messages, statusCount } = extractWebhookData(body);
    if (messages.length === 0) {
      if (statusCount > 0) {
        console.log(`[webhook] status update masuk: ${statusCount}`);
      }
      return;
    }

    for (const message of messages) {
      if (!markMessageSeen(message.id)) {
        console.log('[webhook] lewati duplikat:', message.id);
        continue;
      }
      // Untuk versi awal hanya balas pesan teks; tipe lain dilewati.
      if (message.type !== 'text') {
        console.log('[webhook] lewati non-teks:', { from: message.from, type: message.type });
        continue;
      }
      if (!isAllowed(message.from)) {
        console.log('[webhook] lewati nomor tidak diizinkan:', message.from);
        continue;
      }
      const text = (message.text?.body ?? '').trim();
      if (!text) {
        console.log('[webhook] lewati teks kosong:', message.from);
        continue;
      }
      console.log('[webhook] pesan masuk:', { from: message.from, preview: text.slice(0, 80) });
      const reply = await generateReply(message.from, text);
      await sendTextMessage(message.from, reply);
      console.log('[whatsapp] balasan terkirim:', { to: message.from, length: reply.length });
    }
  } catch (err) {
    console.error('[whatsapp] gagal memproses pesan:', err.message);
  }
}

function extractWebhookData(body) {
  const messages = [];
  let statusCount = 0;
  for (const entry of body?.entry ?? []) {
    for (const change of entry?.changes ?? []) {
      if (change?.field !== 'messages') continue;
      for (const message of change?.value?.messages ?? []) {
        messages.push(message);
      }
      statusCount += change?.value?.statuses?.length ?? 0;
    }
  }
  return { messages, statusCount };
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
