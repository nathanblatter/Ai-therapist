// The participant page's surroundings, faked, for app.smoke.test.ts:
//
//  - StubServer: serves the built client and answers the endpoints App.tsx
//    uses (HTTP, socket.io, the Grok voice WebSocket), recording every request
//    in the order it arrived. An /api path it does not know is answered 404 and
//    listed in `unknown`, which each scenario asserts is empty.
//  - The GPT-Live vendor: a second page in the same browser holding the other
//    end of a REAL WebRTC call. It answers the page's SDP offer, plays a tone
//    as the assistant's voice, measures what it hears from the microphone, and
//    speaks the `oai-events` data channel.
//
// Everything listens on 127.0.0.1. No model, no vendor, no database.
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { BrowserContext, Page } from 'playwright';
import { Server as SocketServer } from 'socket.io';
import { WebSocketServer, type WebSocket } from 'ws';

export type Json = Record<string, unknown>;

export interface SeenRequest {
  method: string;
  path: string;
  body: Json;
  /** When it arrived and was answered, on one counter; Infinity until answered. */
  arrived: number;
  answered: number;
}

export interface Reply {
  status?: number;
  json: unknown;
}

export interface Scenario {
  voiceBackend: 'live' | 'grok';
  features: Json;
  consentAccepted: boolean;
  /** Added to the answer that starts a GPT-Live call. */
  liveAnswer?: Json;
  /** Overrides, keyed "METHOD /path"; return undefined for the default answer. */
  replies: Record<string, (req: SeenRequest) => Reply | undefined>;
}

const FEATURES = { voice_enabled: true, chat_enabled: true, session_recording_enabled: true };

export const CHAT_OPENING = 'Smoke opening: I am an AI, not a therapist.';
export const HANDOFF_OPENING = 'Smoke hand-off: we can keep going in writing.';

const SSR_MARKUP =
  '<div class="min-h-screen flex items-center justify-center bg-gray-50"><div class="text-gray-600">Loading...</div></div>';

const AUDIO_REPLY_MS = 300;

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

/** Largest PCM16 amplitude in a base64 chunk, 0 to 1. */
export function peakOf(base64: string): number {
  const buf = Buffer.from(base64, 'base64');
  let peak = 0;
  for (let i = 0; i + 1 < buf.length; i += 2) peak = Math.max(peak, Math.abs(buf.readInt16LE(i)));
  return peak / 0x8000;
}

/**
 * Keep only the 127.0.0.1 candidates of an SDP, so the call between the two
 * pages never depends on the machine's network: with every docker and VPN
 * interface offered, or a firewall on the LAN address, it does not connect.
 */
function loopbackOnly(sdp: string): string {
  const lines = sdp.split('\r\n');
  return lines.filter((l) => !l.startsWith('a=candidate:') || l.split(' ')[4] === '127.0.0.1').join('\r\n');
}

export class StubServer {
  readonly requests: SeenRequest[] = [];
  readonly unknown: string[] = [];
  readonly socketEvents: Array<{ event: string; data: Json }> = [];
  /** Text frames the page sent on the Grok socket, and its loudest microphone frame. */
  readonly grokMessages: Json[] = [];
  grokMicPeak = 0;
  /** Set to stop answering every request from then on, as a server that hangs. */
  silent = false;
  grokSocket: WebSocket | null = null;
  grokConnections = 0;
  /** Set by the test: hands an SDP offer to the vendor page. */
  answerOffer: (sessionId: string, sdp: string) => Promise<string> = async () => {
    throw new Error('no vendor page');
  };

  private scenario!: Scenario;
  private counter = 0;
  private clock = 0;
  private readonly server: http.Server;
  private readonly io: SocketServer;
  private readonly wss = new WebSocketServer({ noServer: true });

  constructor(private readonly clientDir: string) {
    this.server = http.createServer((req, res) => void this.handle(req, res));
    this.io = new SocketServer(this.server, { destroyUpgrade: false });
    this.io.on('connection', (socket) => {
      socket.onAny((event: string, data: Json) => {
        this.socketEvents.push({ event, data });
        if (event === 'session:join') void socket.join(`session:${String(data.sessionId)}`);
      });
    });
    this.server.on('upgrade', (req, socket, head) => {
      if (!req.url?.startsWith('/api/grok/voice/')) return; // socket.io's own
      this.wss.handleUpgrade(req, socket, head, (ws) => this.acceptGrok(ws));
    });
    this.reset();
  }

