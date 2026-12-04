import { test } from 'node:test'
import assert from 'node:assert/strict'
import { base58ToHex, hexToBase58, isValidAddress, normalizeAddress } from '../src/tron/address.js'

// Mainnet USDT (TRC-20) contract — a universally known vector.
const USDT_B58 = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t'
const USDT_HEX = '41a614f803b6fd780986a42c78ec9c7f77e6ded13c'

test('base58ToHex decodes a mainnet address to its 41-prefixed hex form', () => {
  assert.equal(base58ToHex(USDT_B58), USDT_HEX)
})

test('hexToBase58 encodes 41-prefixed hex back to base58check', () => {
  assert.equal(hexToBase58(USDT_HEX), USDT_B58)
  // 0x-prefixed and upper-case hex are accepted too
  assert.equal(hexToBase58('0x' + USDT_HEX.toUpperCase()), USDT_B58)
})

test('round trip is stable', () => {
  assert.equal(hexToBase58(base58ToHex(USDT_B58)), USDT_B58)
})

test('isValidAddress rejects bad checksums, wrong prefix and junk', () => {
  assert.equal(isValidAddress(USDT_B58), true)
  assert.equal(isValidAddress('TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6u'), false) // checksum flipped
  assert.equal(isValidAddress('1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2'), false) // bitcoin
  assert.equal(isValidAddress(''), false)
  assert.equal(isValidAddress(null), false)
  assert.equal(isValidAddress('TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t '), false)
})

test('normalizeAddress accepts base58 or hex and returns base58', () => {
  assert.equal(normalizeAddress(USDT_HEX), USDT_B58)
  assert.equal(normalizeAddress(USDT_B58), USDT_B58)
  assert.throws(() => normalizeAddress('nope'), /invalid tron address/i)
})
