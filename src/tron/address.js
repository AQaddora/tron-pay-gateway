// TRON address codec.
//
// A TRON address is 21 bytes: a 0x41 prefix followed by the last 20 bytes of
// keccak256(uncompressed secp256k1 public key). On the wire it is shown as
// base58check (the familiar "T..." form). TronGrid returns hex in some places
// and base58 in others, so both directions are needed.
import { createHash } from 'node:crypto'

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
const ALPHABET_MAP = Object.fromEntries([...ALPHABET].map((c, i) => [c, i]))
const ADDRESS_PREFIX = 0x41
const ADDRESS_BYTES = 21

function sha256(buf) {
  return createHash('sha256').update(buf).digest()
}

function base58Encode(bytes) {
  let zeros = 0
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++
  const digits = [0]
  for (let i = zeros; i < bytes.length; i++) {
    let carry = bytes[i]
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j] << 8
      digits[j] = carry % 58
      carry = (carry / 58) | 0
    }
    while (carry > 0) {
      digits.push(carry % 58)
      carry = (carry / 58) | 0
    }
  }
  return '1'.repeat(zeros) + digits.reverse().map((d) => ALPHABET[d]).join('')
}

function base58Decode(str) {
  if (typeof str !== 'string' || str.length === 0) throw new Error('empty base58 string')
  const bytes = [0]
  for (const ch of str) {
    const value = ALPHABET_MAP[ch]
    if (value === undefined) throw new Error(`invalid base58 character: ${ch}`)
    let carry = value
    for (let j = 0; j < bytes.length; j++) {
      carry += bytes[j] * 58
      bytes[j] = carry & 0xff
      carry >>= 8
    }
    while (carry > 0) {
      bytes.push(carry & 0xff)
      carry >>= 8
    }
  }
  let zeros = 0
  while (zeros < str.length && str[zeros] === '1') zeros++
  return Buffer.from([...new Array(zeros).fill(0), ...bytes.reverse()])
}

/** base58check(payload) = base58(payload || sha256(sha256(payload))[0..4]) */
function base58CheckEncode(payload) {
  const checksum = sha256(sha256(payload)).subarray(0, 4)
  return base58Encode(Buffer.concat([payload, checksum]))
}

function base58CheckDecode(str) {
  const raw = base58Decode(str)
  if (raw.length < 5) throw new Error('base58check payload too short')
  const payload = raw.subarray(0, raw.length - 4)
  const checksum = raw.subarray(raw.length - 4)
  const expected = sha256(sha256(payload)).subarray(0, 4)
  if (!checksum.equals(expected)) throw new Error('base58check checksum mismatch')
  return payload
}

function stripHexPrefix(hex) {
  return hex.startsWith('0x') || hex.startsWith('0X') ? hex.slice(2) : hex
}

/** Convert a base58 "T..." address to its 21-byte hex form ("41...", lower-case). */
export function base58ToHex(address) {
  const payload = base58CheckDecode(address)
  if (payload.length !== ADDRESS_BYTES || payload[0] !== ADDRESS_PREFIX) {
    throw new Error('invalid tron address: wrong length or prefix')
  }
  return payload.toString('hex')
}

/** Convert a 21-byte hex address ("41...", optionally 0x-prefixed) to base58. */
export function hexToBase58(hex) {
  const clean = stripHexPrefix(String(hex)).toLowerCase()
  if (!/^41[0-9a-f]{40}$/.test(clean)) throw new Error('invalid tron address: expected 41 + 40 hex chars')
  return base58CheckEncode(Buffer.from(clean, 'hex'))
}

/** Build a base58 address from a 20-byte EVM-style account id (hex, no prefix). */
export function fromEvmHex(hex20) {
  return hexToBase58('41' + stripHexPrefix(hex20).toLowerCase())
}

/** True only for a well-formed base58check TRON address with the 0x41 prefix. */
export function isValidAddress(address) {
  if (typeof address !== 'string' || !/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(address)) return false
  try {
    base58ToHex(address)
    return true
  } catch {
    return false
  }
}

/** Accept base58 or hex input and return canonical base58. Throws on junk. */
export function normalizeAddress(input) {
  if (typeof input === 'string') {
    if (isValidAddress(input)) return input
    const clean = stripHexPrefix(input).toLowerCase()
    if (/^41[0-9a-f]{40}$/.test(clean)) return hexToBase58(clean)
  }
  throw new Error(`invalid tron address: ${String(input)}`)
}
