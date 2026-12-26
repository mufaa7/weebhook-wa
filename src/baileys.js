import makeWASocket, {
  DisconnectReason,
  downloadMediaMessage,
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
  MissedCallTracker,
  canonicalJid,
  extractTextFromMessage,
  inspectMessageMedia,
  isActualOwnerReply,
  isPhoneAllowed,
  isSelfJid,
  jidUser,
  parseCommand,
  splitReplyBubbles,
} from './busy.js';

const MAX_SEEN_IDS = 500;
const MAX_MESSAGE_AGE_SECONDS = 120;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const silentLogger = pino({ level: 'silent' });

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

const callTracker = new MissedCallTracker({
  cooldownMinutes: config.missedCallCooldownMinutes,
});
const pendingCallTimers = new Map();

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

function cancelPendingCall(chatJid) {
  const timer = pendingCallTimers.get(chatJid);
  if (!timer) return false;
  clearTimeout(timer);
  pendingCallTimers.delete(chatJid);
  return true;
}

function cancelAllPendingCalls() {
  for (const timer of pendingCallTimers.values()) {
    clearTimeout(timer);
  }
  pendingCallTimers.clear();
}

async function sendBubbles(jid, reply, revision, onBubbleSent = null) {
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
        return i;
      }
    }
    await sendText(jid, bubbles[i]);
    if (onBubbleSent) onBubbleSent(i + 1);
  }
  return bubbles.length;
}

async function downloadImageAsDataUrl(msg, media) {
  if (!config.enableMediaVision) return null;
  if (media.fileLength > MAX_IMAGE_BYTES) {
    console.log('[media] foto terlalu besar, dilewati vision:', media.fileLength);
    return null;
  }
  try {
    const buffer = await downloadMediaMessage(
      msg,
      'buffer',
      {},
      { logger: silentLogger, reuploadRequest: sock?.updateMediaMessage }
    );
    if (!buffer || buffer.length === 0 || buffer.length > MAX_IMAGE_BYTES) return null;
    const mime = (media.mimetype || 'image/jpeg').split(';')[0].trim();
    return `data:${mime};base64,${buffer.toString('base64')}`;
  } catch (err) {
    console.warn('[media] gagal unduh foto, fallback ke teks:', err.message);
    return null;
  }
}

function resumeStuckChats() {
  const merged = new Map();
  for (const item of [...busy.drainHeld(), ...busy.flushAllPending()]) {
    const prev = merged.get(item.jid);
    if (!prev) {
      merged.set(item.jid, { ...item, images: [...item.images] });
    } else {
      merged.set(item.jid, {
        jid: item.jid,
        memoryKey: item.memoryKey || prev.memoryKey,
        combinedText: [prev.combinedText, item.combinedText].filter(Boolean).join('\n'),
        images: [...prev.images, ...item.images].slice(-2),
        revision: busy.getRevision(item.jid),
      });
    }
  }
  for (const payload of merged.values()) {
    void flushReply(payload);
  }
  return merged.size;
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
    case 'busy_on': {
      const cleared = busy.setManualBusy(true);
      const resumed = resumeStuckChats();
      const notes = [];
      if (cleared > 0) notes.push(`${cleared} pause chat di-reset`);
      if (resumed > 0) notes.push(`${resumed} chat nyangkut langsung dibalas`);
      const noteText = notes.length > 0 ? ` (${notes.join(', ')})` : '';
      return `Mode sibuk: ON.${noteText} Bot akan bantu membalas (delay ${busy.replyDelaySeconds} detik).\nKetik /aktif kalau kamu sudah senggang.`;
    }
    case 'busy_off': {
      busy.setManualBusy(false);
      const cancelled = busy.cancelAllPending();
      cancelAllPendingCalls();
      const suffix = busy.isScheduleActive()
        ? '\nCatatan: jam sekarang masih masuk jadwal ACTIVE_HOURS, jadi bot tetap aktif sampai jadwal selesai.'
        : '';
      return `Mode sibuk: OFF.${cancelled > 0 ? ` (${cancelled} antrean dibatalkan)` : ''}${suffix}`;
    }
    case 'resume': {
      const cleared = busy.clearPauses();
      if (!busy.isBusy()) {
        return `Pause dibuka (${cleared} chat). Mode sibuk sedang OFF — ketik /sibuk dulu kalau mau bot mulai membalas.`;
      }
      const resumed = resumeStuckChats();
      if (resumed > 0) {
        const pauseNote = cleared > 0 ? ` (pause dibuka: ${cleared} chat)` : '';
        return `Resume aktif: ${resumed} chat yang nyangkut/antre sedang dibalas sekarang${pauseNote}.`;
      }
      return `Resume aktif: pause dibuka (${cleared} chat), tidak ada chat yang nyangkut.`;
    }
    case 'status':
      return busy.statusSummary();
    case 'help':
      return COMMAND_HELP;
    default:
      return null;
  }
}

