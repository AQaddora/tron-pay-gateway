// Money handling. Both supported assets have 6 decimals (USDT-TRC20 and TRX
// in "sun"), so amounts are stored and compared as BigInt base units and only
// rendered as decimal strings at the edges.
export const DECIMALS = 6
export const ASSETS = ['USDT', 'TRX']
const SCALE = 10n ** BigInt(DECIMALS)

export function assertAsset(asset) {
  const a = String(asset ?? '').toUpperCase()
  if (!ASSETS.includes(a)) throw new Error(`unsupported asset: ${asset} (expected ${ASSETS.join(' or ')})`)
  return a
}

/** "12.34" | 12.34 -> 12340000n. Strict: no exponent, no sign, max 6 decimals. */
export function toUnits(amount) {
  let str
  if (typeof amount === 'number') {
    if (!Number.isFinite(amount)) throw new Error('amount must be a finite number')
    str = amount.toFixed(DECIMALS)
  } else if (typeof amount === 'string') {
    str = amount.trim()
  } else {
    throw new Error('amount must be a string or number')
  }
  const m = /^(\d+)(?:\.(\d+))?$/.exec(str)
  if (!m) throw new Error(`invalid amount: ${JSON.stringify(amount)}`)
  const [, whole, frac = ''] = m
  if (frac.length > DECIMALS) throw new Error(`amount has more than ${DECIMALS} decimals`)
  return BigInt(whole) * SCALE + BigInt(frac.padEnd(DECIMALS, '0'))
}

/** 12340000n -> "12.34" (trailing zeros trimmed unless trim:false). */
export function fromUnits(units, { trim = true } = {}) {
  const u = BigInt(units)
  if (u < 0n) throw new Error('units must be non-negative')
  const whole = u / SCALE
  let frac = (u % SCALE).toString().padStart(DECIMALS, '0')
  if (trim) frac = frac.replace(/0+$/, '')
  return frac ? `${whole}.${frac}` : whole.toString()
}
