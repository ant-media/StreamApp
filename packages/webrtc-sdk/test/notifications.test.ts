import { describe, it, expect, vi, afterEach } from 'vitest';
import { StreamingClient } from '../src/client/streaming-client.js';

if (typeof (global as any).MediaStream === 'undefined') {
  (global as any).MediaStream = class {} as any;
}

class MockPC {
  onicecandidate: ((ev: any) => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;
  ondatachannel: ((ev: any) => void) | null = null;
  iceConnectionState = 'new';
  getSenders() { return []; }
  addTrack() {}
  close() {}
  createDataChannel() { return { send() {}, addEventListener() {}, removeEventListener() {} }; }
  async createOffer(){ return { type: 'offer' as const, sdp: 'v=0\n' }; }
  async createAnswer(){ return { type: 'answer' as const, sdp: 'v=0\n' }; }
  async setLocalDescription() {}
  async setRemoteDescription() {}
}
// @ts-ignore
(global as any).RTCPeerConnection = MockPC;
// @ts-ignore
(global as any).RTCSessionDescription = function(x:any){ return x; };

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
  constructor(public url: string) { MockWebSocket.instances.push(this); }
  send(text: string) { this.sent.push(JSON.parse(text)); }
  close() { this.readyState = MockWebSocket.CLOSED; this.onclose?.({}); }
  open() { this.readyState = MockWebSocket.OPEN; this.onopen?.(); }
  serverSend(obj: Record<string, unknown>) { this.onmessage?.({ data: JSON.stringify(obj) }); }
}

/** Client over the mocked socket, opened. */
function openClient(opts: Record<string, unknown>) {
  vi.stubGlobal('WebSocket', MockWebSocket);
  const client = new StreamingClient({ websocketURL: 'wss://x', ...opts });
  const ws = MockWebSocket.instances[MockWebSocket.instances.length - 1];
  ws.open();
  return { client, ws };
}

describe('server notifications are the only source of started/finished', () => {
  it('publish_started fires exactly once, and only from a server notification', async () => {
    const sent: any[] = [];
    const adaptor = new StreamingClient({ websocketURL: 'wss://x', onlyDataChannel: true });
    // @ts-ignore
    adaptor['ws'] = { send: (t: string) => sent.push(JSON.parse(t)) } as any;
    // @ts-ignore
    adaptor['handleTransportEvent']('initialized', undefined as any);

    const started: string[] = [];
    adaptor.on('publish_started', ({ streamId }) => started.push(streamId));

    await adaptor.publish('s1');
    // the local offer used to emit publish_started here; it must not
    // @ts-ignore
    adaptor['handleTransportEvent']('start', { streamId: 's1' } as any);
    await new Promise((r) => setTimeout(r, 0));
    expect(sent.find((m) => m.command === 'takeConfiguration')).toBeTruthy();
    expect(started).toEqual([]);

    // @ts-ignore
    adaptor['handleTransportEvent']('notification', { definition: 'publish_started', streamId: 's1' } as any);
    expect(started).toEqual(['s1']);
  });

  it('play_started is not emitted when answering the server offer', async () => {
    const adaptor = new StreamingClient({ websocketURL: 'wss://x', isPlayMode: true });
    // @ts-ignore
    adaptor['ws'] = { send: vi.fn() } as any;
    // @ts-ignore
    adaptor['handleTransportEvent']('initialized', undefined as any);

    const started: string[] = [];
    adaptor.on('play_started', ({ streamId }) => started.push(streamId));

    await adaptor.play('v1');
    // @ts-ignore
    adaptor['handleTransportEvent']('takeConfiguration', { streamId: 'v1', sdp: 'v=0\n', type: 'offer' } as any);
    await new Promise((r) => setTimeout(r, 0));
    expect(started).toEqual([]);

    // @ts-ignore
    adaptor['handleTransportEvent']('notification', { definition: 'play_started', streamId: 'v1' } as any);
    expect(started).toEqual(['v1']);
  });

  it('stop() emits publish_finished once, swallowing the server duplicate', async () => {
    const adaptor = new StreamingClient({ websocketURL: 'wss://x', onlyDataChannel: true });
    // @ts-ignore
    adaptor['ws'] = { send: vi.fn() } as any;
    // @ts-ignore
    adaptor['handleTransportEvent']('initialized', undefined as any);

    const finished: string[] = [];
    adaptor.on('publish_finished', ({ streamId }) => finished.push(streamId));

    await adaptor.publish('s1');
    // @ts-ignore
    adaptor['handleTransportEvent']('start', { streamId: 's1' } as any);
    await new Promise((r) => setTimeout(r, 0));

    adaptor.stop('s1');
    expect(finished).toEqual(['s1']);

    // the server's own publish_finished for the same stream must not double-fire
    // @ts-ignore
    adaptor['handleTransportEvent']('notification', { definition: 'publish_finished', streamId: 's1' } as any);
    expect(finished).toEqual(['s1']);

    // an unrelated later finish still gets through
    // @ts-ignore
    adaptor['handleTransportEvent']('notification', { definition: 'publish_finished', streamId: 's2' } as any);
    expect(finished).toEqual(['s1', 's2']);
  });
});