async function flushReply({ jid, memoryKey, combinedText, images = [], revision }) {
  if (!busy.isBusy() || busy.isChatPaused(jid) || busy.getRevision(jid) !== revision) {
    return;
  }
  if (!isConnected) {
    busy.holdMessage({ jid, memoryKey, text: combinedText, images });
    console.log('[hold] WhatsApp belum terhubung, pesan ditahan untuk /resume:', jid);
    return;
  }
  if (busy.inFlight.has(jid)) {
    busy.scheduleReply({ jid, memoryKey, text: combinedText, images, onFlush: flushReply });
    return;
  }

  busy.inFlight.add(jid);
  let sentBubbles = 0;
  try {
    try {
      await sock?.sendPresenceUpdate('composing', jid);
    } catch {
      // Typing indicator hanya bonus.
    }

    const reply = await generateReply(memoryKey, combinedText, { images });

    // Cek ulang kalau kamu membalas manual atau mematikan mode sibuk saat AI berpikir.
    if (!busy.isBusy() || busy.isChatPaused(jid) || busy.getRevision(jid) !== revision) {
      console.log('[skip] balasan AI dibatalkan karena status berubah:', jid);
      return;
    }
    if (!isConnected) {
      busy.holdMessage({ jid, memoryKey, text: combinedText, images });
      console.log('[hold] koneksi terputus sebelum kirim, pesan ditahan untuk /resume:', jid);
      return;
    }

    sentBubbles = await sendBubbles(jid, reply, revision, (n) => {
      sentBubbles = n;
    });
    console.log('[ai] balasan terkirim:', {
      to: jid,
      bubbles: sentBubbles,
      images: images.length,
      length: reply.length,
    });
  } catch (err) {
    console.error('[ai] gagal memproses pesan:', err.message);
    if (sentBubbles === 0 && busy.isBusy() && !busy.isChatPaused(jid) && busy.getRevision(jid) === revision) {
      busy.holdMessage({ jid, memoryKey, text: combinedText, images });
      console.log('[hold] gagal kirim, pesan disimpan supaya bisa diulang pakai /resume:', jid);
    }
  } finally {
    busy.inFlight.delete(jid);
    try {
      await sock?.sendPresenceUpdate('paused', jid);
    } catch {
      // Abaikan.
    }
  }
}

async function handleMissedCallReply({ jid, memoryKey, isVideo, revision }) {
  if (
    !isConnected ||
    !busy.isBusy() ||
    busy.isChatPaused(jid) ||
    busy.getRevision(jid) !== revision ||
    callTracker.isInCooldown(jid)
  ) {
    return;
  }
  // Jika penelepon sudah langsung chat dan sedang antre/diproses, tidak perlu kirim pesan missed call terpisah.
  if (busy.pending.has(jid) || busy.inFlight.has(jid)) {
    return;
  }

  busy.inFlight.add(jid);
  try {
    callTracker.markReplied(jid);
    const callType = isVideo ? 'video call' : 'telepon';
    try {
      await sock?.sendPresenceUpdate('composing', jid);
    } catch {
      // Typing indicator hanya bonus.
    }

    let reply;
    try {
      reply = await generateReply(
        memoryKey,
        `[sistem: orang ini baru saja ${callType} di WhatsApp tapi tidak terjawab. balas singkat & natural bahwa kamu lagi belum bisa angkat, suruh chat aja dulu]`,
        { memoryUserText: `[${callType} tak terjawab]` }
      );
    } catch (err) {
      console.warn('[call] fallback balasan default karena AI gagal:', err.message);
      reply = `sori lg gabisa angkat ${callType} nih, kenapa? chat aja dulu`;
    }

    if (!isConnected || !busy.isBusy() || busy.isChatPaused(jid) || busy.getRevision(jid) !== revision) {
      console.log('[skip] balasan missed call dibatalkan karena status berubah:', jid);
      return;
    }

    const sentBubbles = await sendBubbles(jid, reply, revision);
    console.log('[call] balasan missed call terkirim:', { to: jid, callType, bubbles: sentBubbles });
  } catch (err) {
    console.error('[call] gagal membalas missed call:', err.message);
  } finally {
    busy.inFlight.delete(jid);
    try {
      await sock?.sendPresenceUpdate('paused', jid);
    } catch {
      // Abaikan.
    }
  }
}

