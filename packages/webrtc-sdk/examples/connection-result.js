// The connection test's numbers: from the PeerStats samples of one direction to a verdict. No DOM.

// good enough for live video: the average bitrate at least, the others below
const MIN_BITRATE = 500; // kbps
const MAX_LOSS = 2; // %
const MAX_JITTER = 100; // ms
const MAX_ROUND_TRIP = 100; // ms

// the PeerStats fields of each direction
const fields = {
  upload: { bitrate: "currentOutgoingBitrate", bytes: "totalBytesSent", packets: ["videoPacketsSent", "audioPacketsSent"], frames: "framesEncoded" },
  download: { bitrate: "currentIncomingBitrate", bytes: "totalBytesReceived", packets: ["videoPacketsReceived", "audioPacketsReceived"], frames: "framesDecoded" },
};

// undefined for whatever the browser did not report
const ratio = (part, whole) => (Number.isFinite(part / whole) ? part / whole : undefined);
const mean = (values) => {
  const known = values.filter(Number.isFinite);
  return ratio(known.reduce((sum, v) => sum + v, 0), known.length);
};

/** The result of one direction, "upload" or "download": the values `rows` shows, by key. */
export function summarize(samples, direction) {
  const { bitrate, bytes, packets, frames } = fields[direction];
  const first = samples[0] ?? {};
  const last = samples.at(-1) ?? {};
  // how far counters went up during the test
  const grown = (...keys) =>
    keys.some((k) => last[k] !== undefined) ? keys.reduce((sum, k) => sum + (last[k] ?? 0) - (first[k] ?? 0), 0) : undefined;
  const ms = last.currentTimestamp - first.currentTimestamp;
  const lost = Math.max(0, grown("videoPacketsLost", "audioPacketsLost"));
  const bitrates = samples.map((s) => s[bitrate]).filter(Number.isFinite);
  return {
    min: bitrates.length ? Math.min(...bitrates) : undefined,
    average: ratio(8 * grown(bytes), ms), // bits per ms = kbps
    max: bitrates.length ? Math.max(...bitrates) : undefined,
    // as in ams-stats.js: of the sent packets, or of the received and lost ones
    loss: ratio(100 * lost, grown(...packets) + (direction === "download" ? lost : 0)),
    jitter: mean(samples.map((s) => s.videoJitter * 1000)),
    roundTrip: mean(samples.map((s) => (s.currentRoundTripTime ?? s.videoRoundTripTime) * 1000)),
    resolution: last.frameWidth ? `${last.frameWidth} × ${last.frameHeight}` : undefined,
    frameRate: ratio(1000 * grown(frames), ms),
    dropped: direction === "download" ? ratio(100 * grown("framesDropped"), grown("framesDecoded")) : undefined,
  };
}

const whole = (unit) => (v) => `${Math.round(v)} ${unit}`;
const percent = (v) => `${v.toFixed(1)} %`;

/** The result table: a row with `passes` is judged, `limit` and `fault` say how. */
export const rows = [
  { key: "min", name: "Bitrate, lowest", text: whole("kbps") },
  { key: "average", name: "Bitrate, average", text: whole("kbps"), passes: (v) => v >= MIN_BITRATE, limit: `at least ${MIN_BITRATE} kbps`, fault: "bitrate is low" },
  { key: "max", name: "Bitrate, highest", text: whole("kbps") },
  { key: "loss", name: "Packet loss", text: percent, passes: (v) => v < MAX_LOSS, limit: `below ${MAX_LOSS} %`, fault: "packet loss is high" },
  { key: "jitter", name: "Jitter", text: whole("ms"), passes: (v) => v < MAX_JITTER, limit: `below ${MAX_JITTER} ms`, fault: "jitter is high" },
  { key: "roundTrip", name: "Round trip", text: whole("ms"), passes: (v) => v < MAX_ROUND_TRIP, limit: `below ${MAX_ROUND_TRIP} ms`, fault: "round trip is high" },
  { key: "resolution", name: "Resolution", text: (v) => v },
  { key: "frameRate", name: "Frame rate", text: whole("fps") },
  { key: "dropped", name: "Frames dropped", text: percent },
];

/** True or false for a judged value, undefined for one that is not judged or not reported. */
export const judge = (row, value) => (value === undefined ? undefined : row.passes?.(value));

/** The overall line; `good` is undefined when a direction could not be measured. */
export function verdict(upload, download) {
  if (upload.average === undefined || download.average === undefined) {
    return { text: "The browser did not report enough to judge the connection." };
  }
  const faults = Object.entries({ Upload: upload, Download: download }).flatMap(([direction, result]) =>
    rows
      .filter((row) => judge(row, result[row.key]) === false)
      .map((row) => `${direction} ${row.fault} (${row.text(result[row.key])}).`),
  );
  return { good: !faults.length, text: faults.join(" ") || "Good for live video." };
}
