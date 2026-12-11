'use strict';

// RFC 6238 TOTP — ported from supreme-gg-gg/instagram-cli (MIT), source/utils/totp.ts.
// Used to answer an authenticator-app 2FA prompt without a human typing the code.

const crypto = require('crypto');

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

// RFC 4648 Base32 decode. Whitespace, hyphens and padding are ignored.
function base32Decode(input) {
  const cleaned = String(input).toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const char of cleaned) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index === -1) throw new Error(`invalid Base32 character: "${char}"`);
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

function isValidSecret(secret) {
  if (!secret || typeof secret !== 'string') return false;
  const cleaned = secret.toUpperCase().replace(/[\s=-]/g, '');
  if (!cleaned) return false;
  return [...cleaned].every((char) => BASE32_ALPHABET.includes(char));
}

function generate(secret, { digits = 6, period = 30, timestamp = Date.now(), algorithm = 'sha1' } = {}) {
  const key = base32Decode(secret);
  const counter = Math.floor(timestamp / 1000 / period);
  const counterBuffer = Buffer.alloc(8);
  counterBuffer.writeBigUInt64BE(BigInt(counter));

  const digest = crypto.createHmac(algorithm, key).update(counterBuffer).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const code =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);

  return String(code % 10 ** digits).padStart(digits, '0');
}

// Accepts a code within ±window steps, for clock drift between devices.
function verify(token, secret, { window = 1, period = 30, timestamp = Date.now(), ...rest } = {}) {
  const clean = String(token || '').trim();
  for (let step = -window; step <= window; step += 1) {
    if (generate(secret, { ...rest, period, timestamp: timestamp + step * period * 1000 }) === clean) return true;
  }
  return false;
}

function secondsRemaining(period = 30, timestamp = Date.now()) {
  return period - (Math.floor(timestamp / 1000) % period);
}

module.exports = { BASE32_ALPHABET, base32Decode, isValidSecret, generate, verify, secondsRemaining };
