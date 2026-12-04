import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import path from 'node:path'
import { openStore } from '../src/store.js'
import { createKeyService } from '../src/keys.js'
import { API_KEY_RE } from '../src/ids.js'

const BIN = new URL('../bin/apikeys.js', import.meta.url).pathname
const dbPath = path.join(mkdtempSync('/tmp/gw-keys-'), 'gateway.db')
const run = (...args) => spawnSync(process.execPath, [BIN, ...args], { env: { ...process.env, GATEWAY_DB_PATH: dbPath, GATEWAY_ENV_FILE: '/nonexistent' }, encoding: 'utf8' })

test('apikeys CLI: create prints the key once, list hides it, revoke disables it', () => {
  const created = run('create', '--name', 'store-bot', '--scopes', 'payments:create, payments:read')
  assert.equal(created.status, 0, created.stderr)
  const key = created.stdout.trim().split('\n').at(-1)
  assert.match(key, API_KEY_RE)
  assert.match(created.stdout, /payments:create, payments:read/)

  const list = run('list')
  assert.equal(list.status, 0)
  assert.match(list.stdout, /active/)
  assert.match(list.stdout, /"store-bot"/)
  assert.equal(list.stdout.includes(key), false, 'the secret never appears after creation')
  const id = /^(ak_[0-9a-z]{16})/m.exec(list.stdout)[1]

  // the key the CLI minted is honoured by the same service the server uses
  const store = openStore(dbPath)
  assert.equal(createKeyService({ store }).authenticate(key).id, id)

  assert.equal(run('revoke', id).status, 0)
  assert.match(run('list').stdout, /REVOKED/)
  assert.equal(createKeyService({ store }).authenticate(key), null)
  store.close()

  assert.equal(run('revoke', 'ak_nope').status, 1)
  const bad = run('create', '--name', 'x', '--scopes', 'nope')
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /unknown scope/)
  const dangling = run('create', '--name', '--scopes', 'payments:read')
  assert.equal(dangling.status, 1, 'a flag used as a value is rejected')
  assert.match(dangling.stderr, /error/)
  assert.equal(run().status, 0)
  assert.match(execFileSync(process.execPath, [BIN], { encoding: 'utf8' }), /usage/)
})
