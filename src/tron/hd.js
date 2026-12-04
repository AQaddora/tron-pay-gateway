// Hierarchical-deterministic deposit addresses.
//
// The merchant exports the *account-level* extended public key for the TRON
// BIP44 account (m/44'/195'/0') from their wallet. The gateway can then derive
// a fresh, unique receive address 0/i for every order without ever holding a
// private key. Funds land straight in the merchant wallet — nothing to sweep.
import { HDKey } from '@scure/bip32'
import { secp256k1 } from '@noble/curves/secp256k1'
import { keccak_256 } from '@noble/hashes/sha3'
import { fromEvmHex } from './address.js'

export const TRON_ACCOUNT_PATH = "m/44'/195'/0'"
const MAX_INDEX = 2 ** 31 - 1 // non-hardened child range

/** TRON address from a secp256k1 public key (compressed or uncompressed). */
export function publicKeyToAddress(publicKey) {
  const point = secp256k1.ProjectivePoint.fromHex(publicKey)
  const uncompressed = point.toRawBytes(false) // 0x04 || X || Y
  const hash = keccak_256(uncompressed.subarray(1))
  return fromEvmHex(Buffer.from(hash.subarray(12)).toString('hex'))
}

/** Derive deposit address `0/index` under an account xpub. */
export function deriveAddress(xpub, index) {
  if (!Number.isInteger(index) || index < 0 || index > MAX_INDEX) {
    throw new Error(`hd: index must be an integer in [0, ${MAX_INDEX}]`)
  }
  const account = HDKey.fromExtendedKey(xpub)
  const child = account.deriveChild(0).deriveChild(index)
  return publicKeyToAddress(child.publicKey)
}

export function isValidXpub(xpub) {
  if (typeof xpub !== 'string' || !xpub.startsWith('xpub')) return false
  try {
    const key = HDKey.fromExtendedKey(xpub)
    return Boolean(key.publicKey) && !key.privateKey
  } catch {
    return false
  }
}

/** Helper used by tests and by the `gateway keys` CLI: account xpub from a BIP39 seed. */
export function accountXpubFromSeed(seed) {
  return HDKey.fromMasterSeed(seed).derive(TRON_ACCOUNT_PATH).publicExtendedKey
}
