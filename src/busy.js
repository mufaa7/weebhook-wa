import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { normalizePhone } from './config.js';

// Parse rentang jam "HH:MM-HH:MM" menjadi menit sejak tengah malam.
export function parseActiveHours(spec) {
  const match = String(spec ?? '').trim().match(/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/);
  if (!match) return null;
  const [, sh, sm, eh, em] = match.map(Number);
  if (sh > 23 || eh > 23 || sm > 59 || em > 59) return null;
  return { start: sh * 60 + sm, end: eh * 60 + em };
}

// Cek apakah waktu lokal sekarang berada di dalam jadwal ACTIVE_HOURS.
// Mendukung jadwal lintas tengah malam seperti "22:00-07:00".
export function isWithinActiveHours(spec, date = new Date()) {
  const range = parseActiveHours(spec);
  if (!range) return false;
  if (range.start === range.end) return true;
  const nowMin = date.getHours() * 60 + date.getMinutes();
  if (range.start < range.end) {
    return nowMin >= range.start && nowMin < range.end;
  }
  return nowMin >= range.start || nowMin < range.end;
}

export function isPhoneAllowed(phone, { allowedNumbers = [], ignoreNumbers = [] } = {}) {
  const normalized = normalizePhone(phone);
  if (normalized && ignoreNumbers.includes(normalized)) return false;
  if (allowedNumbers.length === 0) return true;
  return Boolean(normalized) && allowedNumbers.includes(normalized);
}

// Ekstrak nomor/user part dari JID seperti "628123456:12@s.whatsapp.net".
export function jidUser(jid) {
  if (!jid) return '';
  return String(jid).split('@')[0].split(':')[0];
}

// Normalisasi JID untuk perbandingan identitas (hapus suffix perangkat ":12").
export function canonicalJid(jid) {
  if (!jid) return '';
  const [left, domain] = String(jid).split('@');
  if (!domain) return left.split(':')[0];
  return `${left.split(':')[0]}@${domain}`;
}

export function isSelfJid(jid, owner = {}) {
  const target = canonicalJid(jid);
  if (!target) return false;
  const ownerId = canonicalJid(owner.id);
  const ownerLid = canonicalJid(owner.lid);
  if (ownerId && target === ownerId) return true;
  if (ownerLid && target === ownerLid) return true;
  return false;
}

export function splitReplyBubbles(reply, maxBubbles = 2) {
  const parts = String(reply ?? '')
    .split('||')
    .map((part) => part.trim().replace(/^["“”]+|["“”]+$/g, '').replace(/\.+$/, '').trim())
    .filter(Boolean);
  if (parts.length <= maxBubbles) return parts;
  return [
    ...parts.slice(0, maxBubbles - 1),
    parts.slice(maxBubbles - 1).join(' '),
  ];
}

export function extractTextFromMessage(message) {
  if (!message) return '';
  const unwrapped =
    message.ephemeralMessage?.message ??
    message.viewOnceMessage?.message ??
    message.viewOnceMessageV2?.message ??
    message.documentWithCaptionMessage?.message ??
    message;
  return (
    unwrapped.conversation ??
    unwrapped.extendedTextMessage?.text ??
    unwrapped.imageMessage?.caption ??
    unwrapped.videoMessage?.caption ??
    ''
  ).trim();
}

export function loadState(filePath, defaults = {}) {
  const defaultBusyMode = typeof defaults === 'boolean' ? defaults : Boolean(defaults.defaultBusyMode);
  const defaultReplyDelaySeconds =
    typeof defaults === 'object' && defaults !== null ? defaults.defaultReplyDelaySeconds : undefined;
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8'));
    const savedDelay =
      typeof raw.replyDelaySeconds === 'number' &&
      Number.isFinite(raw.replyDelaySeconds) &&
      raw.replyDelaySeconds >= 0
        ? raw.replyDelaySeconds
        : defaultReplyDelaySeconds;
    return {
      manualBusy: typeof raw.manualBusy === 'boolean' ? raw.manualBusy : defaultBusyMode,
      pausedUntil: raw.pausedUntil && typeof raw.pausedUntil === 'object' ? raw.pausedUntil : {},
      ...(savedDelay !== undefined ? { replyDelaySeconds: savedDelay } : {}),
    };
  } catch {
    return {
      manualBusy: defaultBusyMode,
      pausedUntil: {},
      ...(defaultReplyDelaySeconds !== undefined
        ? { replyDelaySeconds: defaultReplyDelaySeconds }
        : {}),
    };
  }
}

