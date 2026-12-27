// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/**
 * Self-contained NTAG424 SDM test data generator for emulator verification.
 *
 * Generates valid PICC + CMAC pairs that `verifyTagCheckout` accepts in the
 * Functions emulator. Matches the test fixtures in `functions/.env.test`.
 */

import * as crypto from "node:crypto";

export const TERMINAL_KEY = "f5e4b999d5aa629f193a874529c4aa2f";
export const MASTER_KEY = "c025f541727ecd8b6eb92055c88a2a70";
export const SYSTEM_NAME = "Oww8820Maco";

function computeCMAC(key: Buffer, data: Buffer): Buffer {
  const { k1, k2 } = generateCMACSubkeys(key);
  const blockSize = 16;
  const lastBlockSize = data.length % blockSize;
  const needsPadding = lastBlockSize !== 0 || data.length === 0;

  let paddedMessage: Buffer;
  if (needsPadding) {
    const padding = Buffer.alloc(blockSize - lastBlockSize);
    padding[0] = 0x80;
    paddedMessage = Buffer.concat([data, padding]);
  } else {
    paddedMessage = data;
  }

  const allButLast =
    paddedMessage.length > blockSize
      ? paddedMessage.subarray(0, -blockSize)
      : Buffer.alloc(0);
  const lastBlock = Buffer.from(paddedMessage.subarray(-blockSize));

  const xorKey = needsPadding ? k2 : k1;
  for (let i = 0; i < blockSize; i++) {
    lastBlock[i] ^= xorKey[i];
  }

  const cipher = crypto.createCipheriv("aes-128-cbc", key, Buffer.alloc(16, 0));
  cipher.setAutoPadding(false);
  const fullMessage = Buffer.concat([allButLast, lastBlock]);
  const encrypted = Buffer.concat([cipher.update(fullMessage), cipher.final()]);
  return encrypted.subarray(-blockSize);
}

function generateCMACSubkeys(key: Buffer): { k1: Buffer; k2: Buffer } {
  const Rb = Buffer.from([
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x87,
  ]);
  const cipher = crypto.createCipheriv("aes-128-cbc", key, Buffer.alloc(16, 0));
  cipher.setAutoPadding(false);
  const k0 = cipher.update(Buffer.alloc(16, 0));

  const leftShift = (input: Buffer): Buffer => {
    const output = Buffer.alloc(16);
    for (let i = 0; i < 15; i++) {
      output[i] = (input[i] << 1) | (input[i + 1] >> 7);
    }
    output[15] = input[15] << 1;
    return output;
  };

  const k1 = leftShift(k0);
  if ((k0[0] & 0x80) !== 0) {
    for (let i = 0; i < 16; i++) k1[i] ^= Rb[i];
  }
  const k2 = leftShift(k1);
  if ((k1[0] & 0x80) !== 0) {
    for (let i = 0; i < 16; i++) k2[i] ^= Rb[i];
  }
  return { k1, k2 };
}

function deriveSV2(key: Buffer, uid: Buffer, counter: Buffer): Buffer {
  const prefix = Buffer.from([0x3c, 0xc3, 0x00, 0x01, 0x00, 0x80]);
  return computeCMAC(key, Buffer.concat([prefix, uid, counter]));
}

type KeyName = "application" | "terminal" | "authorization" | "sdm_mac" | "reserved2";

const keyIdBytes: Record<KeyName, Buffer> = {
  application: Buffer.from([0x00, 0x00, 0x01]),
  terminal: Buffer.from([0x00, 0x00, 0x02]),
  authorization: Buffer.from([0x00, 0x00, 0x03]),
  sdm_mac: Buffer.from([0x00, 0x00, 0x04]),
  reserved2: Buffer.from([0x00, 0x00, 0x05]),
};

function diversifyKey(
  masterKey: string,
  systemName: string,
  uidBytes: Buffer,
  keyName: KeyName,
): string {
  const keyBytes = Buffer.from(masterKey, "hex");
  const subkeys = generateCMACSubkeys(keyBytes);

  const diversificationInputMaxLength = 31;
  const diversificationInput = Buffer.concat([
    uidBytes,
    keyIdBytes[keyName],
    Buffer.from(systemName, "utf8"),
  ]);
  const divConstant = Buffer.of(0x01);
  const padding = Buffer.alloc(
    diversificationInputMaxLength - diversificationInput.length,
    0x00,
  );
  const hasPadding = padding.length > 0;
  if (hasPadding) padding.writeUint8(0x80);

  const cmacInput = Buffer.concat([divConstant, diversificationInput, padding]);
  const k = hasPadding ? subkeys.k2 : subkeys.k1;
  for (let i = 0; i < 16; i++) {
    cmacInput.writeUInt8(
      (cmacInput.readUint8(i + 16) ^ k.readUInt8(i)) & 0xff,
      i + 16,
    );
  }

  const cipher = crypto.createCipheriv(
    "aes-128-cbc",
    keyBytes,
    Buffer.alloc(16, 0),
  );
  cipher.setAutoPadding(false);
  const encrypted = Buffer.concat([cipher.update(cmacInput), cipher.final()]);
  return encrypted.subarray(16, 32).toString("hex");
}

/**
 * Generate a cryptographically valid PICC + CMAC pair for `verifyTagCheckout`.
 */
export function generateValidPICCAndCMAC(
  uid: string,
  counter: number,
  terminalKey: string = TERMINAL_KEY,
  masterKey: string = MASTER_KEY,
  systemName: string = SYSTEM_NAME,
): { picc: string; cmac: string } {
  const uidBuffer = Buffer.from(uid, "hex");
  if (uidBuffer.length !== 7) {
    throw new Error(`Expected 7-byte hex badge UID (14 hex chars), got "${uid}"`);
  }
  const counterBuffer = Buffer.alloc(3);
  counterBuffer.writeUIntLE(counter, 0, 3);
  const terminalKeyBuffer = Buffer.from(terminalKey, "hex");

  const piccPlaintext = Buffer.concat([
    Buffer.from([0xc7]),
    uidBuffer,
    counterBuffer,
    Buffer.alloc(5, 0),
  ]);
  const cipher = crypto.createCipheriv(
    "aes-128-cbc",
    terminalKeyBuffer,
    Buffer.alloc(16, 0),
  );
  cipher.setAutoPadding(false);
  const encryptedPICC = Buffer.concat([
    cipher.update(piccPlaintext),
    cipher.final(),
  ]);

  const sdmMacKey = diversifyKey(masterKey, systemName, uidBuffer, "sdm_mac");
  const sdmMacKeyBuffer = Buffer.from(sdmMacKey, "hex");

  const sesSDMFileReadMACKey = deriveSV2(
    sdmMacKeyBuffer,
    uidBuffer,
    counterBuffer,
  );

  const piccHex = encryptedPICC.toString("hex");
  const dataToMAC = Buffer.from(piccHex.toUpperCase() + "&cmac=", "ascii");
  const cmacFull = computeCMAC(sesSDMFileReadMACKey, dataToMAC);

  const truncatedCMAC = Buffer.alloc(8);
  for (let i = 0; i < 8; i++) {
    truncatedCMAC[i] = cmacFull[i * 2 + 1];
  }

  return { picc: piccHex, cmac: truncatedCMAC.toString("hex") };
}
