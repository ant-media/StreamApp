import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ConferenceClient } from '../src/client/conference-client.js';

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

describe('signaling parity sends correct commands', () => {
  beforeEach(() => {
    // minimal PC mock
    // @ts-expect-error mock
    global.RTCPeerConnection = vi.fn(() => ({
      addTrack: vi.fn(),
      getSenders: vi.fn(() => []),
      close: vi.fn(),
      onicecandidate: null,
      oniceconnectionstatechange: null,
      ontrack: null,
      createDataChannel: vi.fn(),
    }));
  });

  it('toggleVideo/Audio and info APIs send expected payloads', async () => {
    vi.stubGlobal('WebSocket', MockWebSocket);
    const sdk = new ConferenceClient({ websocketURL: 'wss://x', onlyDataChannel: true });
    const ws = MockWebSocket.instances[0];
    ws.open();
    await sdk.ready();
    ws.sent.length = 0; // drop getIceServerConfig

    sdk.toggleVideo('s1', 't1', true);
    sdk.toggleAudio('s1', 't1', false);
    await sdk.getStreamInfo('s1');
    await sdk.getBroadcastObject('s1');
    await sdk.getRoomInfo('roomA', 's1');
    await sdk.getTracks('s1');
    await sdk.getSubtracks('s1', 'role', 0, 10);
    await sdk.getSubtrackCount('s1', 'role', 'active');
    await sdk.getSubscriberCount('s1');
    await sdk.getSubscriberList('s1', 0, 5);
    sdk.peerMessage('s1', 'PING', { x: 1 });
    await sdk.requestVideoTrackAssignments('s1');
    await sdk.assignVideoTrack('s1', 'vId', true);
    await sdk.updateVideoTrackAssignments({ streamId: 's1', offset: 0, size: 10 });
    await sdk.setMaxVideoTrackCount('s1', 6);

    const cmds = ws.sent.map(m => m.command);
    expect(cmds).toEqual([
      'toggleVideo',
      'toggleAudio',
      'getStreamInfo',
      'getBroadcastObject',
      'getRoomInfo',
      'getTrackList',
      'getSubtracks',
      'getSubtracksCount',
      'getSubscriberCount',
      'getSubscribers',
      'peerMessageCommand',
      'getVideoTrackAssignmentsCommand',
      'assignVideoTrackCommand',
      'updateVideoTrackAssignmentsCommand',
      'setMaxVideoTrackCountCommand',
    ]);
    sdk.close();
    vi.unstubAllGlobals();
  });
});


