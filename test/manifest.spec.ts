import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { loadManifest } from '../src/engine/manifest'
import { checkInputs, render, StepFailure, validateAgainst } from '../src/engine/values'
import { TurnWatch } from '../src/orca-runtime'
import { findManifests } from '../src/worker'
import { example, manifest, options } from './helpers'

type Obj = Record<string, any>
const load = (text: string, overrides = {}) => loadManifest(text, 'test.yaml', options(overrides)).report

test('the examples are valid AWP and runnable with command steps switched on', () => {
  for (const name of ['release-gate.workflow.yaml', 'count-todos.workflow.yaml', 'change-pipeline.workflow.yaml']) {
    const report = load(example(name))
    assert.equal(report.valid, true, name)
    assert.deepEqual(report.refused, [], name)
    assert.equal(report.runnable, true, name)
  }
  const plan = load(example('change-pipeline.workflow.yaml')).plan
  assert.deepEqual(plan.map((entry) => [entry.id, entry.type, entry.orcaAgent]), [
    ['implement', 'agent', 'claude'],
    ['test', 'command', undefined],
    ['review', 'agent', 'codex'],
    ['gate', 'approval', undefined]
  ])
})

test('command steps are refused while the setting is off', () => {
  const report = load(example('count-todos.workflow.yaml'), { commandSteps: false })
  assert.equal(report.valid, true)
  assert.equal(report.runnable, false)
  assert.match(report.refused[0], /^spec\.workflow\[0\]\.type: command steps are switched off/)
  assert.equal(load(example('release-gate.workflow.yaml'), { commandSteps: false }).runnable, true)
})

test('a manifest that is not valid AWP is reported by the reference validator, with lines', () => {
  const report = load('apiVersion: awp.agenticworkflowprotocol.org/v1\nkind: Workflow\nmetadata:\n  name: broken\nspec:\n  agents: []\n  workflow:\n    - id: a\n      type: command\n      comand: echo hi\n')
  assert.equal(report.valid, false)
  assert.equal(report.runnable, false)
  const messages = report.diagnostics.filter((d) => d.severity === 'error')
  assert.ok(messages.some((d) => d.path === '/spec/workflow/0/comand' && d.line === 10))
  assert.equal(load('not: [valid').valid, false)
})

test('other kinds, versions and several documents are refused', () => {
  const older = load(manifest((_spec, document) => (document.apiVersion = 'awp.agenticworkflowprotocol.org/v1alpha5')))
  assert.equal(older.runnable, false)
  assert.match(older.refused.join(), /apiVersion/)
  const two = load(`${example('release-gate.workflow.yaml')}\n---\n${example('release-gate.workflow.yaml')}`)
  assert.equal(two.runnable, false)
  assert.match(two.refused.join(), /2 documents/)
})

// Every row: a change that keeps the manifest valid AWP, and the path the plugin must refuse.
const REFUSED: [string, (spec: Obj) => void, RegExp][] = [
  ['when', (spec) => { spec.workflow.push({ id: 'b', agent: 'worker', dependsOn: ['work'], when: 'steps.work.outputs.result == "x"' }) }, /spec\.workflow\[1\]\.when/],
  ['forEach', (spec) => { spec.inputs = [{ name: 'items', type: 'array', required: true }]; spec.workflow[0].forEach = { items: '${{ inputs.items }}', maxItems: 3 } }, /spec\.workflow\[0\]\.forEach/],
  ['retries', (spec) => { spec.workflow[0].retries = 1 }, /spec\.workflow\[0\]\.retries/],
  ['timeout', (spec) => { spec.workflow[0].timeout = '5m' }, /spec\.workflow\[0\]\.timeout/],
  ['step budget', (spec) => { spec.workflow[0].budget = { maxSteps: 3 } }, /spec\.workflow\[0\]\.budget/],
  ['image', (spec) => { spec.workflow = [{ id: 'c', type: 'command', command: 'true', image: 'registry.example.com/tools/x@sha256:' + 'a'.repeat(64) }] }, /spec\.workflow\[0\]\.image/],
  ['workingDir', (spec) => { spec.workflow = [{ id: 'c', type: 'command', command: 'true', workingDir: '../elsewhere' }] }, /spec\.workflow\[0\]\.workingDir/],
  ['permissions', (spec) => { spec.permissions = { default: 'deny' } }, /spec\.permissions/],
  ['secrets', (spec) => { spec.secrets = [{ name: 'token', source: 'vault' }] }, /spec\.secrets/],
  ['budget', (spec) => { spec.budget = { maxCostUsd: 1 } }, /spec\.budget\.maxCostUsd/],
  ['maxTokens', (spec) => { spec.budget = { resources: { maxTokens: 1000 } } }, /spec\.budget\.resources\.maxTokens/],
  ['agent tools', (spec) => { spec.agents[0].tools = [{ type: 'builtin', name: 'read_file' }] }, /spec\.agents\[0\]\.tools/],
  ['agent humanInput', (spec) => { spec.agents[0].humanInput = { answerers: [{ role: 'dev' }] } }, /spec\.agents\[0\]\.humanInput/],
  ['minApprovals', (spec) => { spec.workflow.push({ id: 'ok', type: 'approval', dependsOn: ['work'], approval: { approvers: [{ role: 'a' }], minApprovals: 2 } }) }, /minApprovals/],
  ['approval timeout', (spec) => { spec.workflow.push({ id: 'ok', type: 'approval', dependsOn: ['work'], approval: { approvers: [{ role: 'a' }], timeout: '1h' } }) }, /spec\.workflow\[1\]\.approval\.timeout/],
  ['artifact input', (spec) => { spec.inputs = [{ name: 'file', type: 'artifact' }] }, /spec\.inputs\[0\]\.type/],
  ['no manual trigger', (spec) => { spec.triggers = [{ type: 'schedule', cron: '0 9 * * 1-5' }] }, /spec\.triggers/],
  ['execution.environment', (spec) => { spec.workflow[0].task = 'Run in ${{ execution.environment }}' }, /execution\.environment/],
  ['unknown Orca agent', (spec) => { spec.agents[0].extensions = { 'x-orca-agent': 'nobody' } }, /x-orca-agent/],
  ['risk high', (spec) => { spec.risk = { level: 'high' } }, /spec\.risk\.level/]
]

