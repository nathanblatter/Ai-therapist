// Browser smoke of the participant page (ai-therapist-459): the real client
// build in headless Chromium with a fake microphone, driven through each
// transport App.tsx owns. No unit test renders App, so this is the check to run
// before and after moving any of its transport code.
//
// What it pins is what the page does to the outside world: which requests it
// makes and in what order, what it sends on the call, what audio it uploads,
// and what the participant sees. It says nothing about the server, the model or
// the vendor, which are stubs (harness.ts), and it does not replace the voice
// red-team suites or a real-browser session on stage.
//
//   npx playwright install chromium-headless-shell   # once
//   npx vitest run --config scripts/app-smoke/vitest.config.ts
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHAT_OPENING, HANDOFF_OPENING, StubServer, Vendor, type Reply, type Scenario } from './harness';
import { HANDOFF_CRISIS_FIRST_MESSAGE, VOICE_RETURN_FAILED_NOTICE } from '../../src/shared/textHandoff';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-smoke-'));
/** Anything above digital silence and codec noise. */
const AUDIBLE = 0.02;

let stub: StubServer;
let origin: string;
let browser: Browser;
let context: BrowserContext;
let vendor: Vendor;
let page: Page;
let pageErrors: string[];

const until = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 15_000, interval: 50 });
const text = (value: string) => page.getByText(value).first().waitFor({ timeout: 15_000 });
const dialog = (name: string | RegExp) => page.getByRole('dialog', { name });

beforeAll(async () => {
  // The production build, in a private directory (never the checkout's dist/).
  execFileSync(process.execPath, [path.join(root, 'node_modules/vite/bin/vite.js'), 'build', '--outDir', outDir], {
    cwd: root,
    env: { ...process.env, APP: 'main', NODE_ENV: 'production' },
    stdio: 'pipe',
  });
  stub = new StubServer(outDir);
  origin = await stub.listen();
  browser = await chromium.launch({
    args: [
      '--use-fake-device-for-media-stream', // a beeping microphone
      '--use-fake-ui-for-media-stream', // permission granted
      '--autoplay-policy=no-user-gesture-required',
      // The call runs over 127.0.0.1 (harness.ts loopbackOnly).
      '--allow-loopback-in-peer-connection',
      '--disable-features=WebRtcHideLocalIpsWithMdns',
    ],
  });
});

afterAll(async () => {
  await browser?.close();
  await stub?.close();
  fs.rmSync(outDir, { recursive: true, force: true });
});

beforeEach(async () => {
  context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  // Chromium offers its loopback address only to a page allowed to use the microphone.
  await context.grantPermissions(['microphone'], { origin });
  vendor = await Vendor.open(context, origin);
  stub.answerOffer = vendor.answer;
  page = await context.newPage();
  pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  // The demo notice covers the page until acknowledged.
  await page.addInitScript(`sessionStorage.setItem('demoAck', '1')`);
  // Every microphone track and peer connection the page opens, for expectReleased.
  await page.addInitScript(`
    window.opened = { tracks: [], calls: [] };
    const getUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      const stream = await getUserMedia(constraints);
      window.opened.tracks.push(...stream.getTracks());
      return stream;
    };
    window.RTCPeerConnection = class extends RTCPeerConnection {
      constructor(...args) {
        super(...args);
        window.opened.calls.push(this);
      }
    };
  `);
});

afterEach(async () => {
  await context.close();
});

/** Load the page and press Start, through the check-in, for a scenario. */
async function start(scenario: Partial<Scenario> = {}): Promise<void> {
  stub.reset(scenario);
  await page.goto(origin);
  await page.getByRole('button', { name: 'Start new therapy session' }).click();
  if (scenario.consentAccepted === false) {
    await page.getByRole('checkbox').check();
    await page.getByRole('button', { name: 'I agree, start session' }).click();
  }
  await page.getByLabel("What's on your mind today?").fill('exams');
  await page.getByRole('button', { name: 'Start session', exact: true }).click();
}

const disconnectButton = () => page.getByRole('button', { name: /Disconnect Session/ });

async function sendTyped(message: string): Promise<void> {
  await page.getByPlaceholder('Type a message...').fill(message);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
}

/** Turn the microphone on (every ordinary session starts with it off). */
const micOn = () => page.getByRole('button', { name: 'Microphone off, click to unmute' }).click();

/** The crisis card is up with its numbers and has focus; Escape closes it. */
async function closeCrisisCard(): Promise<void> {
  const card = dialog('Support is available');
  await card.getByText('988 Suicide & Crisis Lifeline').waitFor();
  await until(async () => expect(await card.evaluate((el) => el.contains(document.activeElement))).toBe(true));
  await page.keyboard.press('Escape');
  await card.waitFor({ state: 'detached' });
}

/** The session id the page used for its log records. */
const sessionStartId = () =>
  until(() => {
    const join = stub.socketEvents.find((e) => e.event === 'session:join');
    expect(join).toBeDefined();
    return String(join!.data.sessionId);
  });

/** Holds for every scenario that ran a whole session. */
function expectClean(): void {
  expect(stub.unknown, 'requests to endpoints the stub does not know').toEqual([]);
  expect(pageErrors, 'uncaught errors on the page').toEqual([]);
}

