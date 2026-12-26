#!/usr/bin/env node
// Runs test/*.spec.ts with Node's test runner. The tests need neither Orca nor a network: they
// drive the engine with a fake host (test/helpers.ts). esbuild turns them into plain modules first.
import { readdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { build } from 'esbuild'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const outdir = join(root, '.test-build')
rmSync(outdir, { recursive: true, force: true })
const tests = readdirSync(join(root, 'test')).filter((name) => name.endsWith('.spec.ts'))
await build({
  entryPoints: tests.map((name) => join(root, 'test', name)),
  outdir,
  outExtension: { '.js': '.mjs' },
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: 'inline',
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);"
  },
  logLevel: 'warning'
})
const result = spawnSync(process.execPath, ['--test', ...tests.map((name) => join(outdir, name.replace(/\.ts$/, '.mjs')))], {
  stdio: 'inherit',
  env: { ...process.env, AWP_PLUGIN_ROOT: root }
})
process.exit(result.status ?? 1)
