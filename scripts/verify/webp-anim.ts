// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Pure-TypeScript RFC 9649 Animated WebP muxer.
 *
 * GitHub GFM strips `<video>` tags pointing to `raw.githubusercontent.com`,
 * whereas `<img src="https://raw.githubusercontent.com/.../video.webp">` is
 * proxied via Camo (`image/webp`) and plays inline on both desktop and mobile
 * browsers. During `Recorder.encode()`, each unique composited `<canvas>` frame
 * is exported once as a single-frame WebP (`c.toDataURL("image/webp", 0.82)`)
 * and muxed here with exact millisecond hold durations into `video.webp` and
 * `clips/*.webp` alongside VP9 `.webm`.
 */

export interface WebpAnimFrameInput {
  /** Single-frame RIFF WebP buffer (`RIFF....WEBP`). */
  webp: Buffer;
  /** Display duration of this frame in milliseconds (`>= 1`). */
  durationMs: number;
}

const MAX_CANVAS_DIM = 0x1000000; // 2^24 (stored as dim - 1 in 24 bits)
const MAX_ANMF_DURATION_MS = 0xffffff; // 24-bit max duration per ANMF chunk

function writeU24LE(buf: Buffer, offset: number, value: number): void {
  buf[offset] = value & 0xff;
  buf[offset + 1] = (value >>> 8) & 0xff;
  buf[offset + 2] = (value >>> 16) & 0xff;
}

function makeChunk(fourCC: string, payload: Buffer): Buffer {
  const pad = payload.length & 1;
  const out = Buffer.alloc(8 + payload.length + pad);
  out.write(fourCC, 0, 4, "ascii");
  out.writeUInt32LE(payload.length, 4);
  payload.copy(out, 8);
  return out;
}

/**
 * Extracts the `ANMF` frame-data subchunks (`[ALPH] + (VP8 | VP8L)`) from a
 * single-frame RIFF WebP buffer, stripping any file-level `VP8X` / `ICCP` /
 * metadata chunks that are illegal inside `ANMF`.
 */
export function extractWebpFramePayload(webp: Buffer): {
  framePayload: Buffer;
  hasAlpha: boolean;
} {
  if (
    webp.length < 20 ||
    webp.toString("ascii", 0, 4) !== "RIFF" ||
    webp.toString("ascii", 8, 12) !== "WEBP"
  ) {
    throw new Error("Invalid single-frame WebP buffer (missing RIFF/WEBP header)");
  }

  let pos = 12;
  let alphChunk: Buffer | null = null;
  let bitstreamChunk: Buffer | null = null;
  let hasAlpha = false;

  while (pos + 8 <= webp.length) {
    const fourCC = webp.toString("ascii", pos, pos + 4);
    const size = webp.readUInt32LE(pos + 4);
    if (pos + 8 + size > webp.length) {
      throw new Error(`Truncated WebP chunk "${fourCC}" at offset ${pos}`);
    }
    const payload = webp.subarray(pos + 8, pos + 8 + size);

    if (fourCC === "VP8X" && payload.length >= 1 && (payload[0] & 0x10) !== 0) {
      hasAlpha = true;
    } else if (fourCC === "ALPH") {
      hasAlpha = true;
      alphChunk = makeChunk("ALPH", payload);
    } else if (fourCC === "VP8 " || fourCC === "VP8L") {
      if (fourCC === "VP8L" && payload.length >= 5 && (payload[4] & 0x10) !== 0) {
        hasAlpha = true;
      }
      bitstreamChunk = makeChunk(fourCC, payload);
      break;
    }

    pos += 8 + size + (size & 1);
  }

  if (!bitstreamChunk) {
    throw new Error("Single-frame WebP buffer contained no VP8 or VP8L bitstream chunk");
  }

  return {
    framePayload: alphChunk ? Buffer.concat([alphChunk, bitstreamChunk]) : bitstreamChunk,
    hasAlpha,
  };
}