/** Have the browser say this call's connection failed, the state a dead network ends in. */
const failConnection = (call: number) =>
  page.evaluate(`{
    const pc = window.opened.calls[${call}];
    Object.defineProperty(pc, 'connectionState', { value: 'failed', configurable: true });
    pc.dispatchEvent(new Event('connectionstatechange'));
  }`);

/** The session let go of the microphone and hung up: `calls` calls were made, none is open. */
async function expectReleased(calls: number): Promise<void> {
  await until(async () =>
    expect(
      await page.evaluate(`({
        tracks: [...new Set(window.opened.tracks.map((t) => t.readyState))],
        calls: window.opened.calls.map((c) => c.signalingState),
      })`),
    ).toEqual({ tracks: ['ended'], calls: Array(calls).fill('closed') }),
  );
}

/** A voice session's end: the one POST /end waits for the whole recording and transcript. */
async function expectVoiceEnd(sessionId: string, cause: string): Promise<void> {
  // Reported once both tracks have finished uploading.
  await until(() =>
    expect(stub.to('POST', '/api/client-events').map((r) => r.body)).toContainEqual(
      expect.objectContaining({ kind: 'audio_upload_summary', sessionId }),
    ),
  );
  const ends = stub.to('POST', `/api/sessions/${sessionId}/end`);
  // Exactly one; the page may tell the server more than the cause.
  expect(ends.map((r) => r.body)).toMatchObject([{ cause }]);
  for (const sent of [...stub.to('POST', `/api/sessions/${sessionId}/audio`), ...stub.to('POST', '/logs/batch')]) {
    expect(sent.answered, `${sent.path} answered before POST /end`).toBeLessThan(ends[0].arrived);
  }
  const types = stub
    .logRecords()
    .filter((r) => r.sessionId === sessionId)
    .map((r) => r.type);
  expect(types[0]).toBe('session_start');
  expect(types.at(-1)).toBe('session_end');
  expect(stub.uploadedPeak(sessionId, 'mixed')).toBeGreaterThan(AUDIBLE);
  expect(stub.uploadedPeak(sessionId, 'participant')).toBeGreaterThan(AUDIBLE);
}

describe('chat', () => {
  it('runs a session from consent to the post-session screen', async () => {
    await start({ consentAccepted: false, features: { voice_enabled: false } });
    await text(CHAT_OPENING);
    expect(stub.to('POST', '/api/consent/accept')).toHaveLength(1);
    expect(stub.to('POST', '/api/chat/start')[0].body).toEqual({ language: 'en', checkin: { topic: 'exams' } });
    const id = await sessionStartId();

    await sendTyped('hello there');
    await text('Smoke reply to: hello there');
    expect(stub.to('POST', '/api/chat/message')[0].body).toEqual({ sessionId: id, message: 'hello there' });

    stub.emit(id, 'session:crisis-emergency', { severity: 'high', emitId: 'smoke-1' });
    await closeCrisisCard();

    await disconnectButton().click();
    await text('Session complete');
    expect(stub.to('POST', '/api/chat/end').map((r) => r.body)).toMatchObject([
      { sessionId: id, cause: 'participant_ended' },
    ]);
    await until(() => expect(stub.socketEvents.some((e) => e.event === 'session:leave')).toBe(true));
    expectClean();
  });

  it('says what went wrong with a message, shows tool cards, and closes when the server ends the session', async () => {
    const answers: Reply[] = [
      { status: 500, json: {} },
      { status: 503, json: { error: 'database_unavailable', message: 'Smoke: try again shortly.' } },
      { status: 409, json: { error: 'session_unavailable', message: 'Smoke: this conversation is gone.' } },
      {
        json: {
          response: 'Here are some numbers.',
          toolEvents: [{ name: 'end_session' }, { name: 'unknown_tool' }, { name: 'show_resource_card', args: {} }],
        },
      },
      { json: { response: 'Goodbye for now.', sessionEnded: true } },
    ];
    await start({ features: { voice_enabled: false }, replies: { 'POST /api/chat/message': () => answers.shift()! } });
    await text(CHAT_OPENING);
    const id = await sessionStartId();

    await sendTyped('one');
    await text('Error: Failed to send message. Please try again.');
    await until(() =>
      expect(stub.to('POST', '/api/client-events').map((r) => r.body)).toContainEqual(
        expect.objectContaining({
          kind: 'chat_send_failed',
          sessionId: id,
          detail: { where: 'message', message: 'Failed to send message' },
        }),
      ),
    );
    await sendTyped('two');
    await text('Smoke: try again shortly.');
    await sendTyped('three');
    await text('Smoke: this conversation is gone.');
    expect(await page.getByText('Error: Failed to send message').count()).toBe(1);
    await sendTyped('four');
    await text('Here are some numbers.');
    await closeCrisisCard();
    expect(stub.to('POST', '/api/chat/end')).toEqual([]); // the end_session tool event is not the browser's to run
    await sendTyped('five');
    await text('Session complete');
    expect(stub.to('POST', '/api/chat/end').map((r) => r.body)).toMatchObject([
      { sessionId: id, cause: 'eligibility_end' },
    ]);
    expectClean();
  });

  it('shows why a start was refused, and starts on the next try', async () => {
    const refusals: Reply[] = [
      { status: 503, json: { message: 'Smoke: the server is busy.' } },
      { json: { alreadyActive: true, sessionId: 'someone_elses' } },
      { status: 403, json: { error: 'quiet_hours', quietHours: { startHour: 22, endHour: 6 } } },
    ];
    const tryAgain = async () => {
      await page.getByRole('button', { name: 'Start new therapy session' }).click();
      await page.getByRole('button', { name: 'Start session', exact: true }).click();
    };
    await start({ features: { voice_enabled: false }, replies: { 'POST /api/chat/start': () => refusals.shift()! } });
    await text('Smoke: the server is busy.');
    await tryAgain();
    await text('You already have an active session.');
    await tryAgain();
    await dialog('The app is resting overnight').waitFor();
    expect(stub.socketEvents.filter((e) => e.event === 'session:join')).toEqual([]);
    expect(stub.to('POST', '/api/chat/end')).toEqual([]);
    expectClean();
  });
});

