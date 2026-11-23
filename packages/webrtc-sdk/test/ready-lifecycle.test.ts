import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { StreamingClient } from '../src/client/streaming-client.js';
import { ConferenceClient } from '../src/client/conference-client.js';
import { MediaManager } from '../src/core/media-manager.js';
import { SDKError } from '../src/core/errors.js';

// Drives the real transport seam: WebSocketAdaptor -> handleTransportEvent -> ready()/join().
// No handleTransportEvent injection here on purpose; that is what hid the ready() deadlock.
class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 3;
  static instances: MockWebSocket[] = [];
  readyState = MockWebSocket.CONNECTING;
  sent: any[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  onclose: ((e: unknown) => void) | null = null;
  constructor(public url: string) {
    MockWebSocket.instances.push(this);
  }
  send(text: string) {
    this.sent.push(JSON.parse(text));
  }
  close() {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({});
  }
  open() {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }
  /** Connection attempt fails: browsers fire error, then close. */
  fail() {
    this.readyState = MockWebSocket.CLOSED;
    this.onerror?.({});
    this.onclose?.({});
  }
  /** Unexpected close. */
  drop() {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({});
  }
  /** Deliver a server frame the way a real socket would. */
  serverSend(obj: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(obj) });
  }
}

class MockPC {
  static instances: MockPC[] = [];
  config: RTCConfiguration;
  iceConnectionState = 'new';
  onicecandidate: ((ev: any) => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;
  ontrack: ((ev: any) => void) | null = null;
  ondatachannel: ((ev: any) => void) | null = null;
  senders: Array<{ track: MediaStreamTrack; replaceTrack: ReturnType<typeof vi.fn> }> = [];
  constructor(config: RTCConfiguration) {
    // copy: the client may mutate its config object later
    this.config = JSON.parse(JSON.stringify(config ?? {}));
    MockPC.instances.push(this);
  }
  getSenders() { return this.senders; }
  addTrack = vi.fn((track: MediaStreamTrack) => {
    const sender = {
      track,
      replaceTrack: vi.fn(async (t: MediaStreamTrack) => { sender.track = t; }),
    };
    this.senders.push(sender);
    return sender;
  });
  close() {}
  createDataChannel() {
    return { send: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn() };
  }
  async createOffer() { return { type: 'offer' as const, sdp: 'v=0\n' }; }
  async createAnswer() { return { type: 'answer' as const, sdp: 'v=0\n' }; }
  async setLocalDescription() {}
  async setRemoteDescription() {}
}

class MockTrack {
  enabled = true;
  onended: (() => void) | null = null;
  stop = vi.fn();
  constructor(public kind: 'audio' | 'video') {}
}
class MockStream {
  constructor(private tracks: MediaStreamTrack[] = []) {}
  getTracks() { return this.tracks; }
  getVideoTracks() { return this.tracks.filter(t => t.kind === 'video'); }
  getAudioTracks() { return this.tracks.filter(t => t.kind === 'audio'); }
  addTrack(t: MediaStreamTrack) { this.tracks.push(t); }
  removeTrack(t: MediaStreamTrack) { this.tracks = this.tracks.filter(x => x !== t); }
}

const streamFor = (c: MediaStreamConstraints) =>
  new MockStream([
    ...(c.video ? [new MockTrack('video') as unknown as MediaStreamTrack] : []),
    ...(c.audio ? [new MockTrack('audio') as unknown as MediaStreamTrack] : []),
  ]);

function stubMedia(getUserMedia: (c: MediaStreamConstraints) => Promise<MockStream>) {
  vi.stubGlobal('MediaStream', MockStream);
  vi.stubGlobal('navigator', {
    mediaDevices: { getUserMedia: vi.fn(getUserMedia), enumerateDevices: vi.fn(async () => []) },
  });
}

/** Publishing-capable client with a local camera+mic stream, ready over the mocked socket. */
async function readyPublisher() {
  const acquired: MockStream[] = [];
  stubMedia(async (c) => {
    const s = streamFor(c);
    acquired.push(s);
    return s;
  });
  const client = new StreamingClient({ websocketURL: 'wss://x', mediaConstraints: { audio: true, video: true } });
  const devices = new Promise((r) => client.once('devices_updated', r));
  const ws = MockWebSocket.instances[0];
  ws.open();
  await client.ready();
  await devices; // local stream is in place
  return { client, ws, acquired };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

/** The server's notification that a stream is live. */
const started = (definition: string, streamId: string) => ({ command: 'notification', definition, streamId });

/** Settled value of a promise, the rejection reason, or 'pending' if it has not settled. */
const outcome = (p: Promise<unknown>) =>
  Promise.race([
    p.then(() => 'resolved', (e: unknown) => e),
    new Promise((r) => setTimeout(() => r('pending'), 20)),
  ]);

/** Live view of a promise's state, for fake-timer tests where outcome()'s timer is faked. */
const watch = (p: Promise<unknown>) => {
  const s: { state: string; error?: unknown } = { state: 'pending' };
  p.then(() => (s.state = 'resolved'), (e) => Object.assign(s, { state: 'rejected', error: e }));
  return s;
};

/** Wait until the socket has sent a command, so we can answer it like a server would. */
async function waitForCommand(ws: MockWebSocket, command: string) {
  for (let i = 0; i < 50; i++) {
    const msg = ws.sent.find((m) => m.command === command);
    if (msg) return msg;
    await tick();
  }
  throw new Error(`command not sent: ${command}`);
}

describe('ready() lifecycle over the websocket transport', () => {
  beforeEach(() => {
    MockWebSocket.instances = [];
    MockPC.instances = [];
    vi.stubGlobal('WebSocket', MockWebSocket);
    vi.stubGlobal('RTCPeerConnection', MockPC);
    vi.stubGlobal('RTCSessionDescription', function (x: any) { return x; });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('resolves ready() when the socket opens', async () => {
    const client = new StreamingClient({ websocketURL: 'wss://x', onlyDataChannel: true });
    const ws = MockWebSocket.instances[0];
    expect(ws).toBeTruthy();

    // waiter registered before the socket is up: this is the deadlock case
    const pending = client.ready();
    ws.open();
    await expect(pending).resolves.toBeUndefined();

    // a later ready() must resolve without any further transport event
    await expect(client.ready()).resolves.toBeUndefined();

    client.close();
  });

  it('runs subclass onInitialized() before ready() waiters', async () => {
    const client = new StreamingClient({ websocketURL: 'wss://x', onlyDataChannel: true });
    const ws = MockWebSocket.instances[0];

    const pending = client.ready().then(() => ws.sent.map((m) => m.command));
    ws.open();

    // StreamingClient.onInitialized() sends getIceServerConfig; it must already be out
    await expect(pending).resolves.toContain('getIceServerConfig');

    client.close();
  });

  it('createSession resolves through join', async () => {
    const session = StreamingClient.createSession({
      websocketURL: 'wss://x',
      onlyDataChannel: true,
      role: 'publisher',
      streamId: 's1',
    });

    const ws = MockWebSocket.instances[0];
    ws.open();

    const publish = await waitForCommand(ws, 'publish');
    expect(publish.streamId).toBe('s1');

    // server asks for the offer, client sends it, then the server confirms the stream is live
    ws.serverSend({ command: 'start', streamId: 's1' });
    expect(await waitForCommand(ws, 'takeConfiguration')).toMatchObject({
      streamId: 's1',
      type: 'offer',
    });
    ws.serverSend({ command: 'notification', definition: 'publish_started', streamId: 's1' });

    const { client, result } = await session;
    expect(result).toEqual({ streamId: 's1', state: 'track_added' });

    client.close();
  });

  it('forwards media manager events to client listeners until close()', () => {
    const media = new MediaManager({});
    const client = new StreamingClient({ websocketURL: 'wss://x', onlyDataChannel: true, mediaManager: media });
    const errors = vi.fn();
    const paused = vi.fn();
    client.on('error', errors);
    client.on('local_track_paused', paused);

    media.emit('error', { error: 'set_sink_id_failed' });
    media.emit('local_track_paused', { kind: 'audio' });
    expect(errors).toHaveBeenCalledWith({ error: 'set_sink_id_failed' });
    expect(paused).toHaveBeenCalledWith({ kind: 'audio' });

    client.close();
    media.emit('error', { error: 'after_close' });
    expect(errors).toHaveBeenCalledTimes(1);
  });

  it('applies local track changes to publish peers only', async () => {
    const { client, ws, acquired } = await readyPublisher();

    const publishing = client.publish('pub1');
    await waitForCommand(ws, 'publish');
    ws.serverSend({ command: 'start', streamId: 'pub1' });
    await waitForCommand(ws, 'takeConfiguration');
    ws.serverSend(started('publish_started', 'pub1'));
    await publishing;
    const playing = client.play('play1');
    await waitForCommand(ws, 'play');
    ws.serverSend({ command: 'takeConfiguration', streamId: 'play1', type: 'offer', sdp: 'v=0' });
    for (let i = 0; i < 50 && !ws.sent.some((m) => m.type === 'answer'); i++) await tick();
    ws.serverSend(started('play_started', 'play1'));
    await playing;

    const [pubPc, playPc] = MockPC.instances;
    const audioSender = pubPc.senders.find((s) => s.track.kind === 'audio')!;
    expect(pubPc.addTrack).toHaveBeenCalledTimes(2);

    await client.selectAudioInput('mic-2');
    const mic = acquired[acquired.length - 1].getAudioTracks()[0];

    expect(audioSender.replaceTrack).toHaveBeenCalledWith(mic);
    expect(pubPc.addTrack).toHaveBeenCalledTimes(2);
    expect(playPc.addTrack).not.toHaveBeenCalled();
    expect(playPc.senders).toHaveLength(0);

    client.close();
  });

  it('creates no playSelective peer before the offer arrives', async () => {
    const { client } = await readyPublisher();

    const pending = client.playSelective({ streamId: 'play1' }).catch(() => {});
    await client.selectAudioInput('mic-2');

    expect(MockPC.instances).toHaveLength(0);

    client.close();
    await pending;
  });
});

describe('ready() outcome', () => {
  beforeEach(() => {
    MockWebSocket.instances = [];
    vi.stubGlobal('WebSocket', MockWebSocket);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const fastRetry = { websocketURL: 'wss://x', onlyDataChannel: true, reconnectConfig: { baseMs: 1, jitter: 0 } };

  it('rejects when the socket errors before opening, and a later attempt can still succeed', async () => {
    const client = new StreamingClient(fastRetry);
    const pending = client.ready();
    MockWebSocket.instances[0].fail();
    expect(await outcome(pending)).toMatchObject({ message: 'WebSocketNotConnected' });

    // the background retry opens a new socket
    await tick();
    expect(MockWebSocket.instances).toHaveLength(2);
    const again = client.ready();
    MockWebSocket.instances[1].open();
    expect(await outcome(again)).toBe('resolved');
    client.close();
  });

  it('rejects when the socket closes before opening', async () => {
    const client = new StreamingClient(fastRetry);
    const pending = client.ready();
    MockWebSocket.instances[0].drop();
    expect(await outcome(pending)).toMatchObject({ message: 'WebSocketNotConnected' });
    client.close();
  });

  it('rejects after close()', async () => {
    const client = new StreamingClient(fastRetry);
    const pending = client.ready();
    client.close();
    expect(await outcome(pending)).toMatchObject({ message: 'WebSocketNotConnected' });
    expect(await outcome(client.ready())).toMatchObject({ message: 'WebSocketNotConnected' });
  });

  it('rejects with SDKError', async () => {
    const client = new StreamingClient(fastRetry);
    const pending = client.ready();
    MockWebSocket.instances[0].fail();
    const failed = await outcome(pending);
    expect(failed).toBeInstanceOf(SDKError);
    expect(failed).toMatchObject({ code: 'WebSocketNotConnected' });
    client.close();
    expect(await outcome(client.ready())).toBeInstanceOf(SDKError);
  });

  it('the constructor throws without websocketURL', () => {
    expect(() => new StreamingClient({ onlyDataChannel: true })).toThrow();
    expect(() => new ConferenceClient({ onlyDataChannel: true })).toThrow();
  });
});

describe('publish() waits for local media', () => {
  beforeEach(() => {
    MockWebSocket.instances = [];
    MockPC.instances = [];
    vi.stubGlobal('WebSocket', MockWebSocket);
    vi.stubGlobal('RTCPeerConnection', MockPC);
    vi.stubGlobal('RTCSessionDescription', function (x: any) { return x; });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const clients = {
    StreamingClient: (c: StreamingClient | ConferenceClient) => (c as StreamingClient).publish('s1'),
    ConferenceClient: (c: StreamingClient | ConferenceClient) =>
      (c as ConferenceClient).publish({ streamId: 's1', roomId: 'r1' }),
  };

  for (const [name, publish] of Object.entries(clients)) {
    it(`${name}: publish() sends nothing until getUserMedia resolves`, async () => {
      let grant!: () => void;
      stubMedia((c) => new Promise((r) => (grant = () => r(streamFor(c)))));
      const opts = { websocketURL: 'wss://x', mediaConstraints: { audio: true, video: true } };
      const client = name === 'StreamingClient' ? new StreamingClient(opts) : new ConferenceClient(opts);
      const ws = MockWebSocket.instances[0];
      ws.open();
      await client.ready();

      const pending = publish(client).catch(() => {});
      await tick();
      expect(ws.sent.filter((m) => m.command === 'publish')).toHaveLength(0);

      grant();
      await waitForCommand(ws, 'publish');
      expect(ws.sent.filter((m) => m.command === 'publish')).toEqual([
        expect.objectContaining({ streamId: 's1', video: true, audio: true }),
      ]);
      client.close();
      await pending;
    });
  }

  it('rejects publish() with the getUserMedia error and sends nothing', async () => {
    const denied = Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' });
    stubMedia(async () => {
      throw denied;
    });
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    const errors: unknown[] = [];
    const client = new StreamingClient({ websocketURL: 'wss://x' });
    client.on('error', (e) => errors.push(e));
    const ws = MockWebSocket.instances[0];
    ws.open();
    await client.ready();
    await tick();
    // one event for the failed attempt, named like v1
    expect(errors).toEqual([{ error: 'NotAllowedError', message: 'Permission denied' }]);

    // publish retries once, fails again, and reports that failure once
    const failed = await client.publish('s1').catch((e: unknown) => e);
    expect(failed).toBeInstanceOf(SDKError);
    expect(failed).toMatchObject({ code: 'NotAllowedError', info: denied });
    await tick();
    expect(errors).toHaveLength(2);
    expect(errors[1]).toEqual({ error: 'NotAllowedError', message: 'Permission denied' });
    expect(ws.sent.filter((m) => m.command === 'publish')).toHaveLength(0);
    expect(unhandled).not.toHaveBeenCalled();
    process.off('unhandledRejection', unhandled);
    client.close();
  });

  it('maps getUserMedia failures to the v1 error names', async () => {
    for (const name of ['NotFoundError', 'NotReadableError', 'OverconstrainedError']) {
      MockWebSocket.instances = [];
      stubMedia(async () => {
        throw Object.assign(new Error(name), { name });
      });
      const client = new StreamingClient({ websocketURL: 'wss://x' });
      const errors: Array<{ error: string }> = [];
      client.on('error', (e) => errors.push(e));
      await tick();
      expect(errors.map((e) => e.error)).toEqual([name]);
      client.close();
    }
  });

  it('a late grant lets publish() acquire media on its own retry', async () => {
    let allow = false;
    stubMedia(async (c) => {
      if (!allow) throw Object.assign(new Error('denied'), { name: 'NotAllowedError' });
      return streamFor(c);
    });
    const client = new StreamingClient({ websocketURL: 'wss://x', mediaConstraints: { audio: true, video: true } });
    client.on('error', () => {});
    const ws = MockWebSocket.instances[0];
    ws.open();
    await client.ready();
    await tick();

    allow = true;
    const pending = client.publish('s1').catch(() => {});
    expect(await waitForCommand(ws, 'publish')).toMatchObject({ video: true, audio: true });
    client.close();
    await pending;
  });

  it('reports a failing startPublishing as an error event, not an unhandled rejection', async () => {
    stubMedia(async (c) => streamFor(c));
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    // play mode has no local stream, so the offer cannot be built
    const client = new StreamingClient({ websocketURL: 'wss://x', isPlayMode: true });
    const errors: Array<{ error: string }> = [];
    client.on('error', (e) => errors.push(e));
    const ws = MockWebSocket.instances[0];
    ws.open();
    const pending = client.publish('s1').catch(() => {});
    await waitForCommand(ws, 'publish');
    ws.serverSend({ command: 'start', streamId: 's1' });
    await tick();
    await tick();
    expect(errors.map((e) => e.error)).toEqual(['no_local_stream']);
    expect(unhandled).not.toHaveBeenCalled();
    process.off('unhandledRejection', unhandled);
    client.close();
    await pending;
  });
});

describe('play peer and ICE servers', () => {
  beforeEach(() => {
    MockWebSocket.instances = [];
    MockPC.instances = [];
    vi.stubGlobal('WebSocket', MockWebSocket);
    vi.stubGlobal('RTCPeerConnection', MockPC);
    vi.stubGlobal('RTCSessionDescription', function (x: any) { return x; });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const turn = {
    command: 'iceServerConfig',
    stunServerUri: 'turn:turn.example:3478',
    turnServerUsername: 'u',
    turnServerCredential: 'c',
  };

  it('creates the play peer on the offer, with the ICE servers from iceServerConfig', async () => {
    for (const Client of [StreamingClient, ConferenceClient]) {
      MockWebSocket.instances = [];
      MockPC.instances = [];
      const client = new Client({ websocketURL: 'wss://x', isPlayMode: true });
      const ws = MockWebSocket.instances[0];
      ws.open();
      await client.ready();

      const playing = (client as StreamingClient)
        .play(Client === StreamingClient ? 'v1' : ({ streamId: 'v1' } as never))
        .catch(() => {});
      await waitForCommand(ws, 'play');
      expect(MockPC.instances).toHaveLength(0);

      ws.serverSend(turn);
      ws.serverSend({ command: 'takeConfiguration', streamId: 'v1', type: 'offer', sdp: 'v=0' });
      await waitForCommand(ws, 'takeConfiguration');
      expect(MockPC.instances).toHaveLength(1);
      expect(MockPC.instances[0].config.iceServers).toContainEqual({
        urls: 'turn:turn.example:3478',
        username: 'u',
        credential: 'c',
      });
      expect(MockPC.instances[0].ondatachannel).toBeTypeOf('function');
      client.close();
      await playing;
    }
  });

  it('peerConnectionConfig wins over the server ICE config', async () => {
    const mine = { iceServers: [{ urls: 'turn:mine.example', username: 'me', credential: 'x' }] };
    const client = new StreamingClient({ websocketURL: 'wss://x', isPlayMode: true, peerConnectionConfig: mine });
    const ws = MockWebSocket.instances[0];
    ws.open();
    await client.ready();
    // v1 parity: user-defined ICE servers are not requested from the server
    expect(ws.sent.filter((m) => m.command === 'getIceServerConfig')).toHaveLength(0);

    const playing = client.play('v1').catch(() => {});
    await waitForCommand(ws, 'play');
    ws.serverSend(turn);
    ws.serverSend({ command: 'takeConfiguration', streamId: 'v1', type: 'offer', sdp: 'v=0' });
    await waitForCommand(ws, 'takeConfiguration');
    expect(MockPC.instances[0].config.iceServers).toEqual(mine.iceServers);
    client.close();
    await playing;
  });

  it('peerConnectionConfig without iceServers keeps the default STUN server', async () => {
    const client = new StreamingClient({
      websocketURL: 'wss://x',
      isPlayMode: true,
      peerConnectionConfig: { iceTransportPolicy: 'relay' },
    });
    const ws = MockWebSocket.instances[0];
    ws.open();
    const playing = client.play('v1').catch(() => {});
    await waitForCommand(ws, 'play');
    ws.serverSend({ command: 'takeConfiguration', streamId: 'v1', type: 'offer', sdp: 'v=0' });
    await waitForCommand(ws, 'takeConfiguration');
    expect(MockPC.instances[0].config).toEqual({
      iceServers: [{ urls: 'stun:stun1.l.google.com:19302' }],
      iceTransportPolicy: 'relay',
    });
    client.close();
    await playing;
  });
});

describe('protocol and per-stream cleanup', () => {
  beforeEach(() => {
    MockWebSocket.instances = [];
    MockPC.instances = [];
    vi.stubGlobal('WebSocket', MockWebSocket);
    vi.stubGlobal('RTCPeerConnection', MockPC);
    vi.stubGlobal('RTCSessionDescription', function (x: any) { return x; });
    vi.stubGlobal('RTCIceCandidate', function (x: any) { return x; });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('close() emits closed once', async () => {
    const client = new StreamingClient({ websocketURL: 'wss://x', onlyDataChannel: true });
    MockWebSocket.instances[0].open();
    await client.ready();
    const closed = vi.fn();
    client.on('closed', closed);
    client.close();
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('a server stop frame sends nothing back', async () => {
    const client = new StreamingClient({ websocketURL: 'wss://x', isPlayMode: true });
    const ws = MockWebSocket.instances[0];
    ws.open();
    const finished = vi.fn();
    client.on('play_finished', finished);
    const playing = client.play('v1').catch((e: unknown) => e);
    await waitForCommand(ws, 'play');
    ws.serverSend({ command: 'stop', streamId: 'v1' });
    expect(ws.sent.filter((m) => m.command === 'stop')).toHaveLength(0);
    expect(finished).toHaveBeenCalledWith({ streamId: 'v1' });
    // it ends a play still waiting for play_started, too
    expect(await playing).toMatchObject({ code: 'stream_stopped' });
    client.close();
  });

  it('a failed answer is an error event for its stream, a failed queued candidate is logged', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    const client = new StreamingClient({ websocketURL: 'wss://x', onlyDataChannel: true });
    const ws = MockWebSocket.instances[0];
    ws.open();
    const errors: unknown[] = [];
    client.on('error', (e) => errors.push(e));
    const starts = [client.publish('s1'), client.publish('s2')].map((p) => p.catch(() => {}));
    await tick();
    ws.serverSend({ command: 'start', streamId: 's1' });
    ws.serverSend({ command: 'start', streamId: 's2' });
    await tick();
    const [pc1, pc2] = MockPC.instances;
    pc1.setRemoteDescription = async () => {
      throw new Error('bad sdp');
    };
    (pc2 as any).addIceCandidate = async () => {
      throw new Error('bad candidate');
    };
    // queued until s2's answer is applied, then flushed
    ws.serverSend({ command: 'takeCandidate', streamId: 's2', label: 0, candidate: 'candidate udp' });
    ws.serverSend({ command: 'takeConfiguration', streamId: 's1', type: 'answer', sdp: 'v=0' });
    ws.serverSend({ command: 'takeConfiguration', streamId: 's2', type: 'answer', sdp: 'v=0' });
    await tick();
    await tick();

    expect(errors).toEqual([{ error: 'notSetRemoteDescription', message: expect.any(Error), streamId: 's1' }]);
    expect(unhandled).not.toHaveBeenCalled();
    process.off('unhandledRejection', unhandled);
    client.close();
    await Promise.all(starts);
  });

  it('a candidate that cannot be constructed is logged, and the answer still applies', async () => {
    vi.stubGlobal('RTCIceCandidate', function () {
      throw new TypeError('bad candidate');
    });
    const client = new StreamingClient({ websocketURL: 'wss://x', onlyDataChannel: true });
    const ws = MockWebSocket.instances[0];
    ws.open();
    const errors: unknown[] = [];
    client.on('error', (e) => errors.push(e));
    const publishing = client.publish('s1');
    await waitForCommand(ws, 'publish');
    ws.serverSend({ command: 'start', streamId: 's1' });
    await waitForCommand(ws, 'takeConfiguration');
    ws.serverSend({ command: 'takeCandidate', streamId: 's1', label: 0, candidate: 'candidate udp' });
    ws.serverSend({ command: 'takeConfiguration', streamId: 's1', type: 'answer', sdp: 'v=0' });
    await tick();
    expect(errors).toEqual([]);
    ws.serverSend(started('publish_started', 's1'));
    expect(await outcome(publishing)).toBe('resolved');
    client.close();
  });

  it('stop() leaves no per-stream state or timer behind', async () => {
    vi.stubGlobal('AudioContext', vi.fn(() => ({
      close: vi.fn(async () => {}),
      createMediaStreamSource: () => ({ connect: vi.fn(), disconnect: vi.fn() }),
      createAnalyser: () => ({ fftSize: 0, frequencyBinCount: 4, getByteTimeDomainData: vi.fn(), disconnect: vi.fn() }),
    })));
    const client = new StreamingClient({ websocketURL: 'wss://x', isPlayMode: true });
    const ws = MockWebSocket.instances[0];
    ws.open();
    const playing = client.play('v1');
    await waitForCommand(ws, 'play');
    ws.serverSend({ command: 'takeCandidate', streamId: 'v1', label: 0, candidate: 'candidate udp' });
    ws.serverSend({ command: 'takeConfiguration', streamId: 'v1', type: 'offer', sdp: 'v=0', idMapping: { '0': 't1' } });
    await waitForCommand(ws, 'takeConfiguration');
    ws.serverSend(started('play_started', 'v1'));
    await playing;
    const remote = new MockStream([]);
    MockPC.instances[0].ontrack!({ streams: [remote], track: { id: 'x' }, transceiver: { mid: '0' } });
    // only intervals created from here on are counted
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    client.enableStats('v1', 1000);
    await client.enableRemoteAudioLevel('v1', () => {}, 100);
    MockPC.instances[0].iceConnectionState = 'disconnected';
    MockPC.instances[0].oniceconnectionstatechange!();

    void client.stop('v1');

    const c = client as any;
    for (const map of [c.peers, c.activeStreams, c.remoteDescriptionSet, c.candidateQueue, c.remoteStreams,
      c.lastReconnectAt, c.reconnectAttempts, c.reconnectInFlight, c.reconnectTimers, c.remoteMeters]) {
      expect(map.has('v1')).toBe(false);
    }
    expect(c.idMapping.v1).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    client.close();
  });
});

describe('publish() and play() resolve when the stream is live', () => {
  beforeEach(() => {
    MockWebSocket.instances = [];
    MockPC.instances = [];
    vi.stubGlobal('WebSocket', MockWebSocket);
    vi.stubGlobal('RTCPeerConnection', MockPC);
    vi.stubGlobal('RTCSessionDescription', function (x: any) { return x; });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  /** Data-only client over an open socket, so publish needs no camera; reconnects after ~1 ms. */
  async function openClient(opts: Record<string, unknown> = {}) {
    const client = new StreamingClient({
      websocketURL: 'wss://x',
      onlyDataChannel: true,
      reconnectConfig: { baseMs: 1, jitter: 0 },
      ...opts,
    });
    const ws = MockWebSocket.instances[MockWebSocket.instances.length - 1];
    ws.open();
    await client.ready();
    return { client, ws };
  }

  it('publish() resolves on publish_started, not when the command is sent', async () => {
    const { client, ws } = await openClient();
    const pending = client.publish('s1');
    await waitForCommand(ws, 'publish');
    ws.serverSend({ command: 'start', streamId: 's1' });
    await waitForCommand(ws, 'takeConfiguration');
    expect(await outcome(pending)).toBe('pending');

    ws.serverSend(started('publish_started', 's1'));
    expect(await outcome(pending)).toBe('resolved');
    client.close();
  });

  it('play() resolves on play_started', async () => {
    const { client, ws } = await openClient({ onlyDataChannel: false, isPlayMode: true });
    const pending = client.play('v1');
    await waitForCommand(ws, 'play');
    expect(await outcome(pending)).toBe('pending');

    ws.serverSend(started('play_started', 'v1'));
    expect(await outcome(pending)).toBe('resolved');
    client.close();
  });

  it('rejects with the server definition as the code on an error frame for that stream', async () => {
    const { client, ws } = await openClient();
    const s1 = client.publish('s1');
    const s2 = client.publish('s2');
    await tick();
    ws.serverSend({ command: 'error', definition: 'unauthorized_access', streamId: 's1' });

    const failed = await outcome(s1);
    expect(failed).toBeInstanceOf(SDKError);
    expect(failed).toMatchObject({ code: 'unauthorized_access' });
    expect(await outcome(s2)).toBe('pending');
    client.close();
  });

  it('an error frame without streamId settles a pending start only when it is the only one', async () => {
    const { client, ws } = await openClient();
    const s1 = client.publish('s1');
    const s2 = client.publish('s2');
    await tick();
    ws.serverSend({ command: 'error', definition: 'highResourceUsage' });
    expect(await outcome(s1)).toBe('pending');
    expect(await outcome(s2)).toBe('pending');

    ws.serverSend(started('publish_started', 's2'));
    expect(await outcome(s2)).toBe('resolved');
    ws.serverSend({ command: 'error', definition: 'highResourceUsage' });
    expect(await outcome(s1)).toMatchObject({ code: 'highResourceUsage' });
    client.close();
  });

  it('rejects on timeout and leaves nothing behind, also after a socket reopen', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { client, ws } = await openClient();
    const pending = watch(client.publish('s1'));
    await vi.advanceTimersByTimeAsync(14_999);
    expect(pending.state).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    expect(pending.error).toBeInstanceOf(SDKError);
    expect(pending.error).toMatchObject({ code: 'timeout' });

    // cleaned up: the server is told, nothing is active and no timer is left
    expect(ws.sent.filter((m) => m.command === 'stop')).toEqual([{ command: 'stop', streamId: 's1' }]);
    expect((client as any).activeStreams.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    ws.drop();
    await vi.advanceTimersByTimeAsync(10);
    const ws2 = MockWebSocket.instances[1];
    ws2.open();
    await vi.advanceTimersByTimeAsync(5000);
    expect(ws2.sent.filter((m) => m.command === 'publish')).toHaveLength(0);
    client.close();
  });

  it('rejects when the socket drops while waiting, and the new socket does not restart it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { client, ws } = await openClient();
    const pending = watch(client.publish('s1'));
    await vi.advanceTimersByTimeAsync(0);
    ws.drop();
    await vi.advanceTimersByTimeAsync(0);
    expect(pending.error).toBeInstanceOf(SDKError);
    expect(pending.error).toMatchObject({ code: 'WebSocketNotConnected' });

    await vi.advanceTimersByTimeAsync(10);
    const ws2 = MockWebSocket.instances[1];
    ws2.open();
    await vi.advanceTimersByTimeAsync(5000);
    expect(ws2.sent.filter((m) => m.command === 'publish')).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
    client.close();
  });

  it('rejects when stop() or close() is called while waiting', async () => {
    const { client } = await openClient();
    const s1 = client.publish('s1');
    const s2 = client.publish('s2');
    await tick();

    void client.stop('s1');
    expect(await outcome(s1)).toMatchObject({ code: 'stream_stopped' });
    expect(await outcome(s2)).toBe('pending');
    client.close();
    expect(await outcome(s2)).toMatchObject({ code: 'stream_stopped' });
  });

  /** Error events, for the local-failure tests below. */
  function recordErrors(client: StreamingClient) {
    const errors: unknown[] = [];
    client.on('error', (e) => errors.push(e));
    return errors;
  }

  it('a failed start of publishing rejects publish() at once with its code', async () => {
    // play-only client: there is no local stream to publish
    const noStream = await openClient({ onlyDataChannel: false, isPlayMode: true });
    // data-only client whose offer cannot be created
    const noOffer = await openClient();
    vi.spyOn(MockPC.prototype, 'createOffer').mockRejectedValue(new Error('no offer'));
    for (const [{ client, ws }, code] of [[noStream, 'no_local_stream'], [noOffer, 'notSetLocalDescription']] as const) {
      const errors = recordErrors(client);
      const pending = client.publish('s1');
      await waitForCommand(ws, 'publish');
      ws.serverSend({ command: 'start', streamId: 's1' });
      const failed = await outcome(pending);
      expect(failed).toBeInstanceOf(SDKError);
      expect(failed).toMatchObject({ code });
      expect(errors).toEqual([{ error: code, message: expect.anything(), streamId: 's1' }]);
      client.close();
    }
  });

  it('a failed remote description on the answer rejects publish() at once', async () => {
    const { client, ws } = await openClient();
    const errors = recordErrors(client);
    const pending = client.publish('s1');
    await waitForCommand(ws, 'publish');
    ws.serverSend({ command: 'start', streamId: 's1' });
    await waitForCommand(ws, 'takeConfiguration');
    MockPC.instances[0].setRemoteDescription = async () => {
      throw new Error('bad sdp');
    };
    ws.serverSend({ command: 'takeConfiguration', streamId: 's1', type: 'answer', sdp: 'v=0' });
    expect(await outcome(pending)).toMatchObject({ code: 'notSetRemoteDescription' });
    expect(errors).toEqual([{ error: 'notSetRemoteDescription', message: expect.any(Error), streamId: 's1' }]);
    client.close();
  });

  it('a failed remote description on the offer rejects play() at once', async () => {
    const { client, ws } = await openClient({ onlyDataChannel: false, isPlayMode: true });
    const errors = recordErrors(client);
    vi.spyOn(MockPC.prototype, 'setRemoteDescription').mockRejectedValue(new Error('bad sdp'));
    const pending = client.play('v1');
    await waitForCommand(ws, 'play');
    ws.serverSend({ command: 'takeConfiguration', streamId: 'v1', type: 'offer', sdp: 'v=0' });
    expect(await outcome(pending)).toMatchObject({ code: 'notSetRemoteDescription' });
    expect(errors).toEqual([{ error: 'notSetRemoteDescription', message: expect.any(Error), streamId: 'v1' }]);
    client.close();
  });

  it('rejects a start for an id that is already active, leaving the active one alone', async () => {
    const { client, ws } = await openClient();
    const first = client.publish('s1');
    await tick();
    ws.serverSend(started('publish_started', 's1'));
    await first;

    const again = await client.publish('s1').catch((e: unknown) => e);
    expect(again).toBeInstanceOf(SDKError);
    expect(again).toMatchObject({ code: 'streamIdInUse' });
    expect(ws.sent.filter((m) => m.command === 'publish')).toHaveLength(1);
    expect(ws.sent.filter((m) => m.command === 'stop')).toHaveLength(0);
    expect((client as any).activeStreams.has('s1')).toBe(true);
    client.close();
  });
});
