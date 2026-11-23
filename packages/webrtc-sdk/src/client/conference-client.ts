import type {
  ConferenceClientOptions,
  ConferencePlayOptions,
  ConferencePublishOptions,
  JoinOptions,
  JoinResult,
  PlaySelectiveOptions,
  RoomJoinOptions,
  UpdateVideoTrackAssignmentsOptions,
} from "../core/types.js";

import { BaseClient } from "./base-client.js";

/**
 * ConferenceClient
 *
 * High-level SDK for Ant Media multitrack conferences. It publishes a participant stream as a
 * subtrack of a room (main track) and plays the room with all (or selected) subtracks over a
 * single RTCPeerConnection. It also exposes helpers for track assignment/pagination and room
 * information queries.
 *
 * Typical usage:
 * 1. Optionally publish your local stream as a subtrack of a room using {@link publish}.
 * 2. Play the room using {@link play} to receive other participants' subtracks.
 * 3. Listen to `newTrackAvailable` events to attach incoming tracks to media elements.
 */
export class ConferenceClient extends BaseClient {
  static register(initMethod: (sdk: ConferenceClient) => void): void {
    BaseClient.register(initMethod as (sdk: BaseClient) => void);
  }

  /**
   * Create a ConferenceClient.
   * @param opts Client options including signaling endpoints and media constraints.
   */
  constructor(opts: ConferenceClientOptions) {
    super(opts);
  }

  protected override onInitialized(): void {
    if (!this.userIceServers) this.sendCommand({ command: "getIceServerConfig" });
  }

  /**
   * Publish a participant stream as a subtrack of the given room; resolves once it is live.
   * @param opts Options including `streamId` (your publish id) and `roomId` (main track id).
   *             `metaData` may include user state (e.g., camera/mic status) as JSON.
   */
  async publish(opts: ConferencePublishOptions): Promise<void> {
    await this.readyToPublish();
    const stream = this.media.getLocalStream();
    const hasVideo = this.onlyDataChannel ? false : !!stream && stream.getVideoTracks().length > 0;
    const hasAudio = this.onlyDataChannel ? false : !!stream && stream.getAudioTracks().length > 0;
    await this.startStream(opts.streamId, {
      mode: "publish",
      command: {
        command: "publish",
        streamId: opts.streamId,
        token: opts.token ?? "",
        mainTrack: opts.roomId,
        streamName: opts.streamName ?? "",
        metaData: opts.metaData ?? "",
        role: opts.role ?? "",
        subscriberId: opts.subscriberId ?? "",
        subscriberCode: opts.subscriberCode ?? "",
        video: hasVideo,
        audio: hasAudio,
      },
    });
  }

  /**
   * Play a room (main track); resolves once the server reports it playing. The server sends an
   * SDP offer with the enabled subtracks; each incoming media track emits `newTrackAvailable`.
   * @param opts Options including `streamId` (room id to use on the PC) and `roomId` (room).
   */
  async play(opts: ConferencePlayOptions): Promise<void> {
    await this.ready();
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
        subscriberName: opts.subscriberName ?? "",
        userPublishId: opts.userPublishId ?? "",
        disableTracksByDefault: opts.disableTracksByDefault ?? false,
      },
    });
  }

  /**
   * Start a selective play session with optional `enableTracks` and `disableTracksByDefault`.
   * This is useful for rendering a subset of participants.
   */
  playSelective(opts: PlaySelectiveOptions): Promise<void> {
    return this.play(opts);
  }

  /**
   * Publish or play by role; resolves once the stream is live.
   */
  async join(options: JoinOptions): Promise<JoinResult> {
    const { streamId, roomId, token } = options;
    if (options.role === "publisher") await this.publish({ streamId, roomId: roomId ?? "", token });
    else await this.play({ streamId, roomId, token });
    return { streamId, state: "track_added" };
  }

  /**
   * Legacy room-join command. For multitrack conferencing, prefer {@link publish} + {@link play}.
   */
  async joinRoom(opts: RoomJoinOptions): Promise<void> {
    await this.ready();
    const payload = {
      command: "joinRoom",
      room: opts.roomId,
      mainTrack: opts.roomId,
      streamId: opts.streamId ?? "",
      mode: opts.mode ?? "multitrack",
      streamName: opts.streamName ?? "",
      role: opts.role ?? "",
      metadata: opts.metaData ?? "",
    } as Record<string, unknown>;
    this.sendCommand(payload);
  }

  /**
   * Leave the room (server side). This will also close all peer connections for this client.
   */
  async leaveRoom(roomId: string, streamId?: string): Promise<void> {
    await this.ready();
    this.sendCommand({
      command: "leaveFromRoom",
      room: roomId,
      mainTrack: roomId,
      streamId: streamId ?? "",
    });
  }

  /**
   * Enable/disable a specific subtrack under a room (server forwards media when enabled).
   */
  async enableTrack(mainTrackId: string, trackId: string, enabled: boolean): Promise<void> {
    await this.ready();
    this.sendCommand({ command: "enableTrack", streamId: mainTrackId, trackId, enabled });
  }

  /**
   * Request current video track assignment list (useful for pagination/slot assignments).
   */
  async requestVideoTrackAssignments(streamId: string): Promise<void> {
    await this.ready();
    this.sendCommand({ command: "getVideoTrackAssignmentsCommand", streamId });
  }

  /**
   * Assign/unassign a specific video track under a main track (e.g. pin a participant).
   */
  async assignVideoTrack(streamId: string, videoTrackId: string, enabled: boolean): Promise<void> {
    await this.ready();
    this.sendCommand({ command: "assignVideoTrackCommand", streamId, videoTrackId, enabled });
  }

  /**
   * Update pagination window for video track assignments.
   */
  async updateVideoTrackAssignments(opts: UpdateVideoTrackAssignmentsOptions): Promise<void> {
    await this.ready();
    this.sendCommand({
      command: "updateVideoTrackAssignmentsCommand",
      streamId: opts.streamId,
      offset: opts.offset,
      size: opts.size,
    });
  }

  /**
   * Set the maximum number of video tracks the server should forward for the room.
   */
  async setMaxVideoTrackCount(streamId: string, maxTrackCount: number): Promise<void> {
    await this.ready();
    this.sendCommand({ command: "setMaxVideoTrackCountCommand", streamId, maxTrackCount });
  }

  /**
   * Force a specific ABR height for the current viewer session (or `auto`).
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
   * Toggle a video track server-side.
   */
  toggleVideo(streamId: string, trackId: string, enabled: boolean): void {
    this.sendCommand({ command: "toggleVideo", streamId, trackId, enabled });
  }

  /**
   * Toggle an audio track server-side.
   */
  toggleAudio(streamId: string, trackId: string, enabled: boolean): void {
    this.sendCommand({ command: "toggleAudio", streamId, trackId, enabled });
  }

  /**
   * Send a peer message to another participant in a peer-to-peer session.
   */
  peerMessage(streamId: string, definition: string, data: unknown): void {
    this.sendCommand({ command: "peerMessageCommand", streamId, definition, data });
  }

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
   * Update the metadata (free-form JSON/text) for a specific stream.
   */
  updateStreamMetaData(streamId: string, metaData: unknown): void {
    this.sendCommand({ command: "updateStreamMetaData", streamId, metaData });
  }
}
