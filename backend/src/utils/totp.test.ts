import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createRecoveryCodes,
  decryptTotpSecret,
  encryptTotpSecret,
  generateTotp,
  generateTotpSecret,
  hashRecoveryCode,
  matchTotpStep,
  verifyTotp
} from './totp.js';

const key = 'a'.repeat(64);

test('TOTP verifies the current time step and tolerates one clock step', () => {
  const secret = generateTotpSecret();
  const now = 1_800_000_000_000;
  const code = generateTotp(secret, now);
  assert.equal(verifyTotp(secret, code, now), true);
  assert.equal(matchTotpStep(secret, code, now, 0), Math.floor(now / 30000));
  assert.equal(verifyTotp(secret, code, now + 30_000), true);
  assert.equal(verifyTotp(secret, '000000', now, 0), false);
});

test('MFA secret encryption uses authenticated AES-GCM', () => {
  const secret = generateTotpSecret();
  const encrypted = encryptTotpSecret(secret, key);
  assert.equal(decryptTotpSecret(encrypted, key), secret);
  assert.throws(() => decryptTotpSecret(encrypted, 'b'.repeat(64)));
});

test('recovery codes are unique and stored as irreversible hashes', () => {
  const codes = createRecoveryCodes();
  assert.equal(codes.length, 8);
  assert.equal(new Set(codes).size, 8);
  assert.notEqual(hashRecoveryCode(codes[0]), codes[0]);
  assert.equal(codes[0].replace(/-/g, '').length, 32);
});
