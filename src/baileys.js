import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config, missingAiEnv } from './config.js';
import { generateReply } from './ai.js';
import {
  BusyController,
  COMMAND_HELP,
  canonicalJid,
  extractTextFromMessage,
  isPhoneAllowed,
  isSelfJid,
  jidUser,
  parseCommand,
  splitReplyBubbles,
} from './busy.js';

const MAX_SEEN_IDS = 500;
const MAX_MESSAGE_AGE_SECONDS = 120;

const dataDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'data');
const authDir = join(dataDir, 'baileys-auth');
const stateFile = join(dataDir, 'bot-state.json');

const missing = missingAiEnv();
if (missing.length > 0) {
  console.error('Konfigurasi AI belum lengkap di .env: ' + missing.join(', '));
  process.exit(1);
}

const busy = new BusyController({
  stateFile,
  defaultBusyMode: config.busyModeDefault,
  activeHours: config.activeHours,
  ownerPauseMinutes: config.ownerPauseMinutes,
  replyDelaySeconds: config.replyDelaySeconds,
});

const seenIds = new Set();
const botSentIds = new Set();
let sock = null;
let isConnected = false;
let reconnecting = false;

function rememberId(set, id) {
  if (!id) return true;
  if (set.has(id)) return false;
  set.add(id);
  if (set.size > MAX_SEEN_IDS) {
    const oldest = set.values().next().value;
    set.delete(oldest);
  }
  return true;
}

function isIgnoredRemoteJid(jid) {
  if (!jid) return true;
  if (jid === 'status@broadcast' || jid.endsWith('@broadcast')) return true;
  if (jid.endsWith('@newsletter')) return true;
  if (jid.endsWith('@g.us') && !config.replyInGroups) return true;
  return false;
}

function messageAgeSeconds(msg) {
  const ts = msg?.messageTimestamp;
  const raw = typeof ts === 'object' && ts !== null ? Number(ts.low ?? ts) : Number(ts);
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return Math.floor(Date.now() / 1000) - raw;
}

async function resolvePhoneForFilter(remoteJid, remoteJidAlt) {
  if (remoteJidAlt && remoteJidAlt.endsWith('@s.whatsapp.net')) {
    return jidUser(remoteJidAlt);
  }
  if (remoteJid && remoteJid.endsWith('@s.whatsapp.net')) {
    return jidUser(remoteJid);
  }
  if (remoteJid && remoteJid.endsWith('@lid')) {
    try {
      const pnJid = await sock?.signalRepository?.lidMapping?.getPNForLID?.(remoteJid);
      if (pnJid) return jidUser(pnJid);
    } catch {
      // Abaikan jika mapping LID belum tersedia.
    }
  }
  return '';
}

async function sendText(jid, text) {
  if (!sock || !isConnected) throw new Error('WhatsApp belum terhubung.');
  const sent = await sock.sendMessage(jid, { text });
  if (sent?.key?.id) rememberId(botSentIds, sent.key.id);
  return sent;
}

function executeCommand(command) {
  if (command && typeof command === 'object') {
    if (command.type === 'set_delay') {
      const value = busy.setReplyDelay(command.seconds);
      return `Delay balas diubah jadi ${value} detik (tersimpan untuk pesan masuk berikutnya).`;
    }
    if (command.type === 'show_delay') {
      return `Delay balas saat ini: ${busy.replyDelaySeconds} detik.\nUbah dengan: /delay,25 (0–3600 detik).`;
    }
    if (command.type === 'invalid_delay') {
      return 'Format delay tidak valid. Pakai angka 0–3600 detik, contoh: /delay,25 atau /delay 25';
    }
    return null;
  }

  switch (command) {
    case 'busy_on':
      busy.setManualBusy(true);
      return `Mode sibuk: ON. Bot akan bantu membalas (delay ${busy.replyDelaySeconds} detik).\nKetik /aktif kalau kamu sudah senggang.`;
    case 'busy_off': {
      busy.setManualBusy(false);
      const cancelled = busy.cancelAllPending();
      const suffix = busy.isScheduleActive()
        ? '\nCatatan: jam sekarang masih masuk jadwal ACTIVE_HOURS, jadi bot tetap aktif sampai jadwal selesai.'
        : '';
      return `Mode sibuk: OFF.${cancelled > 0 ? ` (${cancelled} antrean dibatalkan)` : ''}${suffix}`;
    }
    case 'resume': {
      const cleared = busy.clearPauses();
      return `Pause sementara dihapus (${cleared} chat).`;
    }
    case 'status':
      return busy.statusSummary();
    case 'help':
      return COMMAND_HELP;
    default:
      return null;
  }
}