export function muxAnimatedWebp(opts: {
  width: number;
  height: number;
  frames: readonly WebpAnimFrameInput[];
  /** `0` loops forever (default). */
  loopCount?: number;
  /** Default `#1f2937` in BGRA byte order. */
  bgColorBgra?: readonly [number, number, number, number];
}): Buffer {
  const {
    width,
    height,
    frames,
    loopCount = 0,
    bgColorBgra = [0x37, 0x29, 0x1f, 0xff],
  } = opts;

  if (!Number.isInteger(width) || width < 1 || width > MAX_CANVAS_DIM) {
    throw new Error(`Invalid Animated WebP width: ${width}`);
  }
  if (!Number.isInteger(height) || height < 1 || height > MAX_CANVAS_DIM) {
    throw new Error(`Invalid Animated WebP height: ${height}`);
  }
  if (frames.length === 0) {
    throw new Error("muxAnimatedWebp requires at least one frame");
  }

  let anyAlpha = false;
  const anmfChunks: Buffer[] = [];

  for (const frame of frames) {
    const { framePayload, hasAlpha } = extractWebpFramePayload(frame.webp);
    if (hasAlpha) anyAlpha = true;
    let remainingMs = Math.max(1, Math.round(frame.durationMs));
    while (remainingMs > 0) {
      const sliceMs = Math.min(remainingMs, MAX_ANMF_DURATION_MS);
      remainingMs -= sliceMs;

      const anmfHeader = Buffer.alloc(16);
      writeU24LE(anmfHeader, 0, 0); // Frame X / 2
      writeU24LE(anmfHeader, 3, 0); // Frame Y / 2
      writeU24LE(anmfHeader, 6, width - 1);
      writeU24LE(anmfHeader, 9, height - 1);
      writeU24LE(anmfHeader, 12, sliceMs);
      // Bit 1 = 1 (do not alpha-blend; overwrite full canvas), Bit 0 = 0 (do not dispose)
      anmfHeader[15] = 0x02;

      anmfChunks.push(makeChunk("ANMF", Buffer.concat([anmfHeader, framePayload])));
    }
  }

  const vp8xPayload = Buffer.alloc(10);
  // Bit 1 (0x02) = Animation; Bit 4 (0x10) = Alpha
  vp8xPayload[0] = 0x02 | (anyAlpha ? 0x10 : 0);
  writeU24LE(vp8xPayload, 4, width - 1);
  writeU24LE(vp8xPayload, 7, height - 1);
  const vp8xChunk = makeChunk("VP8X", vp8xPayload);

  const animPayload = Buffer.alloc(6);
  animPayload[0] = bgColorBgra[0];
  animPayload[1] = bgColorBgra[1];
  animPayload[2] = bgColorBgra[2];
  animPayload[3] = bgColorBgra[3];
  animPayload.writeUInt16LE(loopCount & 0xffff, 4);
  const animChunk = makeChunk("ANIM", animPayload);

  const body = Buffer.concat([vp8xChunk, animChunk, ...anmfChunks]);
  const riffHeader = Buffer.alloc(12);
  riffHeader.write("RIFF", 0, 4, "ascii");
  riffHeader.writeUInt32LE(4 + body.length, 4);
  riffHeader.write("WEBP", 8, 4, "ascii");
  return Buffer.concat([riffHeader, body]);
}

/**
 * Coalesces consecutive identical composited frames by summing their tick
 * durations so pauses/holds add zero extra bytes to the output `.webp`.
 */
export class AnimatedWebpBuilder {
  private readonly width: number;
  private readonly height: number;
  private readonly entries: Array<{ key: string; webp: Buffer; durationMs: number }> = [];

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
  }

  get frameCount(): number {
    return this.entries.length;
  }

  addFrame(key: string, webp: Buffer, durationMs: number): void {
    const last = this.entries.at(-1);
    if (last && last.key === key) {
      last.durationMs += durationMs;
    } else {
      this.entries.push({ key, webp, durationMs });
    }
  }

  build(opts?: { loopCount?: number }): Buffer {
    return muxAnimatedWebp({
      width: this.width,
      height: this.height,
      frames: this.entries,
      loopCount: opts?.loopCount ?? 0,
    });
  }
}