async function handleIncomingCalls(calls) {
  if (!config.missedCallReply) return;
  const owner = { id: sock?.user?.id, lid: sock?.user?.lid };

  for (const call of calls ?? []) {
    try {
      const missed = callTracker.handleCallEvent(call);
      if (!missed) continue;
      if (!isConnected || !busy.isBusy()) continue;
      if (isIgnoredRemoteJid(missed.rawJid)) continue;
      if (isSelfJid(missed.rawJid, owner) || isSelfJid(missed.from, owner)) continue;
      if (busy.isChatPaused(missed.chatJid)) continue;

      const phone = await resolvePhoneForFilter(missed.rawJid, missed.callerPn || missed.from);
      if (!isPhoneAllowed(phone, config)) {
        console.log('[call] nomor tidak masuk filter:', phone || missed.chatJid);
        continue;
      }

      const memoryKey = phone || missed.chatJid;
      const revision = busy.getRevision(missed.chatJid);
      cancelPendingCall(missed.chatJid);

      const delayMs = config.missedCallDelaySeconds * 1000;
      const timer = setTimeout(() => {
        pendingCallTimers.delete(missed.chatJid);
        void handleMissedCallReply({
          jid: missed.chatJid,
          memoryKey,
          isVideo: missed.isVideo,
          revision,
        });
      }, delayMs);

      pendingCallTimers.set(missed.chatJid, timer);
      console.log('[call] missed call terdeteksi, menjadwalkan balasan:', {
        from: memoryKey,
        isVideo: missed.isVideo,
        delaySeconds: config.missedCallDelaySeconds,
      });
    } catch (err) {
      console.error('[call] gagal memproses event panggilan:', err.message);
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

      const chatJid = canonicalJid(remoteJid);
      const isSelf = isSelfJid(remoteJid, owner) || isSelfJid(remoteJidAlt, owner);

      if (msg.key.fromMe) {
        if (isSelf) {
          const text = extractTextFromMessage(msg.message);
          const cmd = parseCommand(text, { allowPlain: false });
          if (!cmd) continue;
          const output = executeCommand(cmd);
          if (output) {
            console.log(`[cmd] ${typeof cmd === 'object' ? cmd.type : cmd}\n${output}`);
            await sendText(remoteJid, output);
          }
          continue;
        }

        // Abaikan pesan sistem/protocol/sync/reaksi agar tidak salah memicu auto-pause.
        if (!isActualOwnerReply(msg.message)) continue;

        // Pemilik membalas manual di chat orang lain → batalkan antrean & pause bot di chat ini saja.
        const hadPending = busy.pending.has(chatJid) || cancelPendingCall(chatJid);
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

      if (isSelf) continue;

      const media = inspectMessageMedia(msg.message);
      if (media.kind === 'none') continue;

      const phone = await resolvePhoneForFilter(remoteJid, remoteJidAlt);
      if (!isPhoneAllowed(phone, config)) {
        console.log('[skip] nomor tidak masuk filter:', phone || chatJid);
        continue;
      }

      if (!busy.isBusy()) {
        console.log('[skip] mode sibuk OFF:', { from: phone || chatJid });
        continue;
      }

      let text = media.text;
      const images = [];

      if (media.kind === 'image') {
        const dataUrl = await downloadImageAsDataUrl(msg, media);
        if (dataUrl) {
          images.push({ dataUrl, mimeType: media.mimetype });
          text = media.text ? `[mengirim foto] ${media.text}` : '[mengirim foto]';
        } else {
          text = media.text
            ? `[mengirim foto, belum bisa dibuka] ${media.text}`
            : '[mengirim foto, belum bisa dibuka sekarang]';
        }
      } else if (media.kind === 'audio') {
        // Tanpa transkrip agar hemat token — cukup beri konteks ringan ke AI.
        const dur = media.seconds > 0 ? ` ${media.seconds} dtk` : '';
        text = media.isPtt
          ? `[mengirim voice note${dur}, belum bisa didengerin sekarang]`
          : `[mengirim audio${dur}, belum bisa diputar sekarang]`;
      }

      if (!text) continue;

      const memoryKey = phone || chatJid;
      if (busy.isChatPaused(chatJid)) {
        const held = busy.holdMessage({ jid: chatJid, memoryKey, text, images });
        console.log('[hold] chat sedang di-pause, pesan ditahan untuk /resume:', {
          from: memoryKey,
          kind: media.kind,
          heldMessages: held.count,
          images: held.images,
          preview: text.slice(0, 60),
        });
        continue;
      }

      const queued = busy.scheduleReply({
        jid: chatJid,
        memoryKey,
        text,
        images,
        onFlush: (payload) => void flushReply(payload),
      });
      console.log('[queue] pesan dijadwalkan:', {
        from: memoryKey,
        kind: media.kind,
        buffered: queued.count,
        images: queued.images,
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
    logger: silentLogger,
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
      console.log('Ketik "sibuk", "aktif", "status", "resume", atau "info" di terminal ini (atau pakai /info di chat sendiri).\n');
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
  sock.ev.on('call', (calls) => void handleIncomingCalls(calls));
}

function setupTerminalCommands() {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  rl.on('line', (line) => {
    const cmd = parseCommand(line, { allowPlain: true });
    if (!cmd) {
      if (line.trim()) console.log('Perintah tidak dikenal. Ketik "info" untuk melihat daftar perintah.');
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
