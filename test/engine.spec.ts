import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, test } from 'node:test'
import { Engine, RunError } from '../src/engine/engine'
import { example, fake, manifest, options, step, type Fake } from './helpers'

type Obj = Record<string, any>
let current: Fake | undefined
function setup(overrides = {}): Fake {
  current = fake(overrides)
  return current
}
afterEach(() => current?.cleanup())

const commands = (steps: Obj[]) => manifest((spec) => { spec.agents = []; spec.workflow = steps })
const write = (directory: string, name: string, content: string) => fs.writeFileSync(path.join(directory, name), content)

test('command steps run in order, pass typed outputs through env, and write a journal', async () => {
  const host = setup()
  fs.writeFileSync(path.join(host.workspace.path, 'a.txt'), 'TODO\n')
  fs.writeFileSync(path.join(host.workspace.path, 'b.txt'), 'nothing\n')
  const run = await host.start('count.yaml', example('count-todos.workflow.yaml'))
  assert.equal(run.status, 'succeeded')
  assert.deepEqual(step(run, 'count').outputs, { files: 1 })
  assert.deepEqual(step(run, 'report').outputs, { line: '1 files contain TODO' })
  assert.equal(step(run, 'count').exitCode, 0)
  const runDir = path.join(host.workspace.path, '.awp', 'runs', run.id)
  assert.equal(fs.readFileSync(path.join(runDir, 'manifest.yaml'), 'utf8'), example('count-todos.workflow.yaml'))
  assert.equal(fs.readFileSync(path.join(host.workspace.path, '.awp', 'runs', '.gitignore'), 'utf8'), '*\n')
  assert.match(run.manifestDigest, /^sha256:[0-9a-f]{64}$/)
  assert.deepEqual(host.notifications, ['Workflow count-todos succeeded'])
})

test('values reach a command only as environment variables, never as command text', async () => {
  const host = setup()
  const text = manifest((spec) => {
    spec.agents = []
    spec.inputs = [{ name: 'name', type: 'string', required: true }]
    spec.workflow = [{
      id: 'echo', type: 'command', command: 'printf %s "$NAME" > "$AWP_OUTPUTS/seen"; printf %s "$AWP_STEP_ID/$AWP_ATTEMPT/$AWP_EXECUTION_ID" > "$AWP_OUTPUTS/ids"',
      env: { NAME: '${{ inputs.name }}' }, outputs: [{ name: 'seen' }, { name: 'ids' }]
    }]
  })
  const hostile = `x'; touch "${host.workspace.path}/pwned"; echo '$(touch ${host.workspace.path}/pwned2) \`id\``
  const run = await host.start('echo.yaml', text, { name: hostile })
  assert.equal(run.status, 'succeeded')
  assert.equal(step(run, 'echo').outputs!.seen, hostile)
  assert.equal(step(run, 'echo').outputs!.ids, `echo/1/${run.id}`)
  assert.equal(fs.existsSync(path.join(host.workspace.path, 'pwned')), false)
  assert.equal(fs.existsSync(path.join(host.workspace.path, 'pwned2')), false)
})

test('a failing command fails its step, skips its dependents, and resume runs them again', async () => {
  const host = setup()
  const text = commands([
    { id: 'first', type: 'command', command: 'echo one > "$AWP_OUTPUTS/n"', outputs: [{ name: 'n' }] },
    { id: 'gate', type: 'command', dependsOn: ['first'], command: 'test -f ready.txt || exit 7' },
    { id: 'last', type: 'command', dependsOn: ['gate'], command: 'true' },
    { id: 'aside', type: 'command', dependsOn: ['first'], command: 'true' }
  ])
  let run = await host.start('gate.yaml', text)
  assert.equal(run.status, 'failed')
  assert.deepEqual(run.steps.map((entry) => [entry.id, entry.status, entry.reason]), [
    ['first', 'succeeded', undefined],
    ['gate', 'failed', 'exitCode'],
    ['last', 'skipped', 'dependencyFailed'],
    ['aside', 'succeeded', undefined]
  ])
  assert.equal(step(run, 'gate').exitCode, 7)
  fs.writeFileSync(path.join(host.workspace.path, 'ready.txt'), '')
  host.engine.resume(host.workspace.path, run.id)
  await host.engine.idle()
  run = host.reload(run.id)
  assert.equal(run.status, 'succeeded')
  assert.deepEqual([step(run, 'first').attempt, step(run, 'gate').attempt, step(run, 'last').attempt], [1, 2, 1])
  assert.throws(() => host.engine.resume(host.workspace.path, run.id), (error) => error instanceof RunError && error.code === 'conflict')
})