for (const [name, change, expected] of REFUSED) {
  test(`refuses ${name} before anything runs`, () => {
    const report = load(manifest(change))
    assert.equal(report.valid, true, `the test manifest must be valid AWP: ${JSON.stringify(report.diagnostics)}`)
    assert.equal(report.runnable, false)
    assert.ok(report.refused.some((reason) => expected.test(reason)), report.refused.join('\n'))
  })
}

test('tool steps and workflow steps are refused', () => {
  const tool = load(manifest((spec) => { spec.workflow = [{ id: 't', type: 'tool', tool: { name: 'read_file' }, args: { path: 'a' } }] }))
  assert.match(tool.refused.join(), /steps of type tool are not implemented/)
})

test('expressions render inputs, outputs and fields of typed outputs', () => {
  const context = { inputs: { name: 'billing' }, steps: { a: { text: 'hi', data: { list: [1, { k: 'v' }] } } }, executionId: 'run-1' }
  assert.equal(render('${{ inputs.name }} ${{steps.a.outputs.text}} ${{ execution.id }}', context), 'billing hi run-1')
  assert.equal(render('${{ steps.a.outputs.data }}', context), '{"list":[1,{"k":"v"}]}')
  assert.equal(render('${{ steps.a.outputs.data.list.1.k }}|${{ steps.a.outputs.data.missing }}', context), 'v|')
  assert.throws(() => render('${{ steps.b.outputs.x }}', context), (error) => error instanceof StepFailure && error.reason === 'missingOutput')
  assert.throws(() => render('${{ secrets.token }}', context), StepFailure)
})

test('schemas validate without coercion and resolve named schemas', () => {
  const named = { Finding: { type: 'object', required: ['severity'], additionalProperties: false, properties: { severity: { enum: ['low', 'high'] } } } }
  assert.deepEqual(validateAgainst({ severity: 'low' }, { $ref: '#/spec/schemas/Finding' }, named), [])
  assert.deepEqual(validateAgainst({ severity: 'none' }, { $ref: '#/spec/schemas/Finding' }, named), [{ keyword: 'enum', instancePath: '/severity' }])
  assert.equal(validateAgainst('5', { type: 'integer' }, undefined)[0].keyword, 'type')
  assert.equal(validateAgainst(JSON.parse('{"__proto__": 1}'), { type: 'object' }, undefined)[0].keyword, '__proto__')
})

test('inputs are checked against their declaration', () => {
  const declared = [
    { name: 'component', type: 'string', required: true, pattern: '^[a-z-]+$' },
    { name: 'count', type: 'integer', default: 3 },
    { name: 'mode', type: 'string', enum: ['fast', 'safe'] }
  ]
  assert.deepEqual(checkInputs(declared, { component: 'billing-api' }), { inputs: { component: 'billing-api', count: 3 }, problems: [] })
  const { problems } = checkInputs(declared, { component: 'Billing', count: 1.5, mode: 'wild', extra: 1 })
  assert.equal(problems.length, 4)
  assert.deepEqual(checkInputs(declared, {}).problems, ['component: required'])
})

test('a turn ends at a done after the agent was busy, not at the rest before the prompt', () => {
  const watch = new TurnWatch()
  assert.equal(watch.observe('done', 100), false) // at rest, before the prompt
  assert.equal(watch.observe('done', 100), false)
  assert.equal(watch.observe('working', 200), false)
  assert.equal(watch.observe('blocked', 250), false) // waits for a person: still the same turn
  assert.equal(watch.observe('done', 300), true)
  assert.equal(watch.observe('done', 300), false) // the next turn has not started
  watch.busy() // an event said working; the list already says done again
  assert.equal(watch.observe('done', 400), true)
  const fast = new TurnWatch()
  assert.equal(fast.observe('done', 100), false)
  assert.equal(fast.observe('done', 180), true) // a turn too short to be seen working
})

test('manifests are found in .awp/, the root and workflows/', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'awp-plugin-find-'))
  try {
    fs.mkdirSync(path.join(root, '.awp', 'runs'), { recursive: true })
    fs.mkdirSync(path.join(root, 'workflows'))
    for (const file of ['.awp/a.yaml', '.awp/notes.md', 'awp.yaml', 'ci.workflow.yml', 'package.json', 'workflows/x.workflow.json', 'workflows/other.yaml']) {
      fs.writeFileSync(path.join(root, file), '')
    }
    assert.deepEqual(findManifests(root), ['.awp/a.yaml', 'awp.yaml', 'ci.workflow.yml', 'workflows/x.workflow.json'])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