export function saveState(filePath, state) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(state, null, 2), 'utf8');
}

export class BusyController {
  constructor({
    stateFile = null,
    defaultBusyMode = false,
    activeHours = '',
    ownerPauseMinutes = 60,
    replyDelaySeconds = 30,
    now = () => Date.now(),
  } = {}) {
    this.stateFile = stateFile;
    this.activeHours = activeHours;
    this.ownerPauseMinutes = ownerPauseMinutes;
    this.now = now;
    this.state = stateFile
      ? loadState(stateFile, { defaultBusyMode, defaultReplyDelaySeconds: replyDelaySeconds })
      : { manualBusy: defaultBusyMode, pausedUntil: {}, replyDelaySeconds };
    this.replyDelaySeconds = this.state.replyDelaySeconds ?? replyDelaySeconds;
    this.pending = new Map(); // jid -> { timer, texts: string[], memoryKey }
    this.inFlight = new Set(); // jid yang sedang memanggil AI
    this.revision = new Map(); // jid -> counter pembatalan saat pemilik membalas manual
  }

  _persist() {
    if (!this.stateFile) return;
    this.pruneExpiredPauses();
    saveState(this.stateFile, this.state);
  }

  pruneExpiredPauses() {
    const t = this.now();
    for (const [jid, until] of Object.entries(this.state.pausedUntil)) {
      if (until <= t) delete this.state.pausedUntil[jid];
    }
  }

  isScheduleActive(date = new Date(this.now())) {
    return isWithinActiveHours(this.activeHours, date);
  }

  isBusy(date = new Date(this.now())) {
    return this.state.manualBusy || this.isScheduleActive(date);
  }

  isChatPaused(jid) {
    const until = this.state.pausedUntil[jid];
    if (!until) return false;
    if (until <= this.now()) {
      delete this.state.pausedUntil[jid];
      return false;
    }
    return true;
  }

  setManualBusy(enabled) {
    this.state.manualBusy = Boolean(enabled);
    if (!this.isBusy()) {
      this.cancelAllPending();
    }
    this._persist();
  }

  setReplyDelay(seconds) {
    const value = Math.max(0, Math.min(3600, Math.round(Number(seconds))));
    this.replyDelaySeconds = value;
    this.state.replyDelaySeconds = value;
    this._persist();
    return value;
  }

  pauseChat(jid) {
    const rev = (this.revision.get(jid) ?? 0) + 1;
    this.revision.set(jid, rev);
    this.cancelPending(jid);
    if (this.ownerPauseMinutes <= 0) return 0;
    const until = this.now() + this.ownerPauseMinutes * 60_000;
    this.state.pausedUntil[jid] = until;
    this._persist();
    return until;
  }

  clearPauses() {
    const count = Object.keys(this.state.pausedUntil).length;
    this.state.pausedUntil = {};
    this._persist();
    return count;
  }

  cancelPending(jid) {
    const entry = this.pending.get(jid);
    if (!entry) return false;
    clearTimeout(entry.timer);
    this.pending.delete(jid);
    return true;
  }

