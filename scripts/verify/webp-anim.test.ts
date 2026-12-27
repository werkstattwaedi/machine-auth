// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import test from "node:test";
import {
  AnimatedWebpBuilder,
  extractWebpFramePayload,
  muxAnimatedWebp,
} from "./webp-anim.ts";

function makeFakeSingleFrameWebp(opts: {
  fourCC?: "VP8 " | "VP8L";
  bitstream: Buffer;
  includeVp8xAndIccp?: boolean;
  includeAlph?: Buffer;
}): Buffer {
  const chunks: Buffer[] = [];
  const pushChunk = (cc: string, payload: Buffer) => {
    const pad = payload.length & 1;
    const b = Buffer.alloc(8 + payload.length + pad);
    b.write(cc, 0, 4, "ascii");
    b.writeUInt32LE(payload.length, 4);
    payload.copy(b, 8);
    chunks.push(b);
  };

  if (opts.includeVp8xAndIccp) {
    const vp8x = Buffer.alloc(10);
    vp8x[0] = 0x20 | (opts.includeAlph ? 0x10 : 0); // ICCP (+ optional alpha)
    pushChunk("VP8X", vp8x);
    pushChunk("ICCP", Buffer.from([1, 2, 3, 4, 5])); // odd length tests RIFF padding
  }
  if (opts.includeAlph) {
    pushChunk("ALPH", opts.includeAlph);
  }
  pushChunk(opts.fourCC ?? "VP8 ", opts.bitstream);

  const body = Buffer.concat(chunks);
  const hdr = Buffer.alloc(12);
  hdr.write("RIFF", 0, 4, "ascii");
  hdr.writeUInt32LE(4 + body.length, 4);
  hdr.write("WEBP", 8, 4, "ascii");
  return Buffer.concat([hdr, body]);
}

test("extractWebpFramePayload strips VP8X/ICCP and preserves even-padded ALPH + VP8 bitstream", () => {
  const webp = makeFakeSingleFrameWebp({
    includeVp8xAndIccp: true,
    includeAlph: Buffer.from([0xaa, 0xbb, 0xcc]), // odd length -> padded
    bitstream: Buffer.from([0x11, 0x22, 0x33]), // odd length -> padded
  });

  const { framePayload, hasAlpha } = extractWebpFramePayload(webp);
  assert.equal(hasAlpha, true);
  assert.equal(framePayload.length % 2, 0);
  assert.equal(framePayload.toString("ascii", 0, 4), "ALPH");
  assert.equal(framePayload.readUInt32LE(4), 3);
  assert.equal(framePayload.toString("ascii", 12, 16), "VP8 ");
  assert.equal(framePayload.readUInt32LE(16), 3);
});

test("AnimatedWebpBuilder coalesces identical frame keys and muxes RFC 9649 VP8X + ANIM + ANMF chunks", () => {
  const frameA = makeFakeSingleFrameWebp({
    includeVp8xAndIccp: true,
    bitstream: Buffer.from([0x01, 0x02, 0x03, 0x04]),
  });
  const frameB = makeFakeSingleFrameWebp({
    includeVp8xAndIccp: true,
    bitstream: Buffer.from([0x05, 0x06, 0x07, 0x08]),
  });

  const builder = new AnimatedWebpBuilder(720, 1600);
  builder.addFrame("k1", frameA, 40);
  builder.addFrame("k1", frameA, 40);
  builder.addFrame("k1", frameA, 40);
  builder.addFrame("k2", frameB, 80);

  assert.equal(builder.frameCount, 2);
  const out = builder.build();

  assert.equal(out.toString("ascii", 0, 4), "RIFF");
  assert.equal(out.readUInt32LE(4), out.length - 8);
  assert.equal(out.toString("ascii", 8, 12), "WEBP");

  // Walk all top-level chunks and verify structure + dimensions + durations.
  const chunks: Array<{ fourCC: string; payload: Buffer }> = [];
  let pos = 12;
  while (pos < out.length) {
    const fourCC = out.toString("ascii", pos, pos + 4);
    const size = out.readUInt32LE(pos + 4);
    chunks.push({ fourCC, payload: out.subarray(pos + 8, pos + 8 + size) });
    pos += 8 + size + (size & 1);
  }
  assert.equal(pos, out.length);
  assert.deepEqual(
    chunks.map((c) => c.fourCC),
    ["VP8X", "ANIM", "ANMF", "ANMF"],
  );

  // VP8X: animation flag 0x02, width-1 = 719, height-1 = 1599
  const vp8x = chunks[0].payload;
  assert.equal(vp8x[0], 0x02);
  assert.equal(vp8x[4] | (vp8x[5] << 8) | (vp8x[6] << 16), 719);
  assert.equal(vp8x[7] | (vp8x[8] << 8) | (vp8x[9] << 16), 1599);

  // ANIM: loop count 0 (infinite)
  assert.equal(chunks[1].payload.readUInt16LE(4), 0);

  // ANMF #1 duration = 120ms, ANMF #2 duration = 80ms
  const dur1 =
    chunks[2].payload[12] | (chunks[2].payload[13] << 8) | (chunks[2].payload[14] << 16);
  const dur2 =
    chunks[3].payload[12] | (chunks[3].payload[13] << 8) | (chunks[3].payload[14] << 16);
  assert.equal(dur1, 120);
  assert.equal(dur2, 80);
  assert.equal(chunks[2].payload[15], 0x02); // do not blend, do not dispose
  assert.equal(chunks[2].payload.toString("ascii", 16, 20), "VP8 ");
});

test("muxAnimatedWebp rejects malformed inputs", () => {
  assert.throws(
    () => muxAnimatedWebp({ width: 720, height: 1280, frames: [] }),
    /at least one frame/,
  );
  assert.throws(
    () => extractWebpFramePayload(Buffer.from("not-a-webp")),
    /Invalid single-frame WebP/,
  );
});
