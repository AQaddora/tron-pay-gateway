#!/usr/bin/env node
// Key helper for the hd strategy. Everything runs locally; nothing is sent anywhere.
//
//   node bin/keys.js xpub            prompt for a BIP39 mnemonic -> account xpub (m/44'/195'/0')
//   node bin/keys.js address <xpub> <index>   derive deposit address 0/<index>
//   node bin/keys.js check <xpub> <index> <address>  verify an address belongs to the xpub
//
// Run `xpub` on an offline machine if you can: the mnemonic is the master key to
// your funds. The gateway itself only ever needs the resulting xpub. The prompt
// never echoes what you type (on a terminal) and nothing you type is printed back.
import { createInterface } from 'node:readline/promises'
import { stdin, stdout } from 'node:process'
import { mnemonicToSeedSync, validateMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english'
import { accountXpubFromSeed, deriveAddress } from '../src/tron/hd.js'

const [cmd, ...args] = process.argv.slice(2)

/** Read one line of secret input: raw mode without echo on a terminal, a plain line when piped. */
async function readSecret(prompt) {
  stdout.write(prompt)
  if (!stdin.isTTY) {
    const rl = createInterface({ input: stdin, terminal: false })
    const { value } = await rl[Symbol.asyncIterator]().next()
    rl.close()
    stdout.write('\n')
    return (value ?? '').trim()
  }
  return new Promise((resolve) => {
    let buffer = ''
    const finish = () => {
      stdin.setRawMode(false)
      stdin.pause()
      stdin.off('data', onData)
      stdout.write('\n')
      resolve(buffer.trim())
    }
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') return finish()
        if (ch === '\u0003') { // Ctrl-C
          stdout.write('\n')
          process.exit(130)
        }
        if (ch === '\u007f' || ch === '\b') buffer = buffer.slice(0, -1)
        else if (ch >= ' ') buffer += ch
      }
    }
    stdin.setRawMode(true)
    stdin.resume()
    stdin.setEncoding('utf8')
    stdin.on('data', onData)
  })
}

if (cmd === 'xpub') {
  const mnemonic = (await readSecret('BIP39 mnemonic (12/24 words, not shown): ')).toLowerCase().replace(/\s+/g, ' ')
  const passphrase = await readSecret('BIP39 passphrase (leave empty if none, not shown): ')
  if (!validateMnemonic(mnemonic, wordlist)) {
    console.error('Invalid mnemonic (bad word or checksum).')
    process.exit(1)
  }
  const xpub = accountXpubFromSeed(mnemonicToSeedSync(mnemonic, passphrase))
  console.log('\nAccount xpub (m/44\'/195\'/0\'):')
  console.log(xpub)
  console.log('\nFirst deposit addresses:')
  for (let i = 0; i < 3; i++) console.log(`  0/${i}  ${deriveAddress(xpub, i)}`)
  console.log('\nCompare 0/0 with the first receive address in your wallet before going live.')
} else if (cmd === 'address' && args.length === 2) {
  console.log(deriveAddress(args[0], Number(args[1])))
} else if (cmd === 'check' && args.length === 3) {
  const ok = deriveAddress(args[0], Number(args[1])) === args[2]
  console.log(ok ? 'OK: address matches' : 'MISMATCH')
  process.exit(ok ? 0 : 1)
} else {
  console.log('usage:\n  keys.js xpub\n  keys.js address <xpub> <index>\n  keys.js check <xpub> <index> <address>')
  process.exit(cmd ? 1 : 0)
}