describe('server frames that are top-level commands, not notification definitions', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // roomInformation / streamInformation / trackList arrive as {"command":"roomInformation",...}
  // (WebSocketCommunityHandler.sendRoomInformation, WebSocketEnterpriseHandler:1799/2862),
  // so keying them off `definition` never matched.
  it('routes roomInformation, streamInformation and trackList to named events', () => {
    const { client: adaptor, ws } = openClient({ isPlayMode: true });
    const seen: Record<string, unknown> = {};
    adaptor.on('room_information', p => (seen.room = p));
    adaptor.on('stream_information', p => (seen.stream = p));
    adaptor.on('track_list', p => (seen.tracks = p));

    ws.serverSend({ command: 'roomInformation', room: 'r1', streams: ['a'], streamList: [{ streamId: 'a' }] });
    ws.serverSend({ command: 'streamInformation', streamId: 's1', streamInfo: [{ streamHeight: 720 }] });
    ws.serverSend({ command: 'trackList', streamId: 's1', trackList: ['t1'] });

    expect((seen.room as any).room).toBe('r1');
    expect((seen.stream as any).streamInfo[0].streamHeight).toBe(720);
    expect((seen.tracks as any).trackList).toEqual(['t1']);
  });

  // server constant is LEAVED_THE_ROOM = "leavedFromRoom" (WebSocketConstants.java:120)
  it('emits room_left for the leavedFromRoom definition the server actually sends', () => {
    const { client: adaptor, ws } = openClient({ isPlayMode: true });
    const left: unknown[] = [];
    adaptor.on('room_left', p => left.push(p));

    ws.serverSend({ command: 'notification', definition: 'leavedFromRoom', ATTR_ROOM_NAME: 'r1' });
    expect(left).toHaveLength(1);

    // the older spelling is still accepted
    ws.serverSend({ command: 'notification', definition: 'leavedTheRoom', ATTR_ROOM_NAME: 'r1' });
    expect(left).toHaveLength(2);
  });
});

describe('notifications mapping', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('maps server notifications and closed/server_will_stop', async () => {
    const { client: adaptor, ws } = openClient({ isPlayMode: false, mediaConstraints: { video: false, audio: false } });
    const events: string[] = [];
    adaptor.on('publish_started', () => events.push('publish_started'));
    adaptor.on('publish_finished', () => events.push('publish_finished'));
    adaptor.on('play_started', () => events.push('play_started'));
    adaptor.on('play_finished', () => events.push('play_finished'));
    adaptor.on('closed', () => events.push('closed'));
    adaptor.on('server_will_stop', () => events.push('server_will_stop'));
    adaptor.on('notification:subscriberCount' as any, () => events.push('notif:subscriberCount'));
    adaptor.on('subscriber_count' as any, () => events.push('evt:subscriber_count'));

    const notify = (definition: string) => ws.serverSend({ command: 'notification', definition, streamId: 's' });
    notify('publish_started');
    notify('publish_finished');
    notify('play_started');
    notify('play_finished');
    // dynamic
    notify('subscriberCount');
    // v1 parity: the client drops the socket, which the app sees as closed
    ws.serverSend({ command: 'server_will_stop' });

    expect(events).toEqual([
      'publish_started',
      'publish_finished',
      'play_started',
      'play_finished',
      'evt:subscriber_count',
      'notif:subscriberCount',
      'server_will_stop',
      'closed',
    ]);
    adaptor.close();
  });
});


