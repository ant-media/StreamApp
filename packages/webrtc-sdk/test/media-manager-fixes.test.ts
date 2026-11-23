import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { MediaManager } from '../src/core/media-manager.js';

class MockTrack {
  kind: 'audio' | 'video';
  enabled = true;
  onended: (() => void) | null = null;
  stop = vi.fn();
  constructor(kind: 'audio' | 'video') { this.kind = kind; }
}
class MockStream {
  private tracks: MediaStreamTrack[];
  constructor(tracks: MediaStreamTrack[] = []) { this.tracks = tracks; }
  getTracks() { return this.tracks; }
  getVideoTracks() { return this.tracks.filter(t => t.kind === 'video'); }
  getAudioTracks() { return this.tracks.filter(t => t.kind === 'audio'); }
  addTrack(t: MediaStreamTrack) { this.tracks.push(t); }
  removeTrack(t: MediaStreamTrack) { this.tracks = this.tracks.filter(x => x !== t); }
}

let created: MockTrack[];
const track = (kind: 'audio' | 'video') => {
  const t = new MockTrack(kind);
  created.push(t);
  return t as unknown as MediaStreamTrack;
};

let getUserMedia: ReturnType<typeof vi.fn>;
let getDisplayMedia: ReturnType<typeof vi.fn>;
let enumerateDevices: ReturnType<typeof vi.fn>;
let addEventListener: ReturnType<typeof vi.fn>;
let removeEventListener: ReturnType<typeof vi.fn>;
let acquired: MockStream[];
let gains: Array<{ gain: { value: number } }>;
let createMediaStreamSource: ReturnType<typeof vi.fn>;
let closeContext: ReturnType<typeof vi.fn>;
let displayAudio: boolean;

// longer than the delayed stop of a replaced audio track
const settle = () => new Promise(r => setTimeout(r, 60));