test('outputs are checked: schema, symbolic links, size, missing files', async () => {
  const host = setup()
  const one = (command: string, output: Obj) => commands([{ id: 's', type: 'command', command, outputs: [output] }, { id: 'next', type: 'command', dependsOn: ['s'], command: 'true' }])
  let run = await host.start('a.yaml', one('echo \'{"n": "five"}\' > "$AWP_OUTPUTS/o"', { name: 'o', schema: { type: 'object', properties: { n: { type: 'integer' } } } }))
  assert.deepEqual([step(run, 's').reason, step(run, 's').error], ['handoffInvalid', 'output o: type at /n'])
  assert.equal(step(run, 'next').status, 'skipped')
  run = await host.start('a.yaml', one('echo not-json > "$AWP_OUTPUTS/o"', { name: 'o', schema: { type: 'object' } }))
  assert.equal(step(run, 's').reason, 'handoffInvalid')
  run = await host.start('a.yaml', one('ln -s /etc/hostname "$AWP_OUTPUTS/o"', { name: 'o' }))
  assert.equal(step(run, 's').reason, 'outputInvalid')
  run = await host.start('a.yaml', one('head -c 300000 /dev/zero | tr "\\0" a > "$AWP_OUTPUTS/o"', { name: 'o' }))
  assert.equal(step(run, 's').reason, 'outputTooLarge')
  // A declared output that was not produced has no value; the step still succeeds (AWP 5.6.4).
  run = await host.start('a.yaml', one('true', { name: 'o' }))
  assert.equal(run.status, 'succeeded')
  assert.deepEqual(step(run, 's').outputs, {})
})

test('a step that reads an output without a value fails with missingOutput', async () => {
  const host = setup()
  const run = await host.start('a.yaml', commands([
    { id: 's', type: 'command', command: 'true', outputs: [{ name: 'o' }] },
    { id: 'next', type: 'command', dependsOn: ['s'], command: 'true', env: { V: '${{ steps.s.outputs.o }}' } }
  ]))
  assert.equal(step(run, 'next').reason, 'missingOutput')
})

test('a refused manifest and bad inputs start nothing', () => {
  const host = setup({ commandSteps: false })
  assert.throws(() => host.engine.start(host.workspace, 'c.yaml', example('count-todos.workflow.yaml'), {}), /refused, nothing ran: spec\.workflow\[0\]\.type/)
  assert.throws(() => host.engine.start(host.workspace, 'r.yaml', example('release-gate.workflow.yaml'), { component: 'Billing' }), /refused, nothing ran: inputs: component/)
  assert.throws(() => host.engine.start(host.workspace, 'x.yaml', 'kind: Nothing', {}), /refused, nothing ran/)
  assert.equal(fs.existsSync(path.join(host.workspace.path, '.awp')), false)
  assert.deepEqual(host.commandLines, [])
})

