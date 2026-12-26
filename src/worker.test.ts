// `orca plugin test .` runs this in Node: the worker's activate(orca) with the `orca` object Orca
// passes, over Orca's mock host. It loads dist/worker.mjs, the bundle Orca loads, because plugin
// sources cannot import npm packages unbundled; run `npm run build` first. The engine itself is
// tested without Orca in test/*.spec.ts.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
// @ts-expect-error The bundle has no typings; src/worker.ts is its source.
import * as bundle from '../dist/worker.mjs'
import type * as source from './worker'

const main = bundle as typeof source

const GATE = `apiVersion: awp.agenticworkflowprotocol.org/v1
kind: Workflow
metadata:
  name: gate
spec:
  version: 0.1.0
  owner:
    team: platform-team
  classification: internal
  agents: []
  workflow:
    - id: ok
      type: approval
      approval:
        approvers:
          - role: maintainer
        message: Ship it?
    - id: tests
      type: command
      dependsOn: [ok]
      command: "true"
`

function workspace(): { root: string; results: Record<string, unknown> } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'awp-plugin-worker-'))
  fs.mkdirSync(path.join(root, '.awp'))
  fs.writeFileSync(path.join(root, '.awp', 'gate.yaml'), GATE)
  return {
    root,
    results: {
      'workspace.readContext': { workspaceId: 'ws-1', branch: 'main', displayName: 'demo', terminals: [] },
      'workspace.list': {
        workspaces: [
          { id: 'ws-1', kind: 'worktree', name: 'demo', path: root, branch: 'main', hostId: 'local' },
          { id: 'ws-ssh', kind: 'worktree', name: 'far', path: '/srv/far', branch: 'main', hostId: 'ssh:box' }
        ],
        truncated: false
      }
    }
  }
}

test('lists manifests of the focused workspace and refuses command steps by default', async () => {
  const { root, results } = workspace()
  const worker = await mountWorker(main, { host: mockHost({ results }), events: ['agent.status.changed'], commands: ['awp.validate', 'awp.status'] })
  const overview = await worker.request('awp.overview', {})
  assert.equal(overview.workspace?.path, root)
  assert.deepEqual(overview.settings, { defaultAgent: 'claude', commandSteps: false })
  assert.equal(overview.manifests.length, 1)
  assert.equal(overview.manifests[0].valid, true)
  assert.equal(overview.manifests[0].runnable, false)
  assert.match(String(await worker.command('awp.validate')), /gate\.yaml: valid AWP, refused by this plugin/)
  await assert.rejects(worker.request('awp.run', { file: '.awp/gate.yaml' }), /refused, nothing ran/)
  assert.equal(worker.host.calls.some((call) => call.method === 'terminal.create'), false)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
  fs.rmSync(root, { recursive: true, force: true })
})

test('runs an approval, then asks Orca for a terminal for the command step', async () => {
  const { root, results } = workspace()
  const host = mockHost({ results: { ...results, 'terminal.create': { terminalId: 'term-1' }, 'terminal.list': { terminals: [], truncated: false } }, settings: { commandSteps: true } })
  const worker = await mountWorker(main, { host, events: ['agent.status.changed'], commands: ['awp.validate', 'awp.status'] })
  const run = await worker.request('awp.run', { file: '.awp/gate.yaml' })
  await new Promise((resolve) => setTimeout(resolve, 50))
  let overview = await worker.request('awp.overview', {})
  assert.equal(overview.runs[0].status, 'waiting')
  assert.equal(overview.runs[0].steps[0].message, 'Ship it?')
  await worker.request('awp.decide', { runId: run.id, stepId: 'ok', decision: 'approve' })
  await new Promise((resolve) => setTimeout(resolve, 100))
  const created = host.calls.find((call) => call.method === 'terminal.create') as { params: { workspaceId: string; command: string } }
  assert.equal(created.params.workspaceId, 'ws-1')
  assert.match(created.params.command, /^sh '.*\/\.awp\/runs\/run-\d{14}-[0-9a-f]{6}\/tests\/attempt-1\/run\.sh'$/)
  // The mock opens no terminal, so nothing runs the script; the step is still running.
  assert.equal((await worker.request('awp.cancel', { runId: run.id })).status, 'cancelled')
  assert.ok(worker.posts.some((post) => post.event === 'awp.changed'))
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
  fs.rmSync(root, { recursive: true, force: true })
})

test('refuses files outside the workspace and workspaces on other hosts', async () => {
  const { root, results } = workspace()
  const worker = await mountWorker(main, { host: mockHost({ results }), events: ['agent.status.changed'], commands: ['awp.validate', 'awp.status'] })
  await assert.rejects(worker.request('awp.run', { file: '../../etc/passwd' }), /outside this workspace|no such file/)
  fs.symlinkSync('/etc/hostname', path.join(root, '.awp', 'link.yaml'))
  await assert.rejects(worker.request('awp.run', { file: '.awp/link.yaml' }), /outside this workspace/)
  const far = await worker.request('awp.overview', { workspaceId: 'ws-ssh' })
  assert.match(far.problem ?? '', /only in workspaces on this machine/)
  await assert.rejects(worker.request('awp.run', { workspaceId: 'ws-ssh', file: '.awp/gate.yaml' }), /only in workspaces on this machine/)
  await worker.deactivate()
  fs.rmSync(root, { recursive: true, force: true })
})