describe('media-manager fixes', () => {
  beforeEach(() => {
    created = [];
    acquired = [];
    gains = [];
    displayAudio = false;
    getUserMedia = vi.fn(async (c: MediaStreamConstraints) => {
      // resolve on a macrotask: fire-and-forget callers must not appear to succeed
      await new Promise(r => setTimeout(r, 0));
      const s = new MockStream([
        ...(c.video ? [track('video')] : []),
        ...(c.audio ? [track('audio')] : []),
      ]);
      acquired.push(s);
      return s as unknown as MediaStream;
    });
    getDisplayMedia = vi.fn(async (c: MediaStreamConstraints) =>
      new MockStream([track('video'), ...(displayAudio && c.audio ? [track('audio')] : [])]) as unknown as MediaStream);
    enumerateDevices = vi.fn(async () => []);
    addEventListener = vi.fn();
    removeEventListener = vi.fn();
    vi.stubGlobal('navigator', {
      mediaDevices: { getUserMedia, getDisplayMedia, enumerateDevices, addEventListener, removeEventListener },
    });
    vi.stubGlobal('MediaStream', MockStream);
    createMediaStreamSource = vi.fn(() => ({ connect: (n: unknown) => n }));
    closeContext = vi.fn(async () => {});
    vi.stubGlobal('AudioContext', vi.fn(() => ({
      close: closeContext,
      createMediaStreamSource,
      createGain: vi.fn(() => {
        const g = { gain: { value: 1 }, connect: (n: unknown) => n };
        gains.push(g);
        return g;
      }),
      createMediaStreamDestination: vi.fn(() => ({ stream: new MockStream([track('audio')]) })),
      createAnalyser: vi.fn(() => ({
        fftSize: 256,
        frequencyBinCount: 128,
        getByteTimeDomainData: (d: Uint8Array) => d.fill(128),
        connect: vi.fn(),
      })),
    })));
    vi.stubGlobal('document', {
      createElement: (tag: string) =>
        tag === 'canvas'
          ? {
              width: 0,
              height: 0,
              getContext: () => ({ fillStyle: '', fillRect: vi.fn(), drawImage: vi.fn() }),
              captureStream: () => new MockStream([track('video')]),
            }
          : { srcObject: null, muted: false, videoWidth: 0, videoHeight: 0, play: async () => {} },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('applies the volume level on the first setVolumeLevel call', async () => {
    const mm = new MediaManager({ mediaConstraints: { audio: true, video: true } });
    await mm.initLocalStream();
    await mm.setVolumeLevel(0.3);
    expect(gains).toHaveLength(1);
    expect(gains[0].gain.value).toBe(0.3);
  });

  it('acquires the gain source mic with the selected audio input', async () => {
    const mm = new MediaManager({ mediaConstraints: { audio: true, video: true } });
    await mm.initLocalStream();
    await mm.selectAudioInput('mic-2');
    getUserMedia.mockClear();
    await mm.setVolumeLevel(0.5);
    expect(getUserMedia).toHaveBeenCalledWith({
      audio: { deviceId: { exact: 'mic-2' } },
      video: false,
    });
  });

  it('meters the probe stream, not the muted local stream', async () => {
    const mm = new MediaManager({ mediaConstraints: { audio: true, video: true } });
    await mm.initLocalStream();
    mm.muteLocalMic();
    await mm.enableAudioLevelWhenMuted(() => {});
    const probe = acquired[acquired.length - 1];
    expect(createMediaStreamSource).toHaveBeenCalledTimes(1);
    expect(createMediaStreamSource).toHaveBeenCalledWith(probe);
    expect(createMediaStreamSource).not.toHaveBeenCalledWith(mm.getLocalStream());
    mm.disableAudioLevelWhenMuted();
  });

  it('stopScreenShare swaps video only and leaves audio alone', async () => {
    const mm = new MediaManager({ mediaConstraints: { audio: true, video: true } });
    await mm.initLocalStream();
    await mm.startScreenShare();
    const audio = mm.getLocalStream()!.getAudioTracks()[0];
    getUserMedia.mockClear();

    await mm.stopScreenShare();

    expect(audio.stop).not.toHaveBeenCalled();
    expect(mm.getLocalStream()!.getAudioTracks()[0]).toBe(audio);
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(getUserMedia).toHaveBeenCalledWith({ video: true, audio: false });
  });

  it('stopScreenShare after a mixed share brings back a plain mic and releases the mix', async () => {
    displayAudio = true;
    const mm = new MediaManager({ mediaConstraints: { audio: true, video: true } });
    await mm.initLocalStream();
    await mm.startScreenShare();
    const mixMic = acquired[acquired.length - 1].getAudioTracks()[0];
    const mixed = mm.getLocalStream()!.getAudioTracks()[0];
    getUserMedia.mockClear();

    await mm.stopScreenShare();
    await settle();

    expect(mixMic.stop).toHaveBeenCalled();
    expect(mixed.stop).toHaveBeenCalled();
    expect(getUserMedia).toHaveBeenCalledWith({ audio: true, video: false });
    const mic = acquired.filter(s => s.getAudioTracks().length > 0).pop()!.getAudioTracks()[0];
    expect(mm.getLocalStream()!.getAudioTracks()).toEqual([mic]);
    expect((mm as any).primaryGainNode).toBeNull();
    expect((mm as any).secondaryGainNode).toBeNull();
    expect((mm as any).mixMicStream).toBeNull();
  });

  it('stopScreenShare after a mixed share keeps the user volume on the restored mic', async () => {
    displayAudio = true;
    const mm = new MediaManager({ mediaConstraints: { audio: true, video: true } });
    await mm.initLocalStream();
    await mm.setVolumeLevel(0.3);
    await mm.startScreenShare();
    const mixMic = acquired[acquired.length - 1].getAudioTracks()[0];
    const gainsBefore = gains.length;

    await mm.stopScreenShare();
    await settle();

    expect(mixMic.stop).toHaveBeenCalled();
    expect(gains).toHaveLength(gainsBefore + 1);
    const gain = gains[gains.length - 1];
    expect(gain.gain.value).toBe(0.3);
    expect((mm as any).primaryGainNode).toBe(gain);
    expect((mm as any).secondaryGainNode).toBeNull();
    // outgoing audio is the processed track, not a raw capture
    // acquired[0] is the local stream itself
    const raw = acquired.slice(1).flatMap(s => s.getAudioTracks());
    expect(raw).not.toContain(mm.getLocalStream()!.getAudioTracks()[0]);
  });

  it('stopScreenShare after a mixed share releases the gain mic when the volume went back to 1', async () => {
    displayAudio = true;
    const mm = new MediaManager({ mediaConstraints: { audio: true, video: true } });
    await mm.initLocalStream();
    await mm.setVolumeLevel(0.3);
    const gainMic = acquired[acquired.length - 1].getAudioTracks()[0];
    await mm.setVolumeLevel(1);
    await mm.startScreenShare();
    const gainsBefore = gains.length;

    await mm.stopScreenShare();
    await settle();

    expect(gainMic.stop).toHaveBeenCalled();
    expect(gains).toHaveLength(gainsBefore + 1);
    expect(gains[gains.length - 1].gain.value).toBe(1);
    expect((mm as any).primaryGainNode).toBe(gains[gains.length - 1]);
  });

  it('stopScreenWithCameraOverlay swaps video only and leaves audio alone', async () => {
    const mm = new MediaManager({ mediaConstraints: { audio: true, video: true } });
    await mm.initLocalStream();
    const audio = mm.getLocalStream()!.getAudioTracks()[0];
    await mm.startScreenWithCameraOverlay();
    getUserMedia.mockClear();

    await mm.stopScreenWithCameraOverlay();

    expect(audio.stop).not.toHaveBeenCalled();
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(getUserMedia).toHaveBeenCalledWith({ video: true, audio: false });
  });

  it('honors the selected camera when restoring after screen share', async () => {
    const mm = new MediaManager({ mediaConstraints: { audio: true, video: true } });
    await mm.initLocalStream();
    await mm.selectVideoInput('cam-2');
    await mm.startScreenShare();
    getUserMedia.mockClear();
    await mm.stopScreenShare();
    expect(getUserMedia).toHaveBeenCalledWith({
      video: { deviceId: { exact: 'cam-2' } },
      audio: false,
    });
  });

  it('keeps a muted mic muted across selectAudioInput', async () => {
    const mm = new MediaManager({ mediaConstraints: { audio: true, video: true } });
    await mm.initLocalStream();
    mm.muteLocalMic();
    await mm.selectAudioInput('mic-2');
    const mic = acquired[acquired.length - 1].getAudioTracks()[0];
    expect(mic.enabled).toBe(false);
    await settle();
    expect(mm.getLocalStream()!.getAudioTracks()).toHaveLength(1);
    expect(mm.getLocalStream()!.getAudioTracks()[0]).toBe(mic);
    mm.unmuteLocalMic();
    expect(mic.enabled).toBe(true);
  });

  it('keeps a muted mic muted when screen share mixes system audio', async () => {
    displayAudio = true;
    const mm = new MediaManager({ mediaConstraints: { audio: true, video: true } });
    await mm.initLocalStream();
    mm.muteLocalMic();
    await mm.startScreenShare();
    await settle();
    const audio = mm.getLocalStream()!.getAudioTracks();
    expect(audio).toHaveLength(1);
    expect(audio[0].enabled).toBe(false);
  });

  it('applies a stored mute and pause to a re-initialized stream', async () => {
    const mm = new MediaManager({ mediaConstraints: { audio: true, video: true } });
    await mm.initLocalStream();
    mm.muteLocalMic();
    mm.pauseLocalTrack('video');
    await mm.initLocalStream();
    const s = mm.getLocalStream()!;
    expect(s.getAudioTracks()[0].enabled).toBe(false);
    expect(s.getVideoTracks()[0].enabled).toBe(false);
  });

  it('devicechange only refreshes the device list', async () => {
    enumerateDevices.mockResolvedValue([
      { kind: 'videoinput', deviceId: 'cam-1', label: 'Cam' },
      { kind: 'audioinput', deviceId: 'mic-1', label: 'Mic' },
    ]);
    const mm = new MediaManager({ mediaConstraints: { audio: true, video: true } });
    await mm.initLocalStream();
    const before = [...mm.getLocalStream()!.getTracks()];
    const onDevices = vi.fn();
    mm.on('devices_updated', onDevices);
    getUserMedia.mockClear();
    const onChange = addEventListener.mock.calls.find(c => c[0] === 'devicechange')![1];

    onChange();
    await settle();

    expect(getUserMedia).not.toHaveBeenCalled();
    expect(mm.getLocalStream()!.getTracks()).toEqual(before);
    expect(onDevices).toHaveBeenCalledTimes(1);
  });

  it('stores the camera selection while the camera is off', async () => {
    const mm = new MediaManager({ mediaConstraints: { audio: true, video: true } });
    await mm.initLocalStream();
    mm.turnOffLocalCamera();
    getUserMedia.mockClear();

    await mm.selectVideoInput('cam-2');
    expect(getUserMedia).not.toHaveBeenCalled();

    await mm.turnOnLocalCamera();
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(getUserMedia).toHaveBeenCalledWith({ video: { deviceId: { exact: 'cam-2' } }, audio: false });
  });

  it('stores the camera selection while a screen share is active', async () => {
    const mm = new MediaManager({ mediaConstraints: { audio: true, video: true } });
    await mm.initLocalStream();
    await mm.startScreenShare();
    const screen = mm.getLocalStream()!.getVideoTracks()[0];
    getUserMedia.mockClear();

    await mm.selectVideoInput('cam-2');
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(mm.getLocalStream()!.getVideoTracks()).toHaveLength(1);
    expect(mm.getLocalStream()!.getVideoTracks()[0]).toBe(screen);
  });

  it('restores the camera on the senders when the browser ends the screen share', async () => {
    const mm = new MediaManager({ mediaConstraints: { audio: true, video: true } });
    await mm.initLocalStream();
    await mm.startScreenShare();
    const screen = mm.getLocalStream()!.getVideoTracks()[0] as unknown as MockTrack;
    const changed = vi.fn();
    mm.on('local_tracks_changed', changed);

    screen.onended!();
    await settle();

    const cam = acquired[acquired.length - 1].getVideoTracks()[0];
    expect(mm.getLocalStream()!.getVideoTracks()).toHaveLength(1);
    expect(mm.getLocalStream()!.getVideoTracks()[0]).toBe(cam);
    expect(changed).toHaveBeenCalled();
  });

  it('startScreenShare without system audio leaves the audio track alone', async () => {
    const mm = new MediaManager({ mediaConstraints: { audio: true, video: true } });
    await mm.initLocalStream();
    const audio = mm.getLocalStream()!.getAudioTracks()[0];
    await mm.startScreenShare();
    await settle();
    expect(mm.getLocalStream()!.getAudioTracks()).toHaveLength(1);
    expect(mm.getLocalStream()!.getAudioTracks()[0]).toBe(audio);
    expect(audio.stop).not.toHaveBeenCalled();
  });

  it('rebuilds the gain chain on the new mic with the stored level', async () => {
    const mm = new MediaManager({ mediaConstraints: { audio: true, video: true } });
    await mm.initLocalStream();
    await mm.setVolumeLevel(0.3);
    await mm.selectAudioInput('mic-2');
    await settle();

    const mic = acquired[acquired.length - 1];
    expect(getUserMedia).toHaveBeenLastCalledWith({ audio: { deviceId: { exact: 'mic-2' } }, video: false });
    expect(gains).toHaveLength(2);
    expect(gains[1].gain.value).toBe(0.3);
    expect(createMediaStreamSource).toHaveBeenLastCalledWith(mic);
    expect(mm.getLocalStream()!.getAudioTracks()).not.toContain(mic.getAudioTracks()[0]);
  });

  it('runs the muted probe and the local meter independently', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const mm = new MediaManager({ mediaConstraints: { audio: true, video: true } });
    await mm.initLocalStream();
    const local = vi.fn();
    const probe = vi.fn();
    await mm.enableAudioLevelForLocalStream(local, 200);
    await mm.enableAudioLevelWhenMuted(probe);
    vi.advanceTimersByTime(200);
    expect(local).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenCalledTimes(1);

    mm.disableAudioLevelWhenMuted();
    vi.advanceTimersByTime(200);
    expect(local).toHaveBeenCalledTimes(2);
    expect(probe).toHaveBeenCalledTimes(1);

    await mm.enableAudioLevelWhenMuted(probe);
    mm.disableAudioLevelForLocalStream();
    vi.advanceTimersByTime(200);
    expect(local).toHaveBeenCalledTimes(2);
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it('dispose releases every track, timer and listener and can run twice', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    displayAudio = true;
    const localVideo = { srcObject: null } as unknown as HTMLVideoElement;
    const mm = new MediaManager({ mediaConstraints: { audio: true, video: true }, localVideo });
    await mm.initLocalStream();
    await mm.setVolumeLevel(0.5); // gain input mic
    await mm.startScreenShare(); // screen video, system audio, mix mic
    await mm.startScreenWithCameraOverlay(); // overlay timer, overlay camera
    mm.turnOffLocalCamera(); // black track, frame timer
    await mm.enableAudioLevelForLocalStream(() => {});
    await mm.enableAudioLevelWhenMuted(() => {}); // probe mic
    expect(vi.getTimerCount()).toBe(4);

    mm.dispose();
    await settle();

    expect(created.filter(t => t.stop.mock.calls.length === 0)).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    expect(closeContext).toHaveBeenCalledTimes(1);
    const onChange = addEventListener.mock.calls.find(c => c[0] === 'devicechange')![1];
    expect(removeEventListener).toHaveBeenCalledWith('devicechange', onChange);
    expect(localVideo.srcObject).toBeNull();

    expect(() => mm.dispose()).not.toThrow();
    expect(closeContext).toHaveBeenCalledTimes(1);
  });

  it('constructs without a document (SSR)', () => {
    vi.stubGlobal('document', undefined);
    expect(() => {
      const mm = new MediaManager({ mediaConstraints: { audio: true, video: true } });
      mm.turnOffLocalCamera();
    }).not.toThrow();
  });
});