  reset(scenario: Partial<Scenario> = {}): void {
    this.scenario = {
      voiceBackend: 'live',
      consentAccepted: true,
      replies: {},
      ...scenario,
      features: { ...FEATURES, ...scenario.features },
    };
    for (const list of [this.requests, this.unknown, this.socketEvents, this.grokMessages]) list.length = 0;
    this.grokMicPeak = 0;
    this.grokConnections = 0;
    this.silent = false;
    this.grokSocket = null;
  }

  async listen(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async close(): Promise<void> {
    for (const ws of this.wss.clients) ws.terminate();
    await this.io.close(); // closes the HTTP server too
  }

  /** Send a socket.io event to the page that joined this session. */
  emit(sessionId: string, event: string, data: Json = {}): void {
    this.io.to(`session:${sessionId}`).emit(event, data);
  }

  joined(sessionId: string): boolean {
    return this.socketEvents.some((e) => e.event === 'session:join' && e.data.sessionId === sessionId);
  }

  /** Requests to one path, oldest first. */
  to(method: string, pathname: string): SeenRequest[] {
    return this.requests.filter((r) => r.method === method && r.path === pathname);
  }

  /** Every transcript/log record posted so far. */
  logRecords(): Json[] {
    return this.to('POST', '/logs/batch').flatMap((r) => (r.body.records ?? []) as Json[]);
  }

  /** Loudest uploaded chunk of one recording track. */
  uploadedPeak(sessionId: string, track: 'mixed' | 'participant'): number {
    const chunks = this.to('POST', `/api/sessions/${sessionId}/audio`)
      .filter((r) => r.body.track === track)
      .flatMap((r) => r.body.chunks as string[]);
    return Math.max(0, ...chunks.map(peakOf));
  }

  private acceptGrok(ws: WebSocket): void {
    this.grokConnections += 1;
    this.grokSocket = ws;
    ws.on('message', (data: Buffer, isBinary: boolean) => {
      if (isBinary) this.grokMicPeak = Math.max(this.grokMicPeak, peakOf(data.toString('base64')));
      else this.grokMessages.push(JSON.parse(data.toString()) as Json);
    });
    ws.send(JSON.stringify({ type: 'ready', model: 'smoke', resumed: this.grokConnections > 1 }));
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const pathname = new URL(req.url ?? '/', 'http://stub').pathname;
    if (pathname.startsWith('/socket.io/')) return; // engine.io has its own listener
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(part as Buffer);
    if (!pathname.startsWith('/api/') && pathname !== '/logs/batch') return this.serveFile(pathname, res);

    let body: Json = {};
    try {
      body = JSON.parse(Buffer.concat(parts).toString() || '{}') as Json;
    } catch {
      /* not JSON: recorded with an empty body */
    }
    const seen: SeenRequest = {
      method: req.method ?? 'GET',
      path: pathname,
      body,
      arrived: ++this.clock,
      answered: Infinity,
    };
    this.requests.push(seen);
    if (this.silent) return; // recorded, never answered
    let reply: Reply | undefined;
    try {
      reply = this.scenario.replies[`${seen.method} ${pathname}`]?.(seen) ?? (await this.defaultReply(seen));
    } catch (err) {
      reply = { status: 500, json: { error: String(err) } };
    }
    if (!reply) {
      this.unknown.push(`${seen.method} ${pathname}`);
      reply = { status: 404, json: {} };
    }
    seen.answered = ++this.clock;
    res.writeHead(reply.status ?? 200, { 'Content-Type': 'application/json' }).end(JSON.stringify(reply.json));
  }

  private serveFile(pathname: string, res: http.ServerResponse): void {
    if (pathname === '/__vendor') {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><title>vendor</title>');
      return;
    }
    const file = path.join(this.clientDir, path.normalize(pathname));
    const found = pathname !== '/' && file.startsWith(this.clientDir) && fs.existsSync(file);
    const target = found ? file : path.join(this.clientDir, 'index.html');
    res.writeHead(200, { 'Content-Type': MIME[path.extname(target)] ?? 'application/octet-stream' });
    // What the server renders into the page (ProtectedRoute's first frame), so
    // React hydrates it as it does in production.
    res.end(found ? fs.readFileSync(target) : fs.readFileSync(target, 'utf8').replace('<!--ssr-outlet-->', SSR_MARKUP));
  }

  private async defaultReply(req: SeenRequest): Promise<Reply | undefined> {
    const s = this.scenario;
    switch (`${req.method} ${req.path}`) {
      case 'GET /api/auth/status':
        return { json: { authenticated: true, user: { userid: 1, username: 'smoke', role: 'participant' } } };
      case 'GET /api/config/crisis':
        return { json: { enabled: true, hotline: '988 Suicide & Crisis Lifeline', phone: '988', text: '' } };
      case 'GET /api/config/quiet-hours':
        return { json: { blocksYou: false, startHour: 22, endHour: 6 } };
      case 'GET /api/rate-limits/status':
        return { json: { is_rate_limited: false } };
      case 'GET /api/config/features':
        return { json: s.features };
      case 'GET /api/config/ai-model':
        return { json: { voice_backend: s.voiceBackend } };
      case 'GET /api/consent/status':
        return { json: { currentVersion: 'smoke-1', accepted: s.consentAccepted, body: 'Smoke consent text.' } };
      case 'GET /api/users/preferences':
        return { json: { voice: 'cedar', language: 'en' } };
      // Optional features the page treats as absent; every switch stays off.
      case 'GET /api/config/participant-experience':
      case 'GET /api/config/client-logging':
      case 'GET /api/me/progress':
      case 'GET /api/me/assignments':
      case 'GET /api/me/worksheets':
      case 'GET /api/me/safety-plan':
      case 'GET /api/messaging/threads':
      case 'GET /api/surveys/due':
      case 'GET /api/demo/personas':
        return { status: 404, json: {} };
      case 'POST /api/consent/accept':
      case 'POST /api/client-events':
      case 'POST /api/engagement-events':
      case 'POST /api/chat/end':
      case 'POST /logs/batch':
        return { json: { ok: true } };
      case 'POST /api/chat/start': {
        const sessionId = `smoke_chat_${++this.counter}`;
        if (!req.body.continued_from) return { json: { sessionId, opening: CHAT_OPENING } };
        return {
          json: {
            sessionId,
            opening: HANDOFF_OPENING,
            handoff: { kind: 'crisis', quickReplies: ['Yes', 'No'], voiceReturnAllowed: false, spokenBridge: 'Hi.' },
          },
        };
      }
      case 'POST /api/chat/message':
        return { json: { response: `Smoke reply to: ${String(req.body.message)}` } };
      case 'POST /api/live/session': {
        const sessionId = `smoke_live_${++this.counter}`;
        const sdp = loopbackOnly(await this.answerOffer(sessionId, loopbackOnly(String(req.body.sdp))));
        return { json: { session_id: sessionId, sdp, data_channel_locked: true, ...this.scenario.liveAnswer } };
      }
      case 'POST /api/grok/session': {
        const sessionId = `smoke_grok_${++this.counter}`;
        return { json: { session_id: sessionId, ws_path: `/api/grok/voice/${sessionId}` } };
      }
    }
    const session = /^\/api\/sessions\/smoke_\w+\/([\w/-]+)$/.exec(req.path)?.[1];
    if (session === 'opening') return { json: { delivered: true } };
    if (session === 'crisis-cards/pending') return { json: { cards: [] } };
    if (session === 'audio') {
      // As slow as a real link, so a POST /end that does not wait for the
      // recording's last batches arrives before them.
      await new Promise((resolve) => setTimeout(resolve, AUDIO_REPLY_MS));
      return { json: { ok: true } };
    }
    if (session && ['end', 'text', 'tool-event', 'ending/screen', 'crisis-cards/ack'].includes(session)) {
      return { json: { ok: true } };
    }
    if (/^\/api\/grok\/session\/smoke_\w+\/text$/.test(req.path)) return { json: { ok: true } };
    return undefined;
  }
}

/** Runs inside the vendor page; a string so no transpiler helper leaks into it. */
const VENDOR_SCRIPT = `
  const calls = {};
  const gathered = (pc) => new Promise((resolve) => {
    if (pc.iceGatheringState === 'complete') return resolve();
    pc.onicegatheringstatechange = () => pc.iceGatheringState === 'complete' && resolve();
  });
  window.vendor = {
    mute: false,
    neverStart(on) { window.vendor.mute = on; },
    deaf: false,
    ignoreClose() { window.vendor.deaf = true; },
    dropChannel(id) { calls[id].channel.close(); },
    async answer(id, sdp) {
      const ctx = new AudioContext();
      const voice = ctx.createMediaStreamDestination();
      const tone = ctx.createOscillator();
      tone.frequency.value = 440;
      tone.connect(voice);
      tone.start();
      const pc = new RTCPeerConnection();
      const call = { pc, channel: null, received: [], micPeak: 0 };
      calls[id] = call;
      pc.ondatachannel = (e) => {
        call.channel = e.channel;
        e.channel.onmessage = (m) => {
          const event = JSON.parse(m.data);
          call.received.push(event);
          if (event.type === 'session.close' && !window.vendor.deaf) window.vendor.send(id, { type: 'session.closed', reason: 'client', usage: { seconds: 5 } });
        };
        const started = () => window.vendor.mute || window.vendor.send(id, { type: 'session.started', session: { id } });
        if (e.channel.readyState === 'open') started(); else e.channel.onopen = started;
      };
      pc.ontrack = (e) => {
        // Chromium feeds Web Audio from a remote track only while an element plays it.
        const el = new Audio();
        el.srcObject = e.streams[0];
        el.muted = true;
        void el.play();
        const meter = ctx.createAnalyser();
        ctx.createMediaStreamSource(e.streams[0]).connect(meter);
        const buf = new Float32Array(meter.fftSize);
        setInterval(() => {
          meter.getFloatTimeDomainData(buf);
          for (const v of buf) call.micPeak = Math.max(call.micPeak, Math.abs(v));
        }, 50);
      };
      await pc.setRemoteDescription({ type: 'offer', sdp });
      pc.addTrack(voice.stream.getAudioTracks()[0], voice.stream);
      await pc.setLocalDescription(await pc.createAnswer());
      await gathered(pc);
      return pc.localDescription.sdp;
    },
    hangUp(id) { calls[id].pc.close(); },
    send(id, event) { calls[id].channel.send(JSON.stringify(event)); },
    state(id) {
      const c = calls[id];
      return { received: c.received, micPeak: c.micPeak, channel: c.channel ? c.channel.readyState : 'none' };
    },
  };
`;

export interface VendorState {
  received: Json[];
  micPeak: number;
  channel: string;
}

export class Vendor {
  private constructor(private readonly page: Page) {}

  static async open(context: BrowserContext, origin: string): Promise<Vendor> {
    const page = await context.newPage();
    await page.goto(`${origin}/__vendor`);
    await page.addScriptTag({ content: VENDOR_SCRIPT });
    return new Vendor(page);
  }

  private call<T>(method: string, ...args: unknown[]): Promise<T> {
    const list = args.map((a) => JSON.stringify(a)).join(', ');
    return this.page.evaluate(`window.vendor.${method}(${list})`) as Promise<T>;
  }

  answer = (sessionId: string, sdp: string) => this.call<string>('answer', sessionId, sdp);
  send = (sessionId: string, event: Json) => this.call<void>('send', sessionId, event);
  /** Answer calls from now on without ever saying they started. */
  neverStart = (on: boolean) => this.call<void>('neverStart', on);
  /** Never answer session.close from now on. */
  ignoreClose = () => this.call<void>('ignoreClose');
  /** Close the events channel and leave the audio up. */
  dropChannel = (sessionId: string) => this.call<void>('dropChannel', sessionId);
  /** Gone without a word: no session.closed, the connection just stops. */
  hangUp = (sessionId: string) => this.call<void>('hangUp', sessionId);
  state = (sessionId: string) => this.call<VendorState>('state', sessionId);
}