  cancelAllPending() {
    const count = this.pending.size;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
    }
    this.pending.clear();
    return count;
  }

  getRevision(jid) {
    return this.revision.get(jid) ?? 0;
  }

  // Jadwalkan balasan (debounce): beberapa pesan beruntun digabung jadi 1 balasan.
  scheduleReply({ jid, memoryKey, text, onFlush }) {
    const existing = this.pending.get(jid);
    const texts = existing ? [...existing.texts, text] : [text];
    if (existing) clearTimeout(existing.timer);

    const revAtSchedule = this.getRevision(jid);
    const delayMs = this.replyDelaySeconds * 1000;
    const timer = setTimeout(() => {
      const current = this.pending.get(jid);
      this.pending.delete(jid);
      if (!current) return;
      if (!this.isBusy() || this.isChatPaused(jid) || this.getRevision(jid) !== revAtSchedule) {
        return;
      }
      onFlush({
        jid,
        memoryKey: current.memoryKey,
        combinedText: current.texts.join('\n'),
        revision: revAtSchedule,
      });
    }, delayMs);

    this.pending.set(jid, { timer, texts, memoryKey });
    return { count: texts.length, delaySeconds: this.replyDelaySeconds };
  }

  statusSummary() {
    this.pruneExpiredPauses();
    const scheduleActive = this.isScheduleActive();
    const effective = this.isBusy();
    const lines = [
      `Status bot: ${effective ? 'AKTIF (Mode Sibuk)' : 'DIAM (Standby)'}`,
      `- Toggle manual: ${this.state.manualBusy ? 'ON' : 'OFF'}`,
      `- Jadwal otomatis: ${this.activeHours || 'belum diatur'}${this.activeHours ? (scheduleActive ? ' (sedang masuk jadwal)' : ' (di luar jadwal)') : ''}`,
      `- Delay balas: ${this.replyDelaySeconds} detik`,
      `- Auto-pause setelah kamu balas manual: ${this.ownerPauseMinutes} menit`,
      `- Chat sedang di-pause: ${Object.keys(this.state.pausedUntil).length}`,
      `- Antrean menunggu dibalas: ${this.pending.size}`,
    ];
    return lines.join('\n');
  }
}

export function parseCommand(text, { allowPlain = false } = {}) {
  const raw = String(text ?? '').trim().toLowerCase();
  if (raw === '/sibuk' || raw === '/busy on' || raw === '/on') return 'busy_on';
  if (raw === '/aktif' || raw === '/santai' || raw === '/busy off' || raw === '/off') return 'busy_off';
  if (raw === '/status') return 'status';
  if (raw === '/resume') return 'resume';
  if (raw === '/help' || raw === '/menu') return 'help';

  const delayMatch = raw.match(
    allowPlain ? /^\/?delay(?:\s*[,=\s]\s*(.*))?$/ : /^\/delay(?:\s*[,=\s]\s*(.*))?$/
  );
  if (delayMatch) {
    const arg = (delayMatch[1] ?? '').trim();
    if (!arg) return { type: 'show_delay' };
    if (!/^\d+$/.test(arg)) return { type: 'invalid_delay' };
    const seconds = Number(arg);
    if (seconds < 0 || seconds > 3600) return { type: 'invalid_delay' };
    return { type: 'set_delay', seconds };
  }

  if (allowPlain) {
    if (raw === 'sibuk' || raw === 'on') return 'busy_on';
    if (raw === 'aktif' || raw === 'santai' || raw === 'off') return 'busy_off';
    if (raw === 'status') return 'status';
    if (raw === 'resume') return 'resume';
    if (raw === 'help' || raw === 'menu') return 'help';
  }
  return null;
}

export const COMMAND_HELP = [
  'Perintah bot (kirim di chat sendiri atau ketik di terminal):',
  '- /sibuk       → nyalakan mode sibuk (AI bantu balas)',
  '- /aktif       → matikan mode sibuk (AI diam)',
  '- /delay,25    → ubah delay balas jadi 25 detik (0–3600; boleh juga /delay 25)',
  '- /delay       → lihat delay balas saat ini',
  '- /status      → cek status bot sekarang',
  '- /resume      → hapus semua pause sementara per chat',
  '- /help        → tampilkan daftar perintah ini',
].join('\n');
