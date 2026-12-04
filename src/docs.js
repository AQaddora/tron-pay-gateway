// The documentation set, as data: one list drives llms.txt (served by the
// router with the live base URL and committed at gateway/llms.txt with
// GitHub raw URLs), llms-full.txt and the /docs/*.md routes. Add a file here
// when you add a doc; test/docs.test.js keeps the list and the disk in sync.
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const PACKAGE_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
/** Raw-file base of the public repository (the monorepo is private). */
export const PUBLIC_REPO_RAW = 'https://raw.githubusercontent.com/AQaddora/tron-pay-gateway/main'
export const PUBLIC_REPO_BLOB = 'https://github.com/AQaddora/tron-pay-gateway/blob/main'

/** @type {{ section: string, title: string, file: string, summary: string }[]} ordered as an agent should read them */
export const DOCS = [
  { section: 'Start here', title: 'Integrate a store as an agent', file: 'docs/AGENTS.md', summary: 'The recipe: scoped key, SDK or MCP, webhook verification, what never to do. Read this first.' },
  { section: 'Start here', title: 'README', file: 'README.md', summary: 'What the gateway is, quick start on the Nile testnet, how it works, library use.' },
  { section: 'Reference', title: 'HTTP API', file: 'docs/API.md', summary: 'Every endpoint, request and response shape, error codes, scopes.' },
  { section: 'Reference', title: 'JS/TS SDK', file: 'docs/SDK.md', summary: 'GatewayClient (tron-pay-gateway/client): methods, errors, waitFor, parseWebhook, TypeScript types.' },
  { section: 'Reference', title: 'MCP server', file: 'docs/MCP.md', summary: 'tron-pay-gateway-mcp: tools create_payment_intent, get_payment_intent, list_payments, gateway_health; client config snippets; safety model.' },
  { section: 'Reference', title: 'Scoped API keys', file: 'docs/KEYS.md', summary: 'Master vs scoped keys, the five scopes, minting with the CLI or the API, rotation, where keys may live.' },
  { section: 'Reference', title: 'Webhooks', file: 'docs/WEBHOOKS.md', summary: 'Events, signature scheme, retry schedule, verification in Node, Python and PHP.' },
  { section: 'Operate', title: 'Deploy', file: 'docs/DEPLOY.md', summary: 'systemd + nginx, mainnet checklist, backups, TronGrid keys, own node.' },
  { section: 'Operate', title: 'Integration example: aqaddoura.com store', file: 'docs/INTEGRATION.md', summary: 'How the first live store is wired, in-process.' },
  { section: 'Operate', title: 'Security policy', file: 'SECURITY.md', summary: 'Scope, reporting, operator hardening checklist.' },
  { section: 'Design', title: 'Architecture', file: 'ARCHITECTURE.md', summary: 'Design record: stack, payment flow, data model, security model, decisions log.' },
]

const SUMMARY = 'Self-hosted, open-source (MIT) payment gateway for TRON: accept USDT (TRC-20) and TRX with a deposit address or unique amount per order, confirmation tracking, signed webhooks, a hosted checkout and a merchant dashboard. Receive-only: no private key on the server. Integrate over HTTP, the JS/TS SDK (tron-pay-gateway/client) or the MCP server; keys are scoped so an agent or a store backend only ever holds what it needs.'

/** URL path of a doc as the router serves it: everything lives under docs/, root files included. */
export const servedPath = (file) => (file.startsWith('docs/') ? file : `docs/${file}`)

/**
 * Render llms.txt (https://llmstxt.org) with every link absolute under `base`.
 * `layout: 'served'` → links as the router exposes them (<mount>/docs/<name>);
 * `layout: 'repo'`   → links as the files sit in the repository (raw GitHub URLs).
 */
export function renderLlmsTxt(base, { layout = 'repo' } = {}) {
  const b = base.replace(/\/+$/, '')
  const link = (file) => `${b}/${layout === 'served' ? servedPath(file) : file}`
  const out = [`# tron-pay-gateway`, '', `> ${SUMMARY}`, '']
  out.push('Key facts for agents:', '')
  out.push('- Merchant API lives under `<mount>/api/v1/*`, bearer-authenticated. Use a scoped key (`payments:create`, `payments:read`) for anything automated; the master key only mints keys.')
  out.push('- `POST /api/v1/payments` creates a payment intent and returns `checkoutUrl`; `"{id}"` in `reference`/`successUrl`/`cancelUrl` becomes the new intent id.')
  out.push('- Statuses: `pending → confirming → paid`; `expired` (can still turn `paid` with `paidLate: true`) and `underpaid` (terminal). Fulfil on `paid` only.')
  out.push('- Webhooks are signed `t=…,v1=hmac-sha256(secret, "t.rawBody")`; verify the raw bytes, dedupe on `x-tron-gateway-delivery`, then re-fetch the intent before high-value fulfilment.')
  out.push('- Every response and `/health` carry `network`; assert `mainnet` before taking real money.')
  out.push('')
  let section = null
  for (const d of DOCS) {
    if (d.section !== section) {
      section = d.section
      out.push(`## ${section}`, '')
    }
    out.push(`- [${d.title}](${link(d.file)}): ${d.summary}`)
    if (d.section !== (DOCS[DOCS.indexOf(d) + 1]?.section ?? null)) out.push('')
  }
  out.push('## Optional', '')
  if (layout === 'served') out.push(`- [Everything in one file](${b}/docs/llms-full.txt): all of the above concatenated, for a single fetch.`)
  else out.push('- Every running gateway serves this index at `<mount>/llms.txt`, each doc at `<mount>/docs/<name>.md` and everything in one file at `<mount>/docs/llms-full.txt`.')
  out.push('- [Public repository](https://github.com/AQaddora/tron-pay-gateway): source, issues, releases.')
  out.push('')
  return out.join('\n')
}

/**
 * Markdown of one doc as served at <mount>/docs/<name>. Root-level files
 * (README, ARCHITECTURE, SECURITY) link to `docs/…` and to repo paths that are
 * not served; rewrite those so every link resolves from the served location.
 */
export function renderDoc(file) {
  const md = readFileSync(path.join(PACKAGE_ROOT, file), 'utf8')
  if (file.startsWith('docs/')) return md
  const served = new Set(DOCS.map((d) => path.basename(d.file)))
  return md.replace(/\]\(([^)\s#]+)(#[^)]*)?\)/g, (m, target, hash = '') => {
    if (/^[a-z]+:/i.test(target) || target.startsWith('/')) return m
    if (target.startsWith('docs/')) return `](${target.slice(5)}${hash})`
    if (served.has(target)) return m
    return `](${PUBLIC_REPO_BLOB}/${target}${hash})`
  })
}

/** Every doc concatenated, each introduced by an HTML comment naming the file. */
export function renderLlmsFull() {
  return DOCS.map((d) => `<!-- ${d.file} -->\n\n${readFileSync(path.join(PACKAGE_ROOT, d.file), 'utf8').trim()}\n`).join('\n\n---\n\n')
}
