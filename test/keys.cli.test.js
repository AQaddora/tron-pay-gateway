import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { pbkdf2Sync } from 'node:crypto'
import { accountXpubFromSeed } from '../src/tron/hd.js'

const BIN = new URL('../bin/keys.js', import.meta.url).pathname
const MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const XPUB = accountXpubFromSeed(pbkdf2Sync(MNEMONIC.normalize('NFKD'), 'mnemonic', 2048, 64, 'sha512'))
const FIRST = 'TUEZSdKsoDHQMeZwihtdoBiN46zxhGWYdH'
const run = (args, input) => spawnSync(process.execPath, [BIN, ...args], { input, encoding: 'utf8' })

test('keys.js xpub: reads the mnemonic from stdin, prints the account xpub and never echoes the words', () => {
  const r = run(['xpub'], `${MNEMONIC}\n\n`)
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, new RegExp(XPUB))
  assert.match(r.stdout, new RegExp(`0/0  ${FIRST}`))
  assert.equal(r.stdout.includes('abandon'), false, 'the mnemonic is a spending key: it must not appear in any output')
  assert.equal(r.stderr.includes('abandon'), false)
  const withPassphrase = run(['xpub'], `${MNEMONIC}\nmypass\n`)
  assert.equal(withPassphrase.status, 0, withPassphrase.stderr)
  assert.equal(withPassphrase.stdout.includes(XPUB), false, 'a passphrase changes the seed, so the second piped line must reach the prompt')
  assert.equal(withPassphrase.stdout.includes('mypass'), false)
  const bad = run(['xpub'], 'abandon abandon abandon\n\n')
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /Invalid mnemonic/)
  assert.equal(bad.stderr.includes('abandon abandon'), false)
})

test('keys.js address / check derive without any secret', () => {
  assert.equal(run(['address', XPUB, '0']).stdout.trim(), FIRST)
  assert.equal(run(['check', XPUB, '0', FIRST]).status, 0)
  assert.equal(run(['check', XPUB, '1', FIRST]).status, 1)
  assert.match(run([]).stdout, /usage/)
})
