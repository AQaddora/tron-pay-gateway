import { test } from 'node:test'
import assert from 'node:assert/strict'
import { toUnits, fromUnits, DECIMALS, ASSETS, assertAsset } from '../src/tron/amount.js'

test('toUnits parses decimal strings into integer base units (6 decimals)', () => {
  assert.equal(toUnits('1'), 1_000_000n)
  assert.equal(toUnits('0.5'), 500_000n)
  assert.equal(toUnits('12.345678'), 12_345_678n)
  assert.equal(toUnits('0.000001'), 1n)
  assert.equal(toUnits(' 7 '), 7_000_000n)
  assert.equal(toUnits(3), 3_000_000n)
  assert.equal(toUnits(0.1), 100_000n)
})

test('toUnits rejects negatives, too many decimals, junk and non-finite numbers', () => {
  assert.throws(() => toUnits('-1'), /amount/)
  assert.throws(() => toUnits('1.0000001'), /decimals/)
  assert.throws(() => toUnits('abc'), /amount/)
  assert.throws(() => toUnits(''), /amount/)
  assert.throws(() => toUnits(NaN), /amount/)
  assert.throws(() => toUnits(Infinity), /amount/)
  assert.throws(() => toUnits('1e3'), /amount/)
  assert.throws(() => toUnits(null), /amount/)
})

test('fromUnits formats base units back to a trimmed decimal string', () => {
  assert.equal(fromUnits(1_000_000n), '1')
  assert.equal(fromUnits(1_500_000n), '1.5')
  assert.equal(fromUnits(1n), '0.000001')
  assert.equal(fromUnits(0n), '0')
  assert.equal(fromUnits('12345678'), '12.345678')
  assert.equal(fromUnits(1_000_000n, { trim: false }), '1.000000')
})

test('assets: USDT and TRX both use 6 decimals', () => {
  assert.equal(DECIMALS, 6)
  assert.deepEqual(ASSETS, ['USDT', 'TRX'])
  assert.equal(assertAsset('usdt'), 'USDT')
  assert.throws(() => assertAsset('BTC'), /asset/)
})