describe('GPT-Live', () => {
  it('runs a call: captions, microphone, typed text, crisis card, recording, graceful close', async () => {
    await start();
    await disconnectButton().waitFor();
    const id = await sessionStartId();
    await until(() => expect(stub.to('POST', `/api/sessions/${id}/opening`)).toHaveLength(1));
    expect(stub.to('POST', '/api/live/session')[0].body).toMatchObject({
      voice: 'cedar',
      language: 'en',
      checkin: { topic: 'exams' },
    });

    // Fragments join exactly as sent; the two speakers stay separate rows.
    const delta = (role: 'input' | 'output', value: string, at: number) =>
      vendor.send(id, { type: `session.${role}_transcript.delta`, delta: value, start_ms: at, end_ms: at + 200 });
    await delta('output', 'Good ', 0);
    await delta('input', 'I feel', 100);
    await delta('output', 'morning.', 200);
    await delta('input', ' tired.', 300);
    await text('Good morning.');
    await text('I feel tired.');

    // Off by default: the vendor hears nothing until the button is pressed.
    expect((await vendor.state(id)).micPeak).toBeLessThan(AUDIBLE);
    await micOn();
    await until(async () => expect((await vendor.state(id)).micPeak).toBeGreaterThan(AUDIBLE));
    await until(() => expect(stub.uploadedPeak(id, 'participant')).toBeGreaterThan(AUDIBLE));

    await sendTyped('typed in a call');
    await until(() =>
      expect(stub.to('POST', `/api/sessions/${id}/text`).map((r) => r.body)).toEqual([{ text: 'typed in a call' }]),
    );

    stub.emit(id, 'session:crisis-emergency', { severity: 'high', emitId: 'smoke-1' });
    await closeCrisisCard();

    await disconnectButton().click();
    await text('Session complete');
    // A locked channel: session.close is the only thing the browser ever sends.
    expect((await vendor.state(id)).received.map((e) => e.type)).toEqual(['session.close']);
    await expectVoiceEnd(id, 'participant_ended');
    expect(stub.logRecords()).toContainEqual(
      expect.objectContaining({ sessionId: id, role: 'user', type: 'chat', message: 'typed in a call' }),
    );
    await expectReleased(1);
    // A finished call is over: its connection failing now is not news.
    await failConnection(0);
    await page.waitForTimeout(300);
    const events = stub.to('POST', '/api/client-events').map((r) => String(r.body.kind));
    expect(events.filter((kind) => kind.startsWith('webrtc_'))).toEqual([]);
    expectClean();
  });

  it('moves to written chat when the vendor cuts the call, and never shows the end screen', async () => {
    await start();
    await disconnectButton().waitFor();
    const id = await sessionStartId();
    await page.evaluate(`
      window.sawEndScreen = false;
      new MutationObserver(() => {
        if (document.body.innerText.includes('Session complete')) window.sawEndScreen = true;
      }).observe(document.body, { childList: true, subtree: true, characterData: true });
    `);
    await vendor.send(id, {
      type: 'session.input_transcript.delta',
      delta: 'Said before the cut.',
      start_ms: 0,
      end_ms: 200,
    });
    await text('Said before the cut.');

    await vendor.send(id, { type: 'session.closed', reason: 'content', usage: { seconds: 9 } });
    await text(HANDOFF_OPENING);
    await text('Said before the cut.'); // the same conversation, continued
    await page.getByLabel('Crisis lines').waitFor();
    await dialog("I'm still here").waitFor({ state: 'detached' });
    expect(stub.to('POST', '/api/chat/start')[0].body).toEqual({
      language: 'en',
      continued_from: id,
      handoff_reason: 'content',
    });
    await until(() =>
      expect(stub.to('POST', `/api/sessions/${id}/end`).map((r) => r.body)).toEqual([{ cause: 'vendor_cut_content' }]),
    );

    await page.getByRole('button', { name: 'Yes', exact: true }).click();
    await text('Smoke reply to: Yes');
    expect(await page.evaluate('window.sawEndScreen')).toBe(false);
    await expectReleased(1);
    expectClean();
  });

  it('puts the crisis screen up at the cut without waiting for anything from the server', async () => {
    await start();
    await disconnectButton().waitFor();
    const id = await sessionStartId();
    await micOn();
    await page.evaluate(`
      window.shownAt = null;
      new MutationObserver(() => {
        const up = [...document.querySelectorAll('[role=dialog]')].some((d) => /still here/.test(d.innerText) && /988/.test(d.innerText));
        if (up) window.shownAt ??= performance.now();
      }).observe(document.body, { childList: true, subtree: true });
    `);
    stub.silent = true;
    const cutAt = Number(await page.evaluate('performance.now()'));
    await vendor.send(id, { type: 'session.closed', reason: 'content' });
    await until(async () => expect(await page.evaluate('window.shownAt')).not.toBeNull());
    expect(Number(await page.evaluate('window.shownAt')) - cutAt).toBeLessThan(500);
    await dialog("I'm still here").waitFor();
    expect(pageErrors).toEqual([]);
  });

  it('follows the vendor’s events: captions, a card the model opens, a stopped reply, the time limit', async () => {
    await start();
    await disconnectButton().waitFor();
    const id = await sessionStartId();
    const say = (role: 'input' | 'output', delta: string, start_ms: number, end_ms: number) =>
      vendor.send(id, { type: `session.${role}_transcript.delta`, delta, start_ms, end_ms });
    await say('output', 'How are', 0, 400);
    await say('input', 'I am', 300, 600); // both talking at once
    await say('output', ' you?', 400, 800);
    await say('input', ' fine.', 600, 900);
    await say('output', 'A new turn.', 60_000, 60_400);
    await page.getByText('How are you?', { exact: true }).waitFor();
    await page.getByText('I am fine.', { exact: true }).waitFor();
    await page.getByText('A new turn.', { exact: true }).waitFor();

    const card = dialog('Support is available');
    const tool = {
      type: 'response.event',
      event: {
        type: 'response.output_item.done',
        item: { type: 'function_call', name: 'show_resource_card', call_id: 'c1', arguments: '{}' },
      },
    };
    await vendor.send(id, tool);
    await closeCrisisCard();
    await vendor.send(id, tool); // redelivered: not again
    await vendor.send(id, { type: 'error', error: { code: 'rate_limit', message: 'smoke hiccup' } }); // not terminal
    await until(() =>
      expect(stub.to('POST', '/api/client-events').map((r) => r.body)).toContainEqual(
        expect.objectContaining({
          kind: 'data_channel_error',
          sessionId: id,
          detail: { stage: 'live_error', code: 'rate_limit', message: 'smoke hiccup' },
        }),
      ),
    );
    expect(await card.count()).toBe(0);
    await vendor.send(id, { type: 'error', error: { code: 'content_filter', message: 'stopped' } });
    await closeCrisisCard(); // the reply stopped partway: the numbers go up, the call goes on
    expect(await disconnectButton().count()).toBe(1);

    // The model asks to end, delivered twice. The server decides; it is recorded once.
    const ask = structuredClone(tool);
    Object.assign(ask.event.item, { name: 'end_session', call_id: 'c2' });
    await vendor.send(id, ask);
    await vendor.send(id, ask);
    await vendor.send(id, { type: 'session.closed', reason: 'expired', usage: { seconds: 3600 } });
    await text('Session complete');
    expect(stub.to('POST', '/api/chat/start')).toEqual([]);
    const logged = stub.logRecords().filter((r) => r.sessionId === id);
    expect(logged.map((r) => r.message)).toEqual(
      expect.arrayContaining([
        'Function show_resource_card called',
        'Live API error: smoke hiccup',
        'Live session closed',
        'Session ended',
      ]),
    );
    expect(logged.filter((r) => r.message === 'Function show_resource_card called')).toHaveLength(1);
    expect(logged.filter((r) => r.message === 'Function end_session called')).toHaveLength(1);
    await expectReleased(1);
    expectClean();
  });

  it('continues in chat when the time limit ends a call that is in crisis', async () => {
    await start();
    await disconnectButton().waitFor();
    const id = await sessionStartId();
    stub.emit(id, 'session:crisis-emergency', { severity: 'high', emitId: 'smoke-1' });
    await closeCrisisCard();
    await vendor.send(id, { type: 'session.closed', reason: 'expired' });
    await text(HANDOFF_OPENING);
    expect(stub.to('POST', '/api/chat/start')[0].body).toMatchObject({ continued_from: id, handoff_reason: 'expired' });
    await expectReleased(1);
    expectClean();
  });

  it('words the hand-off itself when the server says nothing about it, until the server has recorded that', async () => {
    let recorded = false;
    await start({
      replies: {
        'POST /api/chat/start': () => ({ json: { sessionId: 'smoke_chat_bare' } }),
        'POST /api/chat/handoff-fallback': () => ({ status: 503, json: {} }),
        'POST /api/chat/message': () => ({ json: { response: 'I am listening.', handoff: { recorded } } }),
      },
    });
    await disconnectButton().waitFor();
    const id = await sessionStartId();
    await vendor.send(id, { type: 'session.closed', reason: 'content' });
    await text(HANDOFF_CRISIS_FIRST_MESSAGE);
    await page.getByLabel('Crisis lines').waitFor();
    await dialog("I'm still here").waitFor({ state: 'detached' });

    const fallback = { continued_from: id, reason: 'content' };
    await until(() =>
      expect(stub.to('POST', '/api/chat/handoff-fallback').map((r) => r.body)).toEqual([
        { sessionId: 'smoke_chat_bare', ...fallback },
      ]),
    );
    const sent = async (message: string, count: number) => {
      await sendTyped(message);
      await until(async () => expect(await page.getByText('I am listening.').count()).toBe(count));
    };
    await sent('first', 1); // answered, but still not recorded: sent again with the next one
    recorded = true;
    await sent('second', 2);
    await sent('third', 3);
    expect(stub.to('POST', '/api/chat/message').map((r) => r.body)).toEqual([
      { sessionId: 'smoke_chat_bare', message: 'first', handoff_fallback: fallback },
      { sessionId: 'smoke_chat_bare', message: 'second', handoff_fallback: fallback },
      { sessionId: 'smoke_chat_bare', message: 'third' },
    ]);
    await expectReleased(1);
    expectClean();
  });

  it('goes back to voice from a hand-off chat, and stays in the chat when that call fails', async () => {
    let chats = 0;
    await start({
      replies: {
        'POST /api/chat/start': () => ({
          json: {
            sessionId: `smoke_chat_back_${++chats}`,
            opening: HANDOFF_OPENING,
            handoff: { kind: 'neutral', quickReplies: [], voiceReturnAllowed: true, spokenBridge: 'Hi.' },
          },
        }),
        'POST /api/chat/voice-return': () => ({ json: { allowed: true } }),
      },
    });
    await disconnectButton().waitFor();
    const cut = await sessionStartId();
    await vendor.send(cut, { type: 'session.closed', reason: 'content' });
    await text(HANDOFF_OPENING);
    const chat = 'smoke_chat_back_1';
    const goBack = page.getByRole('button', { name: 'Go back to voice' });

    // The connection dies before the new call is up: the chat is still the session.
    await vendor.neverStart(true);
    await goBack.click();
    await until(async () => expect(await page.evaluate('window.opened.calls.length')).toBe(2));
    await until(() => expect(stub.socketEvents.filter((e) => e.event === 'session:join')).toHaveLength(3));
    await failConnection(1);
    await text(VOICE_RETURN_FAILED_NOTICE);
    expect(stub.to('POST', '/api/chat/end')).toEqual([]);
    expect(await page.getByText('Session complete').count()).toBe(0);
    await expectReleased(2);
    await sendTyped('still writing');
    await text('Smoke reply to: still writing');

    await vendor.neverStart(false);
    await goBack.click();
    await until(() =>
      expect(stub.to('POST', '/api/chat/end').map((r) => r.body)).toMatchObject([
        { sessionId: chat, cause: 'continued_in_voice' },
      ]),
    );
    expect(stub.to('POST', '/api/live/session').map((r) => r.body.resume_from)).toEqual([undefined, chat, chat]);
    expect(await page.getByText('Session complete').count()).toBe(0);
    await disconnectButton().click();
    await text('Session complete');
    await expectReleased(3);
    expectClean();
  });

  it('starts a recovery call, microphone live, when typed chat is switched off', async () => {
    await start({ features: { chat_enabled: false } });
    await disconnectButton().waitFor();
    const first = await sessionStartId();

    await vendor.send(first, { type: 'session.closed', reason: 'content' });
    await dialog("I'm still here").waitFor();
    await until(() => expect(stub.to('POST', '/api/live/session')).toHaveLength(2));
    const body = stub.to('POST', '/api/live/session')[1].body;
    expect(body.recovery).toBe(true);
    const second = await until(() => {
      const join = stub.socketEvents.filter((e) => e.event === 'session:join').at(-1)!;
      expect(join.data.sessionId).not.toBe(first);
      return String(join.data.sessionId);
    });
    await until(() => expect(stub.to('POST', `/api/sessions/${second}/opening`)).toHaveLength(1));
    // The recovery screen stays until the assistant's first words.
    expect(await dialog("I'm still here").isVisible()).toBe(true);
    await vendor.send(second, {
      type: 'session.output_transcript.delta',
      delta: 'I am back.',
      start_ms: 0,
      end_ms: 200,
    });
    await dialog("I'm still here").waitFor({ state: 'detached' });
    await closeCrisisCard();
    await until(async () => expect((await vendor.state(second)).micPeak).toBeGreaterThan(AUDIBLE));

    await disconnectButton().click();
    await text('Session complete');
    await expectVoiceEnd(second, 'participant_ended');
    await expectReleased(2);
    expectClean();
  });

  it('keeps the crisis screen up, with no error over it, when the recovery call is refused', async () => {
    let first = true;
    await start({
      features: { chat_enabled: false },
      replies: {
        'POST /api/live/session': () => {
          if (!first) return { status: 503, json: { error: 'provider_unavailable', message: 'Smoke: voice is down.' } };
          first = false;
          return undefined; // the ordinary answer
        },
      },
    });
    await disconnectButton().waitFor();
    const id = await sessionStartId();
    await page.evaluate(`
      window.sawError = false;
      new MutationObserver(() => {
        if (/voice is down|Could not start your session/.test(document.body.innerText)) window.sawError = true;
      }).observe(document.body, { childList: true, subtree: true, characterData: true });
    `);
    await vendor.send(id, { type: 'session.closed', reason: 'content' });
    await until(() => expect(stub.to('POST', '/api/live/session').length).toBeGreaterThan(1));
    expect(stub.to('POST', '/api/live/session')[1].body).toMatchObject({ recovery: true });
    await until(async () => expect(await page.evaluate('window.opened.calls.length')).toBeGreaterThan(1));
    await expectReleased(stub.to('POST', '/api/live/session').length);
    expect(await page.getByRole('dialog').getByText(/988/).first().isVisible()).toBe(true);
    expect(await page.evaluate('window.sawError')).toBe(false);
    expectClean();
  });

  it('ends the session, recording kept, when the connection is lost', async () => {
    await start();
    await disconnectButton().waitFor();
    const id = await sessionStartId();
    await micOn();
    await until(() => expect(stub.uploadedPeak(id, 'participant')).toBeGreaterThan(AUDIBLE));
    await vendor.hangUp(id);
    await page.getByText('Session complete').first().waitFor({ timeout: 40_000 });
    // Given its grace period to come back first.
    expect(stub.to('POST', '/api/client-events').map((r) => r.body)).toContainEqual(
      expect.objectContaining({
        kind: 'webrtc_disconnected',
        sessionId: id,
        detail: { stage: 'grace-period-expired', state: 'disconnected' },
      }),
    );
    await expectVoiceEnd(id, 'connection_lost');
    await expectReleased(1);
    expectClean();
  }, 60_000);

  it('gives up on a call that never starts, and lets everything go', async () => {
    await vendor.neverStart(true);
    await start();
    const id = await sessionStartId();
    await page.getByText('Session complete').first().waitFor({ timeout: 30_000 });
    expect(stub.to('POST', '/api/client-events').map((r) => r.body)).toContainEqual(
      expect.objectContaining({
        kind: 'webrtc_failed',
        sessionId: id,
        detail: { stage: 'no_session_started', recovery: false, connectionState: 'connected', iceState: 'connected' },
      }),
    );
    await until(() =>
      expect(stub.to('POST', `/api/sessions/${id}/end`).map((r) => r.body)).toMatchObject([{ cause: 'start_failed' }]),
    );
    // Nothing was asked to close: the vendor never said the call was up.
    expect((await vendor.state(id)).received).toEqual([]);
    await expectReleased(1);
    expectClean();
  }, 60_000);

  it('does not give up on a call that did start', async () => {
    await start();
    await disconnectButton().waitFor();
    const id = await sessionStartId();
    await new Promise((resolve) => setTimeout(resolve, 21_000)); // past the wait for a start (LIVE_START_TIMEOUT_MS)
    expect(await page.evaluate('window.opened.calls[0].connectionState')).toBe('connected');
    expect(stub.to('POST', `/api/sessions/${id}/end`)).toEqual([]);
    expect(await disconnectButton().count()).toBe(1);
    expectClean();
  }, 60_000);

  it('silences the microphone at the time limit, and ends even if the vendor never confirms the close', async () => {
    await vendor.ignoreClose();
    await start({ liveAnswer: { session_limits: { max_duration_minutes: 0.1 } } });
    await disconnectButton().waitFor();
    const id = await sessionStartId();
    await micOn();
    const enabled = () => page.evaluate('window.opened.tracks.map((t) => [t.readyState, t.enabled])');
    await until(async () => expect(await enabled()).toEqual([['live', true]]));
    await until(async () => expect(await enabled()).toEqual([['live', false]]));
    expect((await vendor.state(id)).received).toEqual([]); // the server ends it, not the page

    await disconnectButton().click();
    await until(async () =>
      expect((await vendor.state(id)).received).toEqual([
        { type: 'session.close', event_id: expect.stringMatching(/^close_\d+$/) },
      ]),
    );
    // The call stays up while it waits for the answer.
    expect(await page.evaluate('window.opened.calls[0].signalingState')).toBe('stable');
    expect(stub.to('POST', `/api/sessions/${id}/end`)).toEqual([]);
    await page.getByText('Session complete').first().waitFor({ timeout: 25_000 });
    expect(stub.to('POST', '/api/client-events').map((r) => r.body)).toContainEqual(
      expect.objectContaining({ kind: 'data_channel_error', sessionId: id, detail: { stage: 'no_session_closed' } }),
    );
    await expectReleased(1);
    expectClean();
  }, 60_000);

  it('reports an events channel that closes before the vendor has finished, and only then', async () => {
    await start();
    await disconnectButton().waitFor();
    const id = await sessionStartId();
    const early = () =>
      stub
        .to('POST', '/api/client-events')
        .filter((r) => JSON.stringify(r.body).includes('closed_before_finalize'))
        .map((r) => r.body.sessionId);
    await vendor.dropChannel(id);
    await until(() => expect(early()).toEqual([id]));
    expect(await disconnectButton().count()).toBe(1); // reported, not ended
    await disconnectButton().click(); // nothing left to say goodbye on: no wait
    await page.getByText('Session complete').first().waitFor({ timeout: 8_000 });
    await expectReleased(1);

    await page.reload();
    await start();
    await disconnectButton().waitFor();
    await sessionStartId();
    await disconnectButton().click();
    await text('Session complete');
    await expectReleased(1);
    expect(early()).toEqual([]);
    expectClean();
  });

  it('starts the assistant’s sound on the next touch when the browser refuses to start it', async () => {
    await page.addInitScript(`
      window.plays = 0;
      const play = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function () {
        window.plays += 1;
        if (window.plays < 3) return Promise.reject(new DOMException('no gesture', 'NotAllowedError'));
        return play.call(this).then(() => void (window.playing = true));
      };
    `);
    await start();
    await disconnectButton().waitFor();
    const id = await sessionStartId();
    await until(() =>
      expect(stub.to('POST', '/api/client-events').map((r) => r.body)).toContainEqual(
        expect.objectContaining({
          kind: 'audio_play_refused',
          sessionId: id,
          detail: { name: 'NotAllowedError', recovery: false },
        }),
      ),
    );
    const plays = () => page.evaluate('window.plays');
    expect(await plays()).toBe(1);
    await page.keyboard.press('Shift'); // refused again: still listening
    await until(async () => expect(await plays()).toBe(2));
    await page.keyboard.press('Shift'); // this one plays
    await until(async () => expect(await page.evaluate('window.playing')).toBe(true));
    expect(await plays()).toBe(3);
    await page.keyboard.press('Shift'); // and nothing is listening any more
    await page.keyboard.press('Shift');
    expect(await plays()).toBe(3);
    await disconnectButton().click();
    await text('Session complete');
    await expectReleased(1);
    expectClean();
  });

  it('creates no session when the microphone is refused, and can start again', async () => {
    await page.addInitScript(`
      const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      let refused = false;
      navigator.mediaDevices.getUserMedia = (constraints) => {
        if (refused) return real(constraints);
        refused = true;
        return Promise.reject(new DOMException('refused', 'NotAllowedError'));
      };
    `);
    await start();
    await text('We could not access your microphone.');
    expect(stub.to('POST', '/api/live/session')).toEqual([]);

    await page.getByRole('button', { name: 'Start new therapy session' }).click();
    await page.getByRole('button', { name: 'Skip' }).click();
    await disconnectButton().waitFor();
    expect(stub.to('POST', '/api/live/session')).toHaveLength(1);
    expectClean();
  });

  it('uploads no audio when recording is switched off', async () => {
    await start({ features: { session_recording_enabled: false } });
    await disconnectButton().waitFor();
    const id = await sessionStartId();
    await micOn();
    await until(async () => expect((await vendor.state(id)).micPeak).toBeGreaterThan(AUDIBLE));
    await disconnectButton().click();
    await text('Session complete');
    expect(stub.to('POST', `/api/sessions/${id}/audio`)).toEqual([]);
    expect(stub.to('POST', `/api/sessions/${id}/end`)).toHaveLength(1);
    expectClean();
  });

  it('sends the unsent audio and the end when the page is closed mid-call', async () => {
    await start();
    await disconnectButton().waitFor();
    const id = await sessionStartId();
    await until(() => expect(stub.to('POST', `/api/sessions/${id}/audio`).length).toBeGreaterThan(0));
    page.on('dialog', (d) => void d.accept()); // "Leave site?"
    const leftAt = stub.requests.length;
    await page.goto(`${origin}/__vendor`); // any other page
    await until(() =>
      expect(stub.to('POST', `/api/sessions/${id}/end`).map((r) => r.body)).toMatchObject([
        { sessionId: id, cause: 'page_closed' },
      ]),
    );
    const sent = stub.requests.slice(leftAt).map((r) => r.path);
    expect(sent.filter((p) => p === `/api/sessions/${id}/audio`).length).toBeGreaterThan(0);
    expect(sent).toContain('/logs/batch');
    expectClean();
  });

  it('shows why a start was refused, hands the microphone back each time, and starts on the next try', async () => {
    const refusals: Reply[] = [
      { status: 503, json: { error: 'provider_unavailable', message: 'Smoke: voice is down on our side.' } },
      { json: { session: { exists: true, id: 'someone_elses' }, message: 'Smoke: one is already open.' } },
      { status: 500, json: {} },
      { status: 403, json: { error: 'quiet_hours', quietHours: { startHour: 22, endHour: 6 } } },
    ];
    const tryAgain = async () => {
      await page.getByRole('button', { name: 'Start new therapy session' }).click();
      await page.getByRole('button', { name: 'Start session', exact: true }).click();
    };
    await start({ replies: { 'POST /api/live/session': () => refusals.shift()! } });
    await text('Smoke: voice is down on our side.');
    await expectReleased(1);
    await tryAgain();
    await text('Smoke: one is already open.');
    await expectReleased(2);
    await tryAgain();
    await text('Could not start your session');
    await expectReleased(3);
    await until(() =>
      expect(stub.to('POST', '/api/client-events').map((r) => r.body)).toContainEqual(
        expect.objectContaining({
          kind: 'sdp_fetch_failed',
          detail: { stage: 'start', name: 'SdpFetchError', message: 'Live session request failed with status 500' },
        }),
      ),
    );
    await tryAgain();
    await dialog('The app is resting overnight').waitFor();
    await expectReleased(4);
    expect(stub.requests.filter((r) => r.path.endsWith('/end'))).toEqual([]); // no session ever existed
    expect(stub.socketEvents.filter((e) => e.event === 'session:join')).toEqual([]);
    expectClean();
  });

  it('starts once more without video when the server refuses the video line, and only then', async () => {
    let first = true;
    const offers: string[] = [];
    await start({
      replies: {
        'GET /api/config/participant-experience': () => ({
          json: { openingContract: false, perceptionIndicator: true, honestEndings: false, videoInputPrototype: true },
        }),
        'POST /api/live/session': (req) => {
          offers.push(String(req.body.sdp));
          if (!first) return undefined; // the ordinary answer
          first = false;
          return { status: 409, json: { error: 'video_input_not_permitted' } };
        },
      },
    });
    await disconnectButton().waitFor();
    const id = await sessionStartId();
    expect(offers.map((sdp) => sdp.includes('m=video'))).toEqual([true, false]);
    await disconnectButton().click();
    await text('Session complete');
    expect(stub.to('POST', `/api/sessions/${id}/end`)).toHaveLength(1);
    await expectReleased(2);
    expectClean();
  });

  it('releases the server session when the call cannot be set up', async () => {
    await start({
      replies: {
        'POST /api/live/session': () => ({ json: { session_id: 'smoke_live_broken', sdp: 'not an sdp answer' } }),
      },
    });
    await text('Could not start your session');
    await until(() =>
      expect(stub.to('POST', '/api/sessions/smoke_live_broken/end').map((r) => r.body)).toEqual([
        { cause: 'start_failed' },
      ]),
    );
    expect(await page.getByRole('button', { name: 'Start new therapy session' }).isEnabled()).toBe(true);
    await expectReleased(1);
    expectClean();
  });
});

