import { randomBytes } from 'node:crypto'

const ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz'

/** Prefixed, URL-safe random id, e.g. pi_3k9f0z1qvh8m2tpb. 16 base36 chars ≈ 82 bits. */
export function newId(prefix, length = 16) {
  const bytes = randomBytes(length)
  let out = ''
  for (let i = 0; i < length; i++) out += ALPHABET[bytes[i] % ALPHABET.length]
  return `${prefix}_${out}`
}
