#!/usr/bin/env node
// Regenerate gateway/llms.txt (the copy committed for the public repo). The
// served copy at <mount>/llms.txt is rendered live from the same list.
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { PACKAGE_ROOT, PUBLIC_REPO_RAW, renderLlmsTxt } from '../src/docs.js'

const out = path.join(PACKAGE_ROOT, 'llms.txt')
writeFileSync(out, renderLlmsTxt(PUBLIC_REPO_RAW, { layout: 'repo' }))
console.log(`wrote ${out}`)
