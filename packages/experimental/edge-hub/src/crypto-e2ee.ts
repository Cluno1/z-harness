/**
 * Zero-dependency end-to-end encryption (E2EE) helpers using Node's built-in `node:crypto`.
 *
 * Used whenever peer frames traverse an untrusted public/commercial relay server:
 * the relay only sees `roomId = sha256("room:" + groupSecret)` and authenticated
 * AES-256-GCM ciphertext (`iv`, `tag`, `ciphertext`), never plaintext RPC or tokens.
 *
 * @module @deepseek-ai/dsh-edge-hub
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'

/** Encrypted payload container transported blindly by relay servers. */
export interface EncryptedEnvelope {
  /** Base64-encoded 12-byte GCM initialization vector. */
  readonly iv: string
  /** Base64-encoded 16-byte GCM authentication tag. */
  readonly tag: string
  /** Base64-encoded AES-256-GCM ciphertext. */
  readonly ciphertext: string
}

/**
 * Derive an opaque room identifier from a shared group secret so relay servers
 * can group peers without learning the secret itself.
 * @param groupSecret - shared trust-group secret.
 * @returns 32-char lowercase hex room identifier.
 */
export function deriveRelayRoomId(groupSecret: string): string {
  return createHash('sha256').update(`dsh-edge-room-v1:${groupSecret}`).digest('hex').slice(0, 32)
}

/**
 * Derive a 256-bit AES key from a shared group secret.
 * @param groupSecret - shared trust-group secret.
 * @returns 32-byte encryption key buffer.
 */
export function deriveGroupAesKey(groupSecret: string): Buffer {
  return createHash('sha256').update(`dsh-edge-key-v1:${groupSecret}`).digest()
}

/**
 * Encrypt a UTF-8 plaintext payload using AES-256-GCM under the group secret.
 * @param groupSecret - shared trust-group secret.
 * @param plaintext - UTF-8 JSON frame string to encrypt.
 * @returns authenticated {@link EncryptedEnvelope}.
 */
export function encryptPeerPayload(groupSecret: string, plaintext: string): EncryptedEnvelope {
  const key = deriveGroupAesKey(groupSecret)
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return {
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: encrypted.toString('base64'),
  }
}

/**
 * Authenticate and decrypt an {@link EncryptedEnvelope} under the group secret.
 * Throws if the secret does not match or the ciphertext/tag was tampered with.
 * @param groupSecret - shared trust-group secret.
 * @param envelope - encrypted envelope received from a relay server.
 * @returns decrypted UTF-8 plaintext string.
 */
export function decryptPeerPayload(groupSecret: string, envelope: EncryptedEnvelope): string {
  const key = deriveGroupAesKey(groupSecret)
  const iv = Buffer.from(envelope.iv, 'base64')
  const tag = Buffer.from(envelope.tag, 'base64')
  const ciphertext = Buffer.from(envelope.ciphertext, 'base64')
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()])
  return decrypted.toString('utf8')
}
