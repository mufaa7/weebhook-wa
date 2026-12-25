import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BusyController,
  canonicalJid,
  extractTextFromMessage,
  isPhoneAllowed,
  isSelfJid,
  isWithinActiveHours,
  parseCommand,
  splitReplyBubbles,
} from './busy.js';

test('isWithinActiveHours supports normal and overnight ranges', () => {
  const morning = new Date(2026, 11, 25, 10, 30);
  const night = new Date(2026, 11, 25, 23, 0);
  const early = new Date(2026, 11, 26, 6, 59);
  const noon = new Date(2026, 11, 25, 12, 0);

  assert.equal(isWithinActiveHours('09:00-17:00', morning), true);
  assert.equal(isWithinActiveHours('09:00-17:00', night), false);
  assert.equal(isWithinActiveHours('22:00-07:00', night), true);
  assert.equal(isWithinActiveHours('22:00-07:00', early), true);
  assert.equal(isWithinActiveHours('22:00-07:00', noon), false);
  assert.equal(isWithinActiveHours('', morning), false);
});

test('isPhoneAllowed respects allowlist and ignorelist with Indonesian normalization', () => {
  assert.equal(isPhoneAllowed('0812-3456-7890', { ignoreNumbers: ['6281234567890'] }), false);
  assert.equal(isPhoneAllowed('628999999999', { allowedNumbers: ['628111111111'] }), false);
  assert.equal(isPhoneAllowed('08111111111', { allowedNumbers: ['628111111111'] }), true);
  assert.equal(isPhoneAllowed('628999999999', { allowedNumbers: [], ignoreNumbers: [] }), true);
});

test('JID helpers and self-chat detection work with device suffixes and LIDs', () => {
  assert.equal(canonicalJid('628123456789:12@s.whatsapp.net'), '628123456789@s.whatsapp.net');
  const owner = { id: '628123456789:3@s.whatsapp.net', lid: '99887766:1@lid' };
  assert.equal(isSelfJid('628123456789@s.whatsapp.net', owner), true);
  assert.equal(isSelfJid('99887766@lid', owner), true);
  assert.equal(isSelfJid('628000000000@s.whatsapp.net', owner), false);
});

test('extractTextFromMessage unwraps ephemeral messages', () => {
  assert.equal(extractTextFromMessage({ conversation: ' halo ' }), 'halo');
  assert.equal(
    extractTextFromMessage({ ephemeralMessage: { message: { extendedTextMessage: { text: 'hai' } } } }),
    'hai'
  );
  assert.equal(extractTextFromMessage({ stickerMessage: {} }), '');
});

test('splitReplyBubbles splits on ||, caps bubbles, and strips trailing dots/quotes', () => {
  assert.deepEqual(splitReplyBubbles('"lahh.||bentar ya lg ribet."'), ['lahh', 'bentar ya lg ribet']);
  assert.deepEqual(splitReplyBubbles('satu||dua||tiga'), ['satu', 'dua tiga']);
  assert.deepEqual(splitReplyBubbles('iyaa'), ['iyaa']);
  assert.deepEqual(splitReplyBubbles(' || '), []);
});

test('parseCommand requires slash in self-chat and allows plain words in terminal', () => {
  assert.equal(parseCommand('/sibuk'), 'busy_on');
  assert.equal(parseCommand('sibuk'), null);
  assert.equal(parseCommand('sibuk', { allowPlain: true }), 'busy_on');
  assert.equal(parseCommand('/aktif'), 'busy_off');
  assert.equal(parseCommand('aktif', { allowPlain: true }), 'busy_off');
  assert.equal(parseCommand('/status'), 'status');
});

test('parseCommand supports delay commands and validates range', () => {
  assert.deepEqual(parseCommand('/delay,25'), { type: 'set_delay', seconds: 25 });
  assert.deepEqual(parseCommand('/delay 25'), { type: 'set_delay', seconds: 25 });
  assert.deepEqual(parseCommand('/delay=0'), { type: 'set_delay', seconds: 0 });
  assert.deepEqual(parseCommand('/delay, 120'), { type: 'set_delay', seconds: 120 });
  assert.deepEqual(parseCommand('/delay'), { type: 'show_delay' });
  assert.equal(parseCommand('delay,25'), null);
  assert.deepEqual(parseCommand('delay 15', { allowPlain: true }), { type: 'set_delay', seconds: 15 });
  assert.deepEqual(parseCommand('/delay,abc'), { type: 'invalid_delay' });
  assert.deepEqual(parseCommand('/delay,9999'), { type: 'invalid_delay' });
});

test('BusyController persists replyDelaySeconds override across reload', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-delay-test-'));
  try {
    const stateFile = join(dir, 'state.json');
    const ctrl = new BusyController({ stateFile, replyDelaySeconds: 30 });
    assert.equal(ctrl.replyDelaySeconds, 30);
    assert.equal(ctrl.setReplyDelay(25), 25);

    const reloaded = new BusyController({ stateFile, replyDelaySeconds: 30 });
    assert.equal(reloaded.replyDelaySeconds, 25);
    assert.match(reloaded.statusSummary(), /Delay balas: 25 detik/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('BusyController debounces messages, cancels on manual reply, pauses, and persists state', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-busy-test-'));
  try {
    const stateFile = join(dir, 'state.json');
    let fakeNow = Date.parse('2026-12-25T10:00:00Z');
    const ctrl = new BusyController({
      stateFile,
      defaultBusyMode: false,
      ownerPauseMinutes: 30,
      replyDelaySeconds: 0.05,
      now: () => fakeNow,
    });

    assert.equal(ctrl.isBusy(), false);
    ctrl.setManualBusy(true);
    assert.equal(ctrl.isBusy(), true);

    // Reload from disk verifies persistence.
    const reloaded = new BusyController({ stateFile, defaultBusyMode: false, now: () => fakeNow });
    assert.equal(reloaded.isBusy(), true);

    const flushed = [];
    ctrl.scheduleReply({
      jid: 'a@s.whatsapp.net',
      memoryKey: 'a',
      text: 'woi',
      onFlush: (p) => flushed.push(p),
    });
    ctrl.scheduleReply({
      jid: 'a@s.whatsapp.net',
      memoryKey: 'a',
      text: 'lagi sibuk?',
      onFlush: (p) => flushed.push(p),
    });
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(flushed.length, 1);
    assert.equal(flushed[0].combinedText, 'woi\nlagi sibuk?');

    // Manual reply cancels pending and pauses chat until expiry.
    const cancelledFlushed = [];
    ctrl.scheduleReply({
      jid: 'b@s.whatsapp.net',
      memoryKey: 'b',
      text: 'ping',
      onFlush: (p) => cancelledFlushed.push(p),
    });
    ctrl.pauseChat('b@s.whatsapp.net');
    assert.equal(ctrl.isChatPaused('b@s.whatsapp.net'), true);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(cancelledFlushed.length, 0);

    fakeNow += 31 * 60_000;
    assert.equal(ctrl.isChatPaused('b@s.whatsapp.net'), false);

    // Turning busy off cancels queued replies.
    ctrl.scheduleReply({
      jid: 'c@s.whatsapp.net',
      memoryKey: 'c',
      text: 'tes',
      onFlush: (p) => cancelledFlushed.push(p),
    });
    ctrl.setManualBusy(false);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(cancelledFlushed.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