async function flushReply({ jid, memoryKey, combinedText, revision }) {
  if (!isConnected || !busy.isBusy() || busy.isChatPaused(jid) || busy.getRevision(jid) !== revision) {
    return;
  }
  if (busy.inFlight.has(jid)) {
    busy.scheduleReply({ jid, memoryKey, text: combinedText, onFlush: flushReply });
    return;
  }

  busy.inFlight.add(jid);
  try {
    try {
      await sock?.sendPresenceUpdate('composing', jid);
    } catch {
      // Typing indicator hanya bonus.
    }

    const reply = await generateReply(memoryKey, combinedText);

    // Cek ulang kalau kamu membalas manual atau mematikan mode sibuk saat AI berpikir.
    if (!isConnected || !busy.isBusy() || busy.isChatPaused(jid) || busy.getRevision(jid) !== revision) {
      console.log('[skip] balasan AI dibatalkan karena status berubah:', jid);
      return;
    }

    const bubbles = splitReplyBubbles(reply, 2);
    for (let i = 0; i < bubbles.length; i++) {
      if (i > 0) {
        try {
          await sock?.sendPresenceUpdate('composing', jid);
        } catch {
          // Typing indicator hanya bonus.
        }
        await new Promise((r) => setTimeout(r, 1200 + Math.floor(Math.random() * 1000)));
        if (!isConnected || !busy.isBusy() || busy.isChatPaused(jid) || busy.getRevision(jid) !== revision) {
          console.log('[skip] bubble lanjutan dibatalkan karena status berubah:', jid);
          return;
        }
      }
      await sendText(jid, bubbles[i]);
    }
    console.log('[ai] balasan terkirim:', { to: jid, bubbles: bubbles.length, length: reply.length });
  } catch (err) {
    console.error('[ai] gagal memproses pesan:', err.message);
  } finally {
    busy.inFlight.delete(jid);
    try {
      await sock?.sendPresenceUpdate('paused', jid);
    } catch {
      // Abaikan.
    }
  }
}

async function handleIncomingUpsert({ messages, type }) {
  // Hanya proses pesan baru; abaikan sinkronisasi riwayat lama ("append").
  if (type !== 'notify') return;

  const owner = { id: sock?.user?.id, lid: sock?.user?.lid };

  for (const msg of messages ?? []) {
    try {
      const remoteJid = msg?.key?.remoteJid;
      const remoteJidAlt = msg?.key?.remoteJidAlt;
      const msgId = msg?.key?.id;

      if (!remoteJid || !msg?.message) continue;
      if (isIgnoredRemoteJid(remoteJid)) continue;
      if (msgId && botSentIds.has(msgId)) continue;
      if (!rememberId(seenIds, msgId)) continue;
      if (messageAgeSeconds(msg) > MAX_MESSAGE_AGE_SECONDS) continue;

      const text = extractTextFromMessage(msg.message);
      const chatJid = canonicalJid(remoteJid);
      const isSelf = isSelfJid(remoteJid, owner) || isSelfJid(remoteJidAlt, owner);

      if (msg.key.fromMe) {
        if (isSelf) {
          const cmd = parseCommand(text, { allowPlain: false });
          if (!cmd) continue;
          const output = executeCommand(cmd);
          if (output) {
            console.log(`[cmd] ${cmd}\n${output}`);
            await sendText(remoteJid, output);
          }
          continue;
        }

        // Pemilik membalas manual di chat orang lain → batalkan antrean & pause bot di chat ini.
        const hadPending = busy.pending.has(chatJid);
        const until = busy.pauseChat(chatJid);
        if (hadPending || config.ownerPauseMinutes > 0) {
          console.log('[pause] kamu membalas manual:', {
            chat: chatJid,
            cancelledPending: hadPending,
            pauseMinutes: until ? config.ownerPauseMinutes : 0,
          });
        }
        continue;
      }

      if (isSelf || !text) continue;

      const phone = await resolvePhoneForFilter(remoteJid, remoteJidAlt);
      if (!isPhoneAllowed(phone, config)) {
        console.log('[skip] nomor tidak masuk filter:', phone || chatJid);
        continue;
      }

      if (!busy.isBusy()) {
        console.log('[skip] mode sibuk OFF:', { from: phone || chatJid });
        continue;
      }

      if (busy.isChatPaused(chatJid)) {
        console.log('[skip] chat sedang di-pause:', { from: phone || chatJid });
        continue;
      }

      const memoryKey = phone || chatJid;
      const queued = busy.scheduleReply({
        jid: chatJid,
        memoryKey,
        text,
        onFlush: (payload) => void flushReply(payload),
      });
      console.log('[queue] pesan dijadwalkan:', {
        from: memoryKey,
        buffered: queued.count,
        delaySeconds: queued.delaySeconds,
        preview: text.slice(0, 60),
      });
    } catch (err) {
      console.error('[wa] gagal memproses pesan:', err.message);
    }
  }
}

