import type {
  JoinOptions,
  JoinResult,
  PlaySelectiveOptions,
  StreamingClientOptions,
} from "../core/types.js";

import { BaseClient } from "./base-client.js";

/**
 * StreamingClient
 *
 * High-level SDK for simple publish/play scenarios (single-track). It wraps the base signaling
 * and media operations, providing convenience helpers like {@link createSession} and bandwidth
 * controls without the multitrack room semantics of {@link ConferenceClient}.
 */
export class StreamingClient extends BaseClient {
  /**
   * Register a plugin initializer to be invoked once the client is initialized.
   */
  static register(initMethod: (sdk: StreamingClient) => void): void {
    BaseClient.register(initMethod as (sdk: BaseClient) => void);
  }

  protected override onInitialized(): void {
    if (!this.userIceServers) this.sendCommand({ command: "getIceServerConfig" });
  }

  /**
   * Create a client, wait for readiness, and immediately join as publisher/player.
   * Optionally attempts to autoplay the provided `remoteVideo` element.
   */
  static async createSession(
    opts: StreamingClientOptions &
      Pick<JoinOptions, "role" | "streamId" | "token"> & {
        autoPlay?: boolean;
      }
  ): Promise<{ client: StreamingClient; result: JoinResult }> {
    const client = new StreamingClient(opts);
    await client.ready();
    const { role, streamId, token } = opts;
    const result = await client.join({ role, streamId, token });
    if (opts.autoPlay && opts.remoteVideo) {
      try {
        await opts.remoteVideo.play();
      } catch {
        // ignore autoplay errors (gesture required)
      }
    }
    return { client, result };
  }

  constructor(opts: StreamingClientOptions) {
    super(opts);
  }

  /**
   * Publish a simple single-track stream; resolves once the server reports it live.
   */
  async publish(streamId: string, token?: string): Promise<void> {
    await this.readyToPublish();
    this.log.info("publish %s", streamId);
    const stream = this.media.getLocalStream();
    const hasVideo = this.onlyDataChannel ? false : !!stream && stream.getVideoTracks().length > 0;
    const hasAudio = this.onlyDataChannel ? false : !!stream && stream.getAudioTracks().length > 0;
    await this.startStream(streamId, {
      mode: "publish",
      command: {
        command: "publish",
        streamId,
        token: token ?? "",
        video: hasVideo,
        audio: hasAudio,
      },
    });
  }

  /**
   * Play a simple single-track stream; resolves once the server reports it playing.
   */
  play(streamId: string, token?: string): Promise<void> {
    return this.playSelective({ streamId, token });
  }

  /**
   * Play selectively with optional track filtering (roomId-enabled servers only).
   */
  async playSelective(opts: PlaySelectiveOptions): Promise<void> {
    await this.ready();
    this.log.info("play %s", opts.streamId);
    await this.startStream(opts.streamId, {
      mode: "play",
      command: {
        command: "play",
        streamId: opts.streamId,
        token: opts.token ?? "",
        room: opts.roomId ?? "",
        trackList: opts.enableTracks ?? [],
        subscriberId: opts.subscriberId ?? "",
        subscriberCode: opts.subscriberCode ?? "",
        viewerInfo: opts.metaData ?? "",
        role: opts.role ?? "",
        userPublishId: "",
        disableTracksByDefault: opts.disableTracksByDefault ?? false,
      },
    });
  }

  /**
   * Publish or play by role; resolves once the stream is live.
   */
  async join(options: JoinOptions): Promise<JoinResult> {
    if (options.role === "publisher") await this.publish(options.streamId, options.token);
    else await this.play(options.streamId, options.token);
    return { streamId: options.streamId, state: "track_added" };
  }

  /**
   * Force a specific ABR height (or `auto`) for the viewer.
   */
  async forceStreamQuality(streamId: string, height: number | "auto"): Promise<void> {
    await this.ready();
    this.sendCommand({
      command: "forceStreamQuality",
      streamId,
      streamHeight: height === "auto" ? "auto" : height,
    });
  }

