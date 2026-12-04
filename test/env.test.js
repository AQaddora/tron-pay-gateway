import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, mkdtempSync } from 'node:fs'
import { loadEnvFile } from '../src/env.js'

test('loadEnvFile: trims trailing whitespace, strips quotes, skips comments, never overrides', () => {
  const file = `${mkdtempSync('/tmp/gw-env-')}/.env`
  writeFileSync(file, '# comment\nGATEWAY_API_KEY=abc   \nQUOTED="with space"  \nSINGLE=\'x\'\nEMPTY=\nKEEP=from-file\nnot a line\n')
  const env = { KEEP: 'already-set' }
  assert.equal(loadEnvFile(file, env), true)
  assert.equal(env.GATEWAY_API_KEY, 'abc')
  assert.equal(env.QUOTED, 'with space')
  assert.equal(env.SINGLE, 'x')
  assert.equal(env.EMPTY, '')
  assert.equal(env.KEEP, 'already-set')
  assert.equal(loadEnvFile('/nonexistent/.env', env), false)
})
