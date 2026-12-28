import { describe, it, expect } from 'vitest';
// @ts-ignore plain JS of the sample pages
import { judge, rows, summarize, verdict } from '../examples/connection-result.js';

const upload = [
  { currentTimestamp: 1000, totalBytesSent: 0, videoPacketsSent: 100, audioPacketsSent: 50, framesEncoded: 10 },
  {
    currentTimestamp: 2000, totalBytesSent: 100_000, currentOutgoingBitrate: 800,
    videoPacketsSent: 200, audioPacketsSent: 100, videoPacketsLost: 1, audioPacketsLost: 0,
    videoJitter: 0.01, currentRoundTripTime: 0.02, framesEncoded: 40, frameWidth: 640, frameHeight: 360,
  },
  {
    currentTimestamp: 3000, totalBytesSent: 250_000, currentOutgoingBitrate: 1200,
    videoPacketsSent: 250, audioPacketsSent: 100, videoPacketsLost: 2, audioPacketsLost: 0,
    videoJitter: 0.03, currentRoundTripTime: 0.04, framesEncoded: 70, frameWidth: 640, frameHeight: 360,
  },
];
const good = { average: 1000, loss: 0, jitter: 5, roundTrip: 20 };

describe('connection test result', () => {
  it('summarizes an upload, its first sample without bitrates', () => {
    expect(summarize(upload, 'upload')).toEqual({
      min: 800, average: 1000, max: 1200, loss: 1, jitter: 20, roundTrip: 30,
      resolution: '640 × 360', frameRate: 30, dropped: undefined,
    });
  });

  it('counts download loss against received and lost packets, drops against decoded frames', () => {
    const samples = [
      { currentTimestamp: 0, totalBytesReceived: 0, videoPacketsReceived: 0, videoPacketsLost: 0, framesDecoded: 0, framesDropped: 0 },
      { currentTimestamp: 1000, totalBytesReceived: 125_000, videoPacketsReceived: 90, videoPacketsLost: 10, framesDecoded: 50, framesDropped: 5 },
    ];
    expect(summarize(samples, 'download')).toMatchObject({ average: 1000, loss: 10, dropped: 10, roundTrip: undefined });
  });

  it('leaves out and does not judge what the browser did not report', () => {
    for (const samples of [[], [{}], [{}, { currentTimestamp: 1 }]]) {
      const result = summarize(samples, 'download');
      expect(Object.values(result).every((v) => v === undefined)).toBe(true);
      expect(rows.every((row: any) => judge(row, result[row.key]) === undefined)).toBe(true);
      expect(verdict(good, result).good).toBeUndefined();
    }
  });

  it('is good when every judged value passes, reported or not', () => {
    expect(verdict(good, { ...good, roundTrip: undefined })).toEqual({ good: true, text: 'Good for live video.' });
    expect(verdict({ ...good, average: 500 }, good).good).toBe(true);
  });

  it.each([
    [{ average: 499 }, 'Upload bitrate is low (499 kbps).'],
    [{ loss: 2 }, 'Upload packet loss is high (2.0 %).'],
    [{ jitter: 100 }, 'Upload jitter is high (100 ms).'],
    [{ roundTrip: 100 }, 'Upload round trip is high (100 ms).'],
  ])('names what failed: %o', (bad, text) => {
    expect(verdict({ ...good, ...bad }, good)).toEqual({ good: false, text });
  });
});
