// `orca plugin test .` runs this in Node with the same runtime and checks Orca uses.
import { assert, mockHost, mount, test } from 'orca/testing'
import type { ManifestReport, RunState } from './engine/types'
import * as panel from './panel'
import type { Overview } from './protocol'

const report = (overrides: Partial<ManifestReport>): ManifestReport => ({
  file: '.awp/gate.yaml', name: 'gate', version: '0.1.0', valid: true, runnable: true, diagnostics: [], refused: [], warnings: [],
  plan: [{ id: 'ok', type: 'approval', dependsOn: [], outputs: [] }], inputs: [], ...overrides
})
const waitingRun: RunState = {
  id: 'run-20260101000000-abcdef', file: '.awp/gate.yaml', workspaceId: 'ws-1', workspacePath: '/repo', name: 'gate', manifestDigest: 'sha256:0',
  status: 'waiting', inputs: {}, warnings: [], createdAt: 1, updatedAt: 1,
  steps: [{ id: 'ok', type: 'approval', status: 'waitingForApproval', attempt: 1, message: 'Ship it?', people: [{ role: 'maintainer' }] }]
}
const overview = (overrides: Partial<Overview>): Overview => ({
  workspace: { id: 'ws-1', name: 'demo', path: '/repo' }, manifests: [], runs: [], settings: { defaultAgent: 'claude', commandSteps: false }, ...overrides
})

test('shows why a manifest is refused and does not offer to run it', async () => {
  const host = mockHost({
    requests: {
      'awp.overview': () => overview({ manifests: [report({ runnable: false, refused: ['spec.workflow[0].type: command steps are switched off.'] })] })
    }
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: 'refused by this plugin' }))
  assert.ok(view.find({ text: 'spec.workflow[0].type: command steps are switched off.' }))
  assert.equal(view.find({ text: 'Run' })?.props?.disabled, true)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('starts a run with the typed inputs and approves a waiting step', async () => {
  const calls: [string, unknown][] = []
  let runs: RunState[] = []
  const host = mockHost({
    requests: {
      'awp.overview': () => overview({ manifests: [report({ inputs: [{ name: 'component', type: 'string', required: true }] })], runs }),
      'awp.run': (input) => {
        calls.push(['awp.run', input])
        runs = [waitingRun]
        return waitingRun
      },
      'awp.decide': (input) => {
        calls.push(['awp.decide', input])
        runs = [{ ...waitingRun, status: 'succeeded', steps: [{ ...waitingRun.steps[0], status: 'succeeded' }] }]
        return runs[0]
      }
    }
  })
  const view = await mount(panel, { host })
  await view.type({ label: 'Inputs (JSON object)' }, '{"component": "billing-api"}', { replace: true })
  await view.press({ text: 'Run' })
  assert.deepEqual(calls[0], ['awp.run', { file: '.awp/gate.yaml', inputs: '{"component": "billing-api"}' }])
  assert.ok(view.find({ text: 'Ship it?' }))
  assert.ok(view.find({ text: 'Declared: role maintainer (recorded, not verified)' }))
  await view.press({ text: 'Approve' })
  assert.deepEqual(calls[1], ['awp.decide', { runId: waitingRun.id, stepId: 'ok', decision: 'approve' }])
  assert.equal(view.find({ text: 'Approve' }), null)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('shows a refusal from the worker', async () => {
  const host = mockHost({
    requests: {
      'awp.overview': () => overview({ manifests: [report({})] }),
      'awp.run': () => {
        throw Object.assign(new Error('refused, nothing ran: inputs: component: required'), { code: 'invalid_params' })
      }
    }
  })
  const view = await mount(panel, { host })
  await view.press({ text: 'Run' })
  assert.ok(view.find({ text: 'refused, nothing ran: inputs: component: required' }))
  await view.unmount()
})