async function startSocket() {
  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  let version;
  try {
    ({ version } = await fetchLatestBaileysVersion());
  } catch {
    // Pakai versi default bawaan Baileys jika gagal fetch versi terbaru.
  }

  sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: 'silent' }),
    markOnlineOnConnect: false,
    syncFullHistory: false,
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      console.log('\nScan QR ini dari WhatsApp HP (Perangkat Tertaut -> Tautkan Perangkat):');
      qrcode.generate(qr, { small: true });
    }

    if (connection === 'open') {
      isConnected = true;
      reconnecting = false;
      console.log('\nTerhubung ke WhatsApp sebagai:', sock?.user?.id || '(unknown)');
      console.log(busy.statusSummary());
      console.log('Ketik "sibuk", "aktif", "status", "resume", atau "help" di terminal ini (atau pakai /sibuk dll. di chat sendiri).\n');
    }

    if (connection === 'close') {
      isConnected = false;
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      if (statusCode === DisconnectReason.loggedOut) {
        console.error('\nSesi WhatsApp logout. Hapus folder data/baileys-auth lalu jalankan npm start lagi untuk scan QR baru.');
        return;
      }
      if (!reconnecting) {
        reconnecting = true;
        console.log(`Koneksi terputus (code ${statusCode ?? '?'}). Mencoba sambung ulang dalam 3 detik...`);
        setTimeout(() => {
          reconnecting = false;
          void startSocket();
        }, 3000);
      }
    }
  });

  sock.ev.on('messages.upsert', (event) => void handleIncomingUpsert(event));
}

function setupTerminalCommands() {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  rl.on('line', (line) => {
    const cmd = parseCommand(line, { allowPlain: true });
    if (!cmd) {
      if (line.trim()) console.log('Perintah tidak dikenal. Ketik "help" untuk melihat daftar perintah.');
      return;
    }
    const output = executeCommand(cmd);
    if (output) console.log(output);
  });
}

function startHealthServer() {
  const port = Number(process.env.HEALTH_PORT || process.env.PORT) || 3000;
  const server = createServer((req, res) => {
    const path = (req.url || '/').split('?')[0];
    if (path === '/' || path === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, connected: isConnected, busy: busy.isBusy() }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found');
  });
  server.listen(port, () => {
    console.log(`[health] endpoint aktif di port ${port} (/ dan /health)`);
  });
}

console.log('Menyalakan Bot WhatsApp (Baileys - Mode Sibuk)...');
console.log(busy.statusSummary());
if (
  process.env.ENABLE_HEALTH_SERVER === 'true' ||
  Boolean(process.env.HEALTH_PORT) ||
  Boolean(process.env.PASSENGER_APP_ENV) ||
  Boolean(process.env.PASSENGER_BASE_URI)
) {
  startHealthServer();
}
if (process.stdin.isTTY) {
  setupTerminalCommands();
}
void startSocket();
