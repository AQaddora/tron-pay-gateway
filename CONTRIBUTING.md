# Contributing to tron-pay-gateway

Thanks for helping. This file is the short version of how we work; [`ARCHITECTURE.md`](ARCHITECTURE.md) explains *why* the code looks the way it does — read it before proposing a structural change.

## Ground rules

- **Receive-only, forever, in this package.** Nothing that holds or uses a private key is accepted here (no sweeps, refunds, payouts). See ARCHITECTURE §5.
- **Money is integer base units** (`BigInt`), never floats. Decimal strings only at the API edge (`src/tron/amount.js`).
- **No new runtime dependencies without a reason in the PR.** The package is deliberately small (Express, better-sqlite3, qrcode, the `@scure`/`@noble` crypto set).
- **The gateway imports nothing from the host site.** The dependency arrow points one way: the site uses the gateway.
- Never commit `.env`, a database file, a mnemonic, an xpub of a real wallet, or an API key. `.env.example` holds placeholders only. Fixtures in `test/fixtures/` come from the public Nile testnet.

## Set up

Clone <https://github.com/AQaddora/tron-pay-gateway>, follow the README quick start with `TRON_NETWORK=nile`, then `npm run dev`. Node 20 or 22. `better-sqlite3` compiles a native binding; if the install fails, check you have a C++ toolchain and Python 3.

## Tests first

Every behaviour change starts with a failing test.

```bash
npm test                  # unit + HTTP, no network, ~2 s
npm run test:coverage     # same, with node's coverage report
npm run test:live         # read-only replay of a real Nile USDT transfer (needs internet, no funds)
```

Layout: `test/<module>.test.js` mirrors `src/` (http, intents, watcher, webhooks, store, keys, client = `sdk.test.js`, docs, and the `tron/` modules); `test/example-store.test.js` runs `examples/sample-store/` end to end; the MCP server has its own suite in `mcp/` (`cd mcp && npm test`). HTTP tests use `createGateway({ dbPath: ':memory:', client: fakeClient, fetch: fakeFetch, now })`; nothing in the unit suite touches the network or the clock.

**Changing anything that reads TronGrid?** Capture a new fixture from `https://nile.trongrid.io` into `test/fixtures/` and extend `test/client.test.js`, then run `npm run test:live` once to prove the real API still matches.

**Need a "payment" without paying?** Create an intent with `now` set one minute before a historical Nile transfer to a known address, move the clock forward and tick the watcher once. `test/live.nile.test.js` shows the trick; the same works on a running instance by back-dating `created_at` in SQLite.

## Making a change

1. Branch from `main`.
2. Write the test, make it pass, keep the diff focused. Update `docs/API.md` / `docs/WEBHOOKS.md` / `.env.example` in the same PR when the wire format or configuration changes; `docs/SDK.md` + `src/client.d.ts` (and `npm run typecheck`) when the client changes; `docs/MCP.md` when a tool changes. A new doc goes into `src/docs.js` (then `npm run llms`) so `llms.txt` lists it.
3. Run `npm test` (and `cd mcp && npm test` when the client or the MCP server changed). Maintainers working in the monorepo also run `npm test` in `../server`: the first live store integrates the package by path and catches API breaks.
4. Open a pull request against `main` of the public repo. Title: what changed, in the imperative. Body: what, how you verified it, what is left. CI must be green. The maintainer ports accepted changes into the monorepo, and the next subtree push brings them back here with your authorship intact.
5. Commits in English, present tense, scoped (`watcher: …`, `docs: …`).

## Style

Plain modern JavaScript (ES modules, no TypeScript build step), 2-space indent, no semicolons, single quotes, `const` by default. Comments explain *why*, not *what*. Small modules with injected dependencies (`now`, `fetch`, `client`, `store`) so everything is testable in isolation.

## Reporting a vulnerability

Please do **not** open a public issue. See [`SECURITY.md`](SECURITY.md).

## License

By contributing you agree your work is released under the [MIT License](LICENSE).
