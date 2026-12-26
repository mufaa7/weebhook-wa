import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BusyController,
  MissedCallTracker,
  canonicalJid,
  extractTextFromMessage,
  inspectMessageMedia,
  isActualOwnerReply,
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

test('isActualOwnerReply only matches real replies and ignores protocol/sync/reaction events', () => {
  assert.equal(isActualOwnerReply({ conversation: 'iya bentar' }), true);
  assert.equal(isActualOwnerReply({ extendedTextMessage: { text: 'oke' } }), true);
  assert.equal(isActualOwnerReply({ ephemeralMessage: { message: { imageMessage: {} } } }), true);
  assert.equal(isActualOwnerReply({ audioMessage: { ptt: true } }), true);
  assert.equal(isActualOwnerReply({ stickerMessage: {} }), true);
  assert.equal(isActualOwnerReply({ protocolMessage: { type: 0 } }), false);
  assert.equal(isActualOwnerReply({ senderKeyDistributionMessage: {} }), false);
  assert.equal(isActualOwnerReply({ reactionMessage: { text: '👍' } }), false);
  assert.equal(isActualOwnerReply({ messageContextInfo: {} }), false);
  assert.equal(isActualOwnerReply(null), false);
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

test('BusyController setManualBusy(true) automatically clears active chat pauses', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-busy-resume-test-'));
  try {
    const stateFile = join(dir, 'state.json');
    let fakeNow = Date.parse('2026-12-25T10:00:00Z');
    const ctrl = new BusyController({
      stateFile,
      defaultBusyMode: true,
      ownerPauseMinutes: 60,
      now: () => fakeNow,
    });

    ctrl.pauseChat('a@s.whatsapp.net');
    ctrl.pauseChat('b@s.whatsapp.net');
    assert.equal(ctrl.isChatPaused('a@s.whatsapp.net'), true);
    assert.equal(ctrl.isChatPaused('b@s.whatsapp.net'), true);

    // Sending /sibuk while already busy clears all active pauses immediately.
    const cleared = ctrl.setManualBusy(true);
    assert.equal(cleared, 2);
    assert.equal(ctrl.isChatPaused('a@s.whatsapp.net'), false);
    assert.equal(ctrl.isChatPaused('b@s.whatsapp.net'), false);

    // Persisted state also has pauses cleared.
    const reloaded = new BusyController({ stateFile, defaultBusyMode: false, now: () => fakeNow });
    assert.equal(reloaded.isChatPaused('a@s.whatsapp.net'), false);
    assert.equal(reloaded.isChatPaused('b@s.whatsapp.net'), false);

    // Expired pauses are not counted as cleared.
    ctrl.pauseChat('c@s.whatsapp.net');
    fakeNow += 61 * 60_000;
    assert.equal(ctrl.setManualBusy(true), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseCommand supports /info in self-chat and info in terminal', () => {
  assert.equal(parseCommand('/info'), 'help');
  assert.equal(parseCommand('info'), null);
  assert.equal(parseCommand('info', { allowPlain: true }), 'help');
});

test('inspectMessageMedia detects images, voice notes, text, and ignores stickers', () => {
  const img = inspectMessageMedia({
    ephemeralMessage: {
      message: {
        imageMessage: { caption: ' liat ini ', mimetype: 'image/png', fileLength: { low: 12345 } },
      },
    },
  });
  assert.deepEqual(img, {
    kind: 'image',
    text: 'liat ini',
    mimetype: 'image/png',
    fileLength: 12345,
    seconds: 0,
    isPtt: false,
  });

  const vn = inspectMessageMedia({
    audioMessage: { ptt: true, seconds: 14, mimetype: 'audio/ogg; codecs=opus', fileLength: 4000 },
  });
  assert.deepEqual(vn, {
    kind: 'audio',
    text: '',
    mimetype: 'audio/ogg; codecs=opus',
    fileLength: 4000,
    seconds: 14,
    isPtt: true,
  });

  assert.equal(inspectMessageMedia({ conversation: 'halo' }).kind, 'text');
  assert.equal(inspectMessageMedia({ stickerMessage: {} }).kind, 'none');
});

test('BusyController batches images across debounced messages and caps at 2', async () => {
  const ctrl = new BusyController({ defaultBusyMode: true, replyDelaySeconds: 0.05 });
  const flushed = [];
  for (let i = 1; i <= 3; i++) {
    ctrl.scheduleReply({
      jid: 'x@s.whatsapp.net',
      memoryKey: 'x',
      text: `[mengirim foto] #${i}`,
      images: [{ dataUrl: `data:image/jpeg;base64,img${i}`, mimeType: 'image/jpeg' }],
      onFlush: (p) => flushed.push(p),
    });
  }
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(flushed.length, 1);
  assert.equal(flushed[0].images.length, 2);
  assert.equal(flushed[0].images[0].dataUrl, 'data:image/jpeg;base64,img2');
  assert.equal(flushed[0].images[1].dataUrl, 'data:image/jpeg;base64,img3');
});

test('BusyController holds paused messages and drains/flushes them on resume', async () => {
  let fakeNow = Date.parse('2026-12-26T10:00:00Z');
  const ctrl = new BusyController({
    defaultBusyMode: true,
    ownerPauseMinutes: 60,
    replyDelaySeconds: 10,
    now: () => fakeNow,
  });

  // Messages arriving while paused are held and merged, then drained on /resume.
  ctrl.pauseChat('a@s.whatsapp.net');
  ctrl.holdMessage({ jid: 'a@s.whatsapp.net', memoryKey: '628111', text: 'oi' });
  ctrl.holdMessage({
    jid: 'a@s.whatsapp.net',
    memoryKey: '628111',
    text: 'jadi ga?',
    images: [{ dataUrl: 'data:image/jpeg;base64,abc', mimeType: 'image/jpeg' }],
  });
  assert.equal(ctrl.heldCount(), 1);
  assert.match(ctrl.statusSummary(), /Chat nyangkut menunggu \/resume: 1/);

  // Manual reply to another paused chat clears its held buffer.
  ctrl.pauseChat('b@s.whatsapp.net');
  ctrl.holdMessage({ jid: 'b@s.whatsapp.net', memoryKey: '628222', text: 'tes' });
  ctrl.pauseChat('b@s.whatsapp.net');
  assert.equal(ctrl.heldCount(), 1);

  ctrl.clearPauses();
  const drained = ctrl.drainHeld();
  assert.equal(drained.length, 1);
  assert.equal(drained[0].jid, 'a@s.whatsapp.net');
  assert.equal(drained[0].combinedText, 'oi\njadi ga?');
  assert.equal(drained[0].images.length, 1);
  assert.equal(ctrl.heldCount(), 0);

  // Pending delayed replies are immediately flushed by flushAllPending without timer firing later.
  let timerFired = 0;
  ctrl.scheduleReply({
    jid: 'c@s.whatsapp.net',
    memoryKey: '628333',
    text: 'halo',
    onFlush: () => {
      timerFired += 1;
    },
  });
  const flushedPending = ctrl.flushAllPending();
  assert.equal(flushedPending.length, 1);
  assert.equal(flushedPending[0].combinedText, 'halo');
  assert.equal(ctrl.pending.size, 0);
  assert.equal(timerFired, 0);

  // Held messages expire after 2 hours and are cleared when turning busy OFF.
  ctrl.holdMessage({ jid: 'd@s.whatsapp.net', memoryKey: '628444', text: 'lama' });
  fakeNow += 2 * 60 * 60_000 + 1000;
  assert.equal(ctrl.heldCount(), 0);

  ctrl.holdMessage({ jid: 'e@s.whatsapp.net', memoryKey: '628555', text: 'baru' });
  ctrl.setManualBusy(false);
  assert.equal(ctrl.heldCount(), 0);
});

test('MissedCallTracker triggers once for missed calls, skips answered/offline/group calls, and enforces cooldown', () => {
  let fakeNow = Date.parse('2026-12-25T10:00:00Z');
  const tracker = new MissedCallTracker({ cooldownMinutes: 10, now: () => fakeNow });

  // Offline and group calls are ignored.
  assert.equal(
    tracker.handleCallEvent({ id: 'c0', from: '62811@s.whatsapp.net', status: 'timeout', offline: true }),
    null
  );
  assert.equal(
    tracker.handleCallEvent({ id: 'c1', from: '62811@s.whatsapp.net', status: 'timeout', isGroup: true }),
    null
  );

  // Answered call followed by terminate must NOT trigger missed call.
  assert.equal(
    tracker.handleCallEvent({ id: 'c2', from: '62811@s.whatsapp.net', status: 'offer', offline: false }),
    null
  );
  assert.equal(
    tracker.handleCallEvent({ id: 'c2', from: '62811@s.whatsapp.net', status: 'accept', offline: false }),
    null
  );
  assert.equal(
    tracker.handleCallEvent({ id: 'c2', from: '62811@s.whatsapp.net', status: 'terminate', offline: false }),
    null
  );

  // Unanswered call: offer -> timeout triggers once; duplicate terminate for same callId is ignored.
  assert.equal(
    tracker.handleCallEvent({
      id: 'c3',
      from: '62822:4@s.whatsapp.net',
      chatId: '62822@s.whatsapp.net',
      status: 'offer',
      isVideo: true,
      offline: false,
    }),
    null
  );
  const missed = tracker.handleCallEvent({
    id: 'c3',
    from: '62822:4@s.whatsapp.net',
    chatId: '62822@s.whatsapp.net',
    status: 'timeout',
    offline: false,
  });
  assert.ok(missed);
  assert.equal(missed.chatJid, '62822@s.whatsapp.net');
  assert.equal(missed.isVideo, true);
  assert.equal(
    tracker.handleCallEvent({
      id: 'c3',
      from: '62822:4@s.whatsapp.net',
      chatId: '62822@s.whatsapp.net',
      status: 'terminate',
      offline: false,
    }),
    null
  );

  // Cooldown suppresses repeated missed calls within 10 minutes.
  tracker.markReplied(missed.chatJid);
  assert.equal(
    tracker.handleCallEvent({
      id: 'c4',
      from: '62822@s.whatsapp.net',
      status: 'timeout',
      offline: false,
    }),
    null
  );

  // After cooldown expires, new missed call triggers again.
  fakeNow += 11 * 60_000;
  const missedAfter = tracker.handleCallEvent({
    id: 'c5',
    from: '62822@s.whatsapp.net',
    status: 'terminate',
    offline: false,
  });
  assert.ok(missedAfter);
  assert.equal(missedAfter.callId, 'c5');
});
