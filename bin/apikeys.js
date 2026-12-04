#!/usr/bin/env node
// Mint, list and revoke scoped API keys straight against the gateway database,
// so an operator never has to put the master key on the wire to hand an agent
// or a store backend a narrower one. Safe to run while the server is up
// (SQLite WAL). Reads GATEWAY_DB_PATH from the environment or ./.env.
//
//   node bin/apikeys.js create --name "store-bot" --scopes payments:create,payments:read
//   node bin/apikeys.js list
//   node bin/apikeys.js revoke ak_…
//
// The plaintext key is printed exactly once, on create. Store it in the
// consumer's secret store (env var, vault) — never in a repo, a chat or a log.
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { openStore } from '../src/store.js'
import { createKeyService, SCOPES } from '../src/keys.js'
import { loadEnvFile } from '../src/env.js'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
loadEnvFile(process.env.GATEWAY_ENV_FILE || path.join(root, '.env'))

const [cmd, ...rest] = process.argv.slice(2)
const flags = {}
const positional = []
for (let i = 0; i < rest.length; i++) {
  if (!rest[i].startsWith('--')) {
    positional.push(rest[i])
    continue
  }
  const value = rest[i + 1] !== undefined && !rest[i + 1].startsWith('--') ? rest[++i] : ''
  flags[rest[i - (value === '' ? 0 : 1)].slice(2)] = value
}

const usage = `usage:
  apikeys.js create --name <label> --scopes <a,b,…>   scopes: ${SCOPES.join(' ')}
  apikeys.js list
  apikeys.js revoke <ak_id>
env: GATEWAY_DB_PATH (default ./data/gateway.db), GATEWAY_ENV_FILE`

if (!['create', 'list', 'revoke'].includes(cmd)) {
  console.log(usage)
  process.exit(cmd ? 1 : 0)
}

const store = openStore(process.env.GATEWAY_DB_PATH || path.join(root, 'data', 'gateway.db'))
const keys = createKeyService({ store })
const fmt = (k) => `${k.id}  ${k.prefix}…  ${k.revokedAt ? 'REVOKED' : 'active '}  ${k.scopes.join(',')}  "${k.name}"  created ${k.createdAt}${k.lastUsedAt ? `  last used ${k.lastUsedAt}` : ''}`

try {
  if (cmd === 'create') {
    const created = keys.create({ name: flags.name, scopes: (flags.scopes || '').split(',').map((s) => s.trim()).filter(Boolean) })
    console.log(`created ${created.id} (${created.scopes.join(', ')}) for "${created.name}"`)
    console.log('API key (shown once, store it now):')
    console.log(created.key)
  } else if (cmd === 'list') {
    const all = keys.list()
    console.log(all.length ? all.map(fmt).join('\n') : 'no keys')
  } else if (cmd === 'revoke') {
    const revoked = keys.revoke(positional[0] || '')
    if (!revoked) {
      console.error(`no such key: ${positional[0] || '(missing id)'}`)
      process.exit(1)
    }
    console.log(`revoked ${revoked.id} ("${revoked.name}")`)
  }
} catch (err) {
  console.error(`error: ${err.message}`)
  process.exit(1)
} finally {
  store.close()
}
