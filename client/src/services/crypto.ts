/**
 * AES-256-GCM chunk encryption with a per-transfer key.
 *
 * Both peers share a passphrase out of band. For every transfer the sender picks a
 * random salt, derives the key with PBKDF2, and puts the salt plus a key-check token
 * ("verifier") in the manifest. The receiver derives the same key and checks the token
 * before accepting, so a wrong passphrase is caught up front instead of at chunk 0.
 *
 * There is no built-in default passphrase: encryption needs one to be set first.
 */

import { createSHA256 } from 'hash-wasm';

const PBKDF2_ITERATIONS = 250_000;
const VERIFIER_PLAINTEXT = new TextEncoder().encode('fileup-key-check-v1');
const HASH_READ_SIZE = 4 * 1024 * 1024;

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function fromHex(hex: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(hex.length / 2));
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}

function toBase64(buf: ArrayBuffer): string {
  let s = '';
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

function fromBase64(b64: string): ArrayBuffer {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out.buffer;
}

class CryptoService {
  private passphrase: string | null = null;

  setPassphrase(passphrase: string | null) {
    this.passphrase = passphrase && passphrase.length > 0 ? passphrase : null;
  }

  getPassphrase(): string | null {
    return this.passphrase;
  }

  hasPassphrase(): boolean {
    return this.passphrase !== null;
  }

  randomSalt(): string {
    return toHex(crypto.getRandomValues(new Uint8Array(16)));
  }

  /** Random human-typeable passphrase (no ambiguous characters). */
  generatePassphrase(length = 20): string {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
    const limit = 256 - (256 % alphabet.length); // rejection sampling avoids modulo bias
    let out = '';
    while (out.length < length) {
      for (const b of crypto.getRandomValues(new Uint8Array(length * 2))) {
        if (b < limit && out.length < length) out += alphabet[b % alphabet.length];
      }
    }
    return out;
  }

  async deriveKey(passphrase: string, saltHex: string): Promise<CryptoKey> {
    const material = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(passphrase),
      { name: 'PBKDF2' },
      false,
      ['deriveKey']
    );
    return crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt: fromHex(saltHex), iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
      material,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  }

  async createVerifier(key: CryptoKey): Promise<string> {
    return toBase64(await this.encryptChunk(key, VERIFIER_PLAINTEXT.buffer as ArrayBuffer));
  }

  async checkVerifier(key: CryptoKey, verifier: string): Promise<boolean> {
    try {
      const plain = new Uint8Array(await this.decryptChunk(key, fromBase64(verifier)));
      return plain.length === VERIFIER_PLAINTEXT.length && plain.every((b, i) => b === VERIFIER_PLAINTEXT[i]);
    } catch {
      return false;
    }
  }

  /** Returns IV (12 bytes) followed by the ciphertext + GCM tag. */
  async encryptChunk(key: CryptoKey, data: ArrayBuffer): Promise<ArrayBuffer> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, data);
    const out = new Uint8Array(12 + cipher.byteLength);
    out.set(iv, 0);
    out.set(new Uint8Array(cipher), 12);
    return out.buffer;
  }

  async decryptChunk(key: CryptoKey, payload: ArrayBuffer): Promise<ArrayBuffer> {
    const iv = new Uint8Array(payload, 0, 12);
    return crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, payload.slice(12));
  }

  /** SHA-256 of a Blob/File, read in slices so large files never sit in memory at once. */
  async sha256Blob(blob: Blob): Promise<string> {
    const hasher = await createSHA256();
    hasher.init();
    for (let offset = 0; offset < blob.size; offset += HASH_READ_SIZE) {
      const part = await blob.slice(offset, offset + HASH_READ_SIZE).arrayBuffer();
      hasher.update(new Uint8Array(part));
    }
    return hasher.digest('hex');
  }

  async newHasher() {
    const hasher = await createSHA256();
    hasher.init();
    return hasher;
  }
}

export const cryptoService = new CryptoService();