test('an agent step gets instructions, task and the output files to write, and its outputs are read', async () => {
  const host = setup()
  host.agent = ({ outputsDir }) => write(outputsDir, 'result', 'all good\n')
  const run = await host.start('a.yaml', manifest())
  assert.equal(run.status, 'succeeded')
  assert.deepEqual(step(run, 'work').outputs, { result: 'all good' })
  assert.equal(step(run, 'work').orcaAgent, 'claude')
  const { agent, prompt } = host.prompts[0]
  assert.equal(agent, 'claude')
  assert.match(prompt, /^Be brief\.\n\nDo the work\.\n\nThis is step "work" of the workflow "test-workflow"/)
  assert.match(prompt, new RegExp(`AWP_OUTPUTS=${run.workspacePath}/.awp/runs/${run.id}/work/attempt-1/outputs\n`))
  assert.match(prompt, /outputs\/result: \(plain UTF-8 text\)$/)
})

test('the Orca agent comes from the extension field, the agent or the setting', async () => {
  const host = setup({ defaultAgent: 'codex' })
  const run = await host.start('a.yaml', manifest((spec) => {
    spec.agents.push({ id: 'second', model: spec.agents[0].model, extensions: { 'x-orca-agent': 'claude' } })
    spec.workflow = [
      { id: 'a', agent: 'worker' },
      { id: 'b', agent: 'second', dependsOn: ['a'] },
      { id: 'c', agent: 'second', dependsOn: ['b'], extensions: { 'x-orca-agent': 'codex' } }
    ]
  }))
  assert.equal(run.status, 'succeeded')
  assert.deepEqual(host.prompts.map((entry) => entry.agent), ['codex', 'claude', 'codex'])
  assert.match(host.prompts[0].prompt, /The step is finished when your turn ends\./)
})

test('an agent that writes none of its outputs, or whose terminal closes, did not complete the step', async () => {
  const host = setup()
  let run = await host.start('a.yaml', manifest())
  assert.deepEqual([step(run, 'work').status, step(run, 'work').reason], ['failed', 'notCompleted'])
  host.agent = () => 'close'
  run = await host.start('a.yaml', manifest())
  assert.deepEqual([step(run, 'work').status, step(run, 'work').reason], ['failed', 'notCompleted'])
})

const typed = (onInvalid?: string) => manifest((spec) => {
  spec.schemas = { Verdict: { type: 'object', required: ['approve'], additionalProperties: false, properties: { approve: { type: 'boolean' } } } }
  spec.workflow[0].outputs = [{ name: 'verdict', schema: { $ref: '#/spec/schemas/Verdict' }, ...(onInvalid ? { onInvalid } : {}) }]
})