describe('Grok', () => {
  it('runs a call: captions, microphone, typed text, a dropped link, recording, end', async () => {
    await start({ voiceBackend: 'grok' });
    await disconnectButton().waitFor();
    const id = await sessionStartId();
    expect(stub.to('POST', '/api/live/session')).toEqual([]);
    expect(stub.to('POST', '/api/grok/session')[0].body).toEqual({
      voice: 'cedar',
      language: 'en',
      checkin: { topic: 'exams' },
    });

    const say = (role: string, itemId: string, value: string, final: boolean) =>
      stub.grokSocket!.send(JSON.stringify({ type: 'transcript', role, itemId, text: value, final }));
    say('assistant', 'a1', 'Good ', false);
    say('assistant', 'a1', 'evening.', false); // assistant text streams: append
    say('user', 'u1', 'I am', false);
    say('user', 'u1', 'I am worried.', true); // participant text is cumulative: replace
    await page.getByText('Good evening.', { exact: true }).waitFor();
    await page.getByText('I am worried.', { exact: true }).waitFor();

    expect(stub.grokMicPeak).toBe(0); // no frames at all while the microphone is off
    await micOn();
    await until(() => expect(stub.grokMicPeak).toBeGreaterThan(AUDIBLE));

    await sendTyped('typed to grok');
    await until(() =>
      expect(stub.to('POST', `/api/grok/session/${id}/text`).map((r) => r.body)).toEqual([{ text: 'typed to grok' }]),
    );

    // A dropped socket is re-opened; the session carries on.
    stub.grokSocket!.terminate();
    await text('Reconnecting to your session');
    await until(() => expect(stub.grokConnections).toBe(2));
    await page.getByText('Reconnecting to your session').waitFor({ state: 'detached' });
    say('assistant', 'a2', 'Still with you.', true);
    await text('Still with you.');
    await until(() => expect(stub.uploadedPeak(id, 'participant')).toBeGreaterThan(AUDIBLE));

    await disconnectButton().click();
    await text('Session complete');
    expect(stub.grokMessages.map((m) => m.type)).toEqual(['end']);
    await expectVoiceEnd(id, 'participant_ended');
    await expectReleased(0);
    expectClean();
  });

  it('opens the crisis card on the tool call, and ends when the server refuses the dropped link', async () => {
    await start({ voiceBackend: 'grok' });
    await disconnectButton().waitFor();
    const id = await sessionStartId();
    await micOn();
    await until(() => expect(stub.uploadedPeak(id, 'participant')).toBeGreaterThan(AUDIBLE));

    const call = { type: 'tool_call', callId: 'c1', name: 'show_resource_card', args: {} };
    stub.grokSocket!.send(JSON.stringify(call));
    await closeCrisisCard();
    stub.grokSocket!.send(JSON.stringify(call)); // a redelivery must not reopen it
    stub.grokSocket!.send(JSON.stringify({ type: 'error', message: 'smoke hiccup', code: 'e1' })); // not terminal
    await until(() =>
      expect(stub.to('POST', '/api/client-events').map((r) => r.body)).toContainEqual(
        expect.objectContaining({
          kind: 'data_channel_error',
          sessionId: id,
          detail: { stage: 'grok_error', code: 'e1', message: 'smoke hiccup' },
        }),
      ),
    );
    expect(await dialog('Support is available').count()).toBe(0);

    stub.grokSocket!.close(4410, 'ended'); // the session was already ended on the server
    await text('Session complete');
    await expectVoiceEnd(id, 'connection_lost');
    const calls = stub.logRecords().filter((r) => r.type === 'function_call');
    expect(calls.map((r) => r.message)).toEqual(['Function show_resource_card called']);
    await expectReleased(0);
    expectClean();
  });

  it('lets go of the microphone when the server refuses the session', async () => {
    await start({
      voiceBackend: 'grok',
      replies: {
        'POST /api/grok/session': () => ({
          status: 403,
          json: { error: 'quiet_hours', quietHours: { startHour: 22, endHour: 6 } },
        }),
      },
    });
    await until(() => expect(stub.to('POST', '/api/grok/session')).toHaveLength(1));
    await expectReleased(0);
    await dialog('The app is resting overnight').waitFor();
    expect(stub.grokConnections).toBe(0);
    expect(stub.requests.filter((r) => r.path.endsWith('/end'))).toEqual([]);
    expectClean();
  });

  it('ends the session when the server closes the call', async () => {
    await start({ voiceBackend: 'grok' });
    await disconnectButton().waitFor();
    const id = await sessionStartId();
    await micOn();
    await until(() => expect(stub.uploadedPeak(id, 'participant')).toBeGreaterThan(AUDIBLE));
    stub.grokSocket!.send(JSON.stringify({ type: 'closed', reason: 'ended' }));
    await text('Session complete');
    await expectVoiceEnd(id, 'server_ended');
    await expectReleased(0);
    expectClean();
  });
});
