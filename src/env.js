// Minimal .env loader (no dependency): KEY=value lines, # comments, optional
// quotes. Existing process.env values win. Shared by bin/server.js and bin/apikeys.js.
import { existsSync, readFileSync } from 'node:fs'

export function loadEnvFile(file, env = process.env) {
  if (!existsSync(file)) return false
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line)
    if (!m || line.trim().startsWith('#')) continue
    const value = m[2].replace(/^(['"])(.*)\1$/, '$2')
    if (env[m[1]] === undefined) env[m[1]] = value
  }
  return true
}