test('an invalid typed output gets one further turn with onInvalid: retry, and no values in the prompt', async () => {
  const host = setup()
  host.agent = ({ outputsDir, turn }) => write(outputsDir, 'verdict', turn === 1 ? '{"approve": "secret-value"}' : '{"approve": true}')
  let run = await host.start('a.yaml', typed('retry'))
  assert.equal(run.status, 'succeeded')
  assert.deepEqual(step(run, 'work').outputs, { verdict: { approve: true } })
  assert.equal(host.followUps.length, 1)
  assert.match(host.followUps[0], /verdict \(type at \/approve\)/)
  assert.doesNotMatch(host.followUps[0], /secret-value|\n/)
  assert.match(host.prompts[0].prompt, /JSON that matches this JSON Schema: \{"type":"object","required":\["approve"\]/)

  host.agent = ({ outputsDir }) => write(outputsDir, 'verdict', '{"approve": 1}')
  run = await host.start('a.yaml', typed('retry'))
  assert.deepEqual([step(run, 'work').status, step(run, 'work').reason], ['failed', 'handoffInvalid'])
  assert.equal(host.followUps.length, 2)

  run = await host.start('a.yaml', typed())
  assert.equal(step(run, 'work').reason, 'handoffInvalid')
  assert.equal(host.followUps.length, 2) // no retry without onInvalid: retry

  host.refuseFollowUp = true
  run = await host.start('a.yaml', typed('retry'))
  assert.equal(step(run, 'work').reason, 'handoffInvalid')
  assert.match(step(run, 'work').error!, /could not be asked for another turn: terminal is outside the active worktree/)
})

test('input and approval steps wait for a person; the first decision counts', async () => {
  const host = setup()
  let run = await host.start('r.yaml', example('release-gate.workflow.yaml'), { component: 'billing-api' })
  assert.equal(run.status, 'waiting')
  assert.equal(step(run, 'ask-version').status, 'waitingForInput')
  assert.equal(step(run, 'ask-version').message, 'Which version of billing-api should be released?')
  assert.deepEqual(step(run, 'ask-version').people, [{ role: 'release-manager' }])
  const at = [host.workspace.path, run.id] as const
  assert.throws(() => host.engine.answer(...at, 'ask-version', '1.4.0'), /must be JSON/)
  assert.throws(() => host.engine.answer(...at, 'ask-version', '{"version": 14}'), /type at \/version/)
  assert.throws(() => host.engine.decide(...at, 'approve-release', 'approve'), (error) => error instanceof RunError && error.code === 'conflict')
  host.engine.answer(...at, 'ask-version', '{"version": "1.4.0"}')
  await host.engine.idle()
  run = host.reload(run.id)
  assert.deepEqual(step(run, 'ask-version').outputs, { answer: { version: '1.4.0' } })
  assert.equal(step(run, 'approve-release').message, 'Release billing-api as answered in {"version":"1.4.0"}?')
  assert.throws(() => host.engine.answer(...at, 'ask-version', '{"version": "2"}'), (error) => error instanceof RunError && error.code === 'conflict')
  host.engine.decide(...at, 'approve-release', 'approve')
  await host.engine.idle()
  assert.equal(host.reload(run.id).status, 'succeeded')
  assert.throws(() => host.engine.decide(...at, 'approve-release', 'reject'), (error) => error instanceof RunError && error.code === 'conflict')
  assert.deepEqual(host.notifications, ['Answer needed: release-gate', 'Approval needed: release-gate', 'Workflow release-gate succeeded'])
})

test('a rejection or a declined question fails the step and skips what depends on it', async () => {
  const host = setup()
  const text = manifest((spec) => {
    spec.workflow = [
      { id: 'ok', type: 'approval', approval: { approvers: [{ user: 'erin' }] } },
      { id: 'work', agent: 'worker', dependsOn: ['ok'] }
    ]
  })
  let run = await host.start('a.yaml', text)
  host.engine.decide(host.workspace.path, run.id, 'ok', 'reject')
  await host.engine.idle()
  run = host.reload(run.id)
  assert.equal(run.status, 'failed')
  assert.deepEqual([step(run, 'ok').reason, step(run, 'work').status, step(run, 'work').reason], ['rejected', 'skipped', 'dependencyFailed'])
  assert.deepEqual(host.prompts, [])

  run = await host.start('r.yaml', example('release-gate.workflow.yaml'), { component: 'x' })
  host.engine.answer(host.workspace.path, run.id, 'ask-version', undefined)
  await host.engine.idle()
  assert.equal(step(host.reload(run.id), 'ask-version').reason, 'declined')
})

test('a free-text answer is a string', async () => {
  const host = setup()
  const run = await host.start('a.yaml', manifest((spec) => {
    spec.workflow = [
      { id: 'ask', type: 'input', input: { message: 'Why?', answerers: [{ role: 'dev' }] } },
      { id: 'work', agent: 'worker', dependsOn: ['ask'], task: 'Because ${{ steps.ask.outputs.answer }}' }
    ]
  }))
  host.engine.answer(host.workspace.path, run.id, 'ask', '{"not": "parsed"}')
  await host.engine.idle()
  assert.match(host.prompts[0].prompt, /Because \{"not": "parsed"\}/)
})

test('cancel stops a running step and a waiting run; resume continues', async () => {
  const host = setup()
  const text = commands([
    { id: 'slow', type: 'command', command: 'test -f go.txt || sleep 30' },
    { id: 'next', type: 'command', dependsOn: ['slow'], command: 'true' }
  ])
  const started = host.engine.start(host.workspace, 's.yaml', text, {})
  await new Promise((resolve) => setTimeout(resolve, 600))
  const before = Date.now()
  let run = await host.engine.cancel(host.workspace.path, started.id)
  assert.ok(Date.now() - before < 5000)
  assert.equal(run.status, 'cancelled')
  assert.deepEqual(run.steps.map((entry) => entry.status), ['cancelled', 'pending'])
  fs.writeFileSync(path.join(host.workspace.path, 'go.txt'), '')
  host.engine.resume(host.workspace.path, run.id)
  await host.engine.idle()
  assert.equal(host.reload(run.id).status, 'succeeded')

  run = await host.start('r.yaml', example('release-gate.workflow.yaml'), { component: 'x' })
  run = await host.engine.cancel(host.workspace.path, run.id)
  assert.deepEqual([run.status, step(run, 'ask-version').status], ['cancelled', 'cancelled'])

  host.agent = () => 'hang'
  const agentRun = host.engine.start(host.workspace, 'a.yaml', manifest(), {})
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal((await host.engine.cancel(host.workspace.path, agentRun.id)).status, 'cancelled')
})

test('a command whose terminal is closed fails with terminalClosed', async () => {
  const host = setup()
  host.terminalGone = true
  const run = await host.start('s.yaml', commands([{ id: 'slow', type: 'command', command: 'sleep 30' }]))
  assert.equal(step(run, 'slow').reason, 'terminalClosed')
})

test('a run that was executing when the worker stopped is reported as interrupted, and waiting runs survive', async () => {
  const host = setup()
  const waiting = await host.start('r.yaml', example('release-gate.workflow.yaml'), { component: 'x' })
  const started = host.engine.start(host.workspace, 's.yaml', commands([{ id: 'slow', type: 'command', command: 'test -f go.txt || sleep 30' }]), {})
  await new Promise((resolve) => setTimeout(resolve, 400))
  // A second engine on the same journal stands in for the worker after a restart.
  const restarted = new Engine(host.runtime, () => options())
  const runs = restarted.list(host.workspace.path)
  const interrupted = runs.find((run) => run.id === started.id)!
  assert.equal(interrupted.status, 'interrupted')
  assert.deepEqual([step(interrupted, 'slow').status, step(interrupted, 'slow').reason], ['failed', 'interrupted'])
  assert.equal(runs.find((run) => run.id === waiting.id)!.status, 'waiting')
  restarted.answer(host.workspace.path, waiting.id, 'ask-version', '{"version": "1"}')
  await restarted.idle()
  assert.equal(step(host.reload(waiting.id), 'approve-release').status, 'waitingForApproval')
  fs.writeFileSync(path.join(host.workspace.path, 'go.txt'), '')
  restarted.resume(host.workspace.path, started.id)
  await restarted.idle()
  assert.equal(host.reload(started.id).status, 'succeeded')
  await host.engine.cancel(host.workspace.path, started.id).catch(() => {})
})

test('a run uses the manifest copy taken at its start, not the file in the workspace', async () => {
  const host = setup()
  const text = manifest((spec) => {
    spec.workflow = [
      { id: 'ok', type: 'approval', approval: { approvers: [{ role: 'a' }] } },
      { id: 'work', agent: 'worker', dependsOn: ['ok'], task: 'Original task.' }
    ]
  })
  const run = await host.start('a.yaml', text)
  const restarted = new Engine(host.runtime, () => options())
  restarted.decide(host.workspace.path, run.id, 'ok', 'approve')
  await restarted.idle()
  assert.match(host.prompts[0].prompt, /Original task\./)
  // A run id is never used as a path.
  assert.deepEqual(host.engine.list('/nonexistent'), [])
  assert.throws(() => host.engine.decide(host.workspace.path, '../../etc', 'ok', 'approve'), (error) => error instanceof RunError && error.code === 'invalid_params')
})
