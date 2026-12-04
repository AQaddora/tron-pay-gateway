import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pbkdf2Sync } from 'node:crypto'
import { HDKey } from '@scure/bip32'
import { deriveAddress, publicKeyToAddress, accountXpubFromSeed, isValidXpub } from '../src/tron/hd.js'

// BIP39 test mnemonic. The seed is derived here with PBKDF2 so the test does
// not need a wordlist dependency. The expected address is the well-known
// TronLink/Ledger address for m/44'/195'/0'/0/0 of this mnemonic.
const MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const SEED = pbkdf2Sync(MNEMONIC.normalize('NFKD'), 'mnemonic', 2048, 64, 'sha512')
const EXPECTED_0 = 'TUEZSdKsoDHQMeZwihtdoBiN46zxhGWYdH'

test('publicKeyToAddress: known vector from the BIP39 test mnemonic', () => {
  const key = HDKey.fromMasterSeed(SEED).derive("m/44'/195'/0'/0/0")
  assert.equal(publicKeyToAddress(key.publicKey), EXPECTED_0)
})

test('accountXpubFromSeed + deriveAddress agree with full-path derivation', () => {
  const xpub = accountXpubFromSeed(SEED)
  assert.ok(xpub.startsWith('xpub'))
  assert.equal(deriveAddress(xpub, 0), EXPECTED_0)
  for (const i of [1, 2, 7, 1000]) {
    const full = HDKey.fromMasterSeed(SEED).derive(`m/44'/195'/0'/0/${i}`)
    assert.equal(deriveAddress(xpub, i), publicKeyToAddress(full.publicKey))
  }
})

test('deriveAddress produces distinct addresses per index', () => {
  const xpub = accountXpubFromSeed(SEED)
  const set = new Set(Array.from({ length: 50 }, (_, i) => deriveAddress(xpub, i)))
  assert.equal(set.size, 50)
})

test('deriveAddress rejects negative / non-integer indexes', () => {
  const xpub = accountXpubFromSeed(SEED)
  assert.throws(() => deriveAddress(xpub, -1), /index/)
  assert.throws(() => deriveAddress(xpub, 1.5), /index/)
  assert.throws(() => deriveAddress(xpub, 2 ** 31), /index/)
})

test('isValidXpub', () => {
  assert.equal(isValidXpub(accountXpubFromSeed(SEED)), true)
  assert.equal(isValidXpub('xpub-garbage'), false)
  assert.equal(isValidXpub(''), false)
})
