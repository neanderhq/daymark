import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

function codeFromMail({ subject, text }) {
  if (subject !== 'Verify your email for Neander Meeting Booking') return undefined;
  const code = text.match(/^Neander Meeting Booking booking code: ([A-Za-z0-9_-]{16})$/m)?.[1];
  assert.ok(code, 'Expected a code in the fixture verification email');
  return code;
}

function codePath(directory, email) {
  return join(directory, createHash('sha256').update(email).digest('hex') + '.code');
}

export async function shareVerificationCode(directory, payload) {
  const code = codeFromMail(payload);
  if (code) await writeFile(codePath(directory, payload.to[0]), code, { mode: 0o600 });
}

export function readSharedVerificationCode(directory, email) {
  return readFile(codePath(directory, email), 'utf8');
}

export function deliveredVerificationCode(deliveries, email) {
  for (const { payload } of [...deliveries.values()].reverse()) {
    if (!payload.to.includes(email)) continue;
    const code = codeFromMail(payload);
    if (code) return code;
  }
  assert.fail('The fixture inbox did not receive a verification code');
}

export async function requestBookingProof(post, details, readCode) {
  const response = await post(details);
  if (response.status() !== 202) return { response };
  assert.deepEqual(await response.json(), { verificationRequired: true });
  return { response, verified: { ...details, verificationCode: await readCode(details.email) } };
}

export async function bookWithProof(post, details, readCode) {
  const { response, verified } = await requestBookingProof(post, details, readCode);
  return verified ? post(verified) : response;
}

export async function enterBookingCode(page, readCode, email) {
  const code = page.getByLabel('Email code', { exact: true });
  await code.waitFor();
  await code.fill(await readCode(email));
  await page.getByRole('button', { name: 'Book meeting', exact: true }).click();
}