  /**
   * Change sender max bitrate (kbps). Use `"unlimited"` to remove cap.
   */
  async changeBandwidth(streamId: string, bandwidth: number | "unlimited"): Promise<void> {
    const ctx = this.peers.get(streamId);
    if (!ctx) return;
    const sender = ctx.videoSender || ctx.pc.getSenders().find(s => s.track?.kind === "video");
    if (!sender) return;
    const params = sender.getParameters();
    params.encodings = params.encodings || [{}];
    if (bandwidth === "unlimited") {
      delete (params.encodings[0] as Record<string, unknown>).maxBitrate;
    } else {
      (params.encodings[0] as Record<string, unknown>).maxBitrate = bandwidth * 1000;
    }
    try {
      await sender.setParameters(params);
    } catch (e) {
      this.log.warn("setParameters(maxBitrate) failed", e);
    }
  }

  /**
   * Set WebRTC `degradationPreference` for the video sender.
   */
  async setDegradationPreference(
    streamId: string,
    preference: "maintain-framerate" | "maintain-resolution" | "balanced"
  ): Promise<void> {
    const ctx = this.peers.get(streamId);
    if (!ctx) return;
    const sender = ctx.videoSender || ctx.pc.getSenders().find(s => s.track?.kind === "video");
    if (!sender) return;
    const params = sender.getParameters();
    try {
      (params as unknown as { degradationPreference?: string }).degradationPreference = preference;
      await sender.setParameters(params);
      this.log.info("Degradation Preference set to %s", preference);
    } catch (e) {
      this.log.warn("setParameters(degradationPreference) failed", e);
    }
  }

  /**
   * Toggle video server-side.
   */
  toggleVideo(streamId: string, trackId: string, enabled: boolean): void {
    this.sendCommand({ command: "toggleVideo", streamId, trackId, enabled });
  }

  /**
   * Toggle audio server-side.
   */
  toggleAudio(streamId: string, trackId: string, enabled: boolean): void {
    this.sendCommand({ command: "toggleAudio", streamId, trackId, enabled });
  }

  /**
   * Send a peer message in peer-to-peer mode.
   */
  peerMessage(streamId: string, definition: string, data: unknown): void {
    this.sendCommand({ command: "peerMessageCommand", streamId, definition, data });
  }

  /**
   * Register a push notification token to Ant Media Server.
   */
  registerPushNotificationToken(
    subscriberId: string,
    authToken: string,
    pushToken: string,
    tokenType: "fcm" | "apn"
  ): void {
    this.sendCommand({
      command: "registerPushNotificationToken",
      subscriberId,
      token: authToken,
      pnsRegistrationToken: pushToken,
      pnsType: tokenType,
    });
  }

  /**
   * Send push notification to users.
   */
  sendPushNotification(
    subscriberId: string,
    authToken: string,
    pushNotificationContent: Record<string, unknown>,
    subscriberIdsToNotify: string[]
  ): void {
    if (typeof pushNotificationContent !== "object") {
      throw new Error("pushNotificationContent must be an object");
    }
    if (!Array.isArray(subscriberIdsToNotify)) {
      throw new Error("subscriberIdsToNotify must be an array");
    }
    this.sendCommand({
      command: "sendPushNotification",
      subscriberId,
      token: authToken,
      pushNotificationContent,
      subscriberIdsToNotify,
    });
  }

  /**
   * Send push notification to a topic.
   */
  sendPushNotificationToTopic(
    subscriberId: string,
    authToken: string,
    pushNotificationContent: Record<string, unknown>,
    topic: string
  ): void {
    if (typeof pushNotificationContent !== "object") {
      throw new Error("pushNotificationContent must be an object");
    }
    this.sendCommand({
      command: "sendPushNotification",
      subscriberId,
      token: authToken,
      pushNotificationContent,
      topic,
    });
  }

  /**
   * Update metadata for a stream.
   */
  updateStreamMetaData(streamId: string, metaData: unknown): void {
    this.sendCommand({ command: "updateStreamMetaData", streamId, metaData });
  }
}
