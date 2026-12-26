// Runs a workflow: one step at a time, dependencies first, with a journal on disk.
//
// The engine knows nothing about Orca. Everything it needs from the host (start an agent, open a
// terminal, tell a person) comes through `Runtime`, so the tests drive it with a fake one and
// src/orca-runtime.ts binds it to Orca's plugin host API.
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { executionOrder, loadManifest, orcaAgentOf, type LoadedManifest } from './manifest'
import type { SubsetOptions } from './subset'
import type { Json, JsonObject, RunState, StepState, StepType } from './types'
import {
  checkInputs,
  describeFindings,
  MAX_OUTPUT_BYTES,
  MAX_STEP_OUTPUT_BYTES,
  render,
  StepFailure,
  validateAgainst,
  type ExpressionContext,
  type SchemaFinding
} from './values'

type Obj = Record<string, any>

export interface Runtime {
  /** Starts the agent CLI in a terminal of the workspace and submits `prompt` once it is ready. */
  launchAgent(request: { workspaceId: string; agent: string; prompt: string }): Promise<{ terminalId: string }>
  /** Submits a further prompt to an agent that is at rest. */
  sendToAgent(terminalId: string, text: string): Promise<void>
  /**
   * Resolves `done` when the turn the last prompt started has ended, `closed` when the terminal is
   * gone. `onState` reports what Orca says about the agent meanwhile (`working`, `blocked`, ...).
   */
  waitForAgentTurn(request: {
    workspaceId: string
    terminalId: string
    signal: AbortSignal
    onState: (state: string) => void
  }): Promise<'done' | 'closed'>
  /** Opens a terminal in the workspace that runs `commandLine` in the person's shell. */
  startCommand(request: { workspaceId: string; title: string; commandLine: string }): Promise<{ terminalId: string }>
  terminalExists(workspaceId: string, terminalId: string): Promise<boolean>
  closeTerminal(terminalId: string): Promise<void>
  notify(title: string, body: string): void
  /** Called after every change of a run, once it is in the journal. */
  changed(run: RunState): void
  log(message: string): void
}

export class RunError extends Error {
  constructor(
    public code: 'invalid_params' | 'conflict' | 'action_failed',
    message: string
  ) {
    super(message)
  }
}

const RUNS_DIR = path.join('.awp', 'runs')
const RUN_ID = /^run-\d{14}-[0-9a-f]{6}$/
const STEP_DIR = /^[A-Za-z0-9._-]{1,128}$/
const POLL_MS = 250
const TERMINAL_CHECK_MS = 3000

function now(): number {
  return Date.now()
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

function writeAtomic(file: string, text: string): void {
  const temporary = `${file}.${process.pid}.tmp`
  fs.writeFileSync(temporary, text)
  fs.renameSync(temporary, file)
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms)
    function done(): void {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done, { once: true })
  })
}

/** Reads the declared outputs a step wrote as files into its outputs directory (AWP 5.6.4). */
export function readOutputFiles(directory: string, declared: Obj[]): Record<string, string> {
  const values: Record<string, string> = {}
  let total = 0
  for (const output of declared) {
    const file = path.join(directory, output.name)
    let stat: fs.Stats
    try {
      // lstat: a symbolic link is not followed, it is refused.
      stat = fs.lstatSync(file)
    } catch {
      continue
    }
    if (!stat.isFile()) {
      throw new StepFailure('outputInvalid', `output ${output.name}: not a regular file`)
    }
    total += stat.size
    if (stat.size > MAX_OUTPUT_BYTES || total > MAX_STEP_OUTPUT_BYTES) {
      throw new StepFailure('outputTooLarge', `output ${output.name}: larger than this plugin accepts (256 KiB each, 1 MiB per step)`)
    }
    let text: string
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file))
    } catch {
      throw new StepFailure('outputInvalid', `output ${output.name}: not valid UTF-8`)
    }
    values[output.name] = text.endsWith('\n') ? text.slice(0, -1) : text
  }
  return values
}

/** Turns output texts into values: text as it is, JSON checked against its schema (AWP 5.9). */
export function typeOutputs(
  texts: Record<string, string>,
  declared: Obj[],
  namedSchemas: Obj | undefined
): { outputs: JsonObject; invalid: { name: string; findings: SchemaFinding[] }[] } {
  const outputs: JsonObject = {}
  const invalid: { name: string; findings: SchemaFinding[] }[] = []
  for (const output of declared) {
    if (!(output.name in texts)) continue
    if (!output.schema) {
      outputs[output.name] = texts[output.name]
      continue
    }
    let value: Json
    try {
      value = JSON.parse(texts[output.name])
    } catch {
      invalid.push({ name: output.name, findings: [{ keyword: 'json', instancePath: '' }] })
      continue
    }
    const findings = validateAgainst(value, output.schema, namedSchemas)
    if (findings.length > 0) {
      invalid.push({ name: output.name, findings })
    } else {
      outputs[output.name] = value
    }
  }
  return { outputs, invalid }
}

function describeInvalid(invalid: { name: string; findings: SchemaFinding[] }[]): string {
  return invalid.map((entry) => `output ${entry.name}: ${describeFindings(entry.findings)}`).join('. ')
}

interface ActiveRun {
  abort: AbortController
  finished: Promise<void>
}

export class Engine {
  private active = new Map<string, ActiveRun>()
  private documents = new Map<string, Obj>()

  constructor(
    private runtime: Runtime,
    private options: () => SubsetOptions
  ) {}

  // ----- journal -----------------------------------------------------------------------------

  private runsRoot(workspacePath: string): string {
    return path.join(workspacePath, RUNS_DIR)
  }

  private runDir(workspacePath: string, runId: string): string {
    if (!RUN_ID.test(runId)) throw new RunError('invalid_params', 'not a run id')
    return path.join(this.runsRoot(workspacePath), runId)
  }

  private save(run: RunState): void {
    run.updatedAt = now()
    writeAtomic(path.join(this.runDir(run.workspacePath, run.id), 'run.json'), `${JSON.stringify(run, null, 2)}\n`)
    this.runtime.changed(run)
  }

  private load(workspacePath: string, runId: string): RunState {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.runDir(workspacePath, runId), 'run.json'), 'utf8'))
    } catch {
      throw new RunError('invalid_params', `run ${runId} does not exist in this workspace`)
    }
  }

  /** Runs of a workspace, newest first. A run the journal calls running while nothing runs it was interrupted. */
  list(workspacePath: string, limit = 20): RunState[] {
    let names: string[]
    try {
      names = fs.readdirSync(this.runsRoot(workspacePath)).filter((name) => RUN_ID.test(name))
    } catch {
      return []
    }
    const runs: RunState[] = []
    for (const name of names.sort().reverse().slice(0, limit)) {
      try {
        const run = this.load(workspacePath, name)
        if (run.status === 'running' && !this.active.has(run.id)) {
          this.markInterrupted(run)
        }
        runs.push(run)
      } catch {
        // A directory without a readable journal is not a run.
      }
    }
    return runs
  }

  private markInterrupted(run: RunState): void {
    for (const step of run.steps) {
      if (step.status === 'running') {
        step.status = 'failed'
        step.reason = 'interrupted'
        step.error = 'the plugin worker stopped while this step ran'
        step.endedAt = now()
      }
    }
    run.status = 'interrupted'
    run.note = 'The plugin worker stopped during this run. Resume runs the interrupted step again from its start.'
    this.save(run)
  }

  private documentOf(run: RunState): Obj {
    const known = this.documents.get(run.id)
    if (known) return known
    // The copy taken when the run started, never the file in the workspace: a step must not be
    // able to rewrite the workflow that judges it.
    const text = fs.readFileSync(path.join(this.runDir(run.workspacePath, run.id), 'manifest.yaml'), 'utf8')
    const loaded = loadManifest(text, run.file, this.options())
    if (!loaded.document) {
      throw new RunError(
        'conflict',
        `the manifest of run ${run.id} is no longer runnable: ${[...loaded.report.refused, ...loaded.report.diagnostics.map((d) => d.message)].join('; ')}`
      )
    }
    this.documents.set(run.id, loaded.document)
    return loaded.document
  }

  // ----- starting and steering -----------------------------------------------------------------

  /** Creates a run and starts executing it in the background. Refuses before any step runs. */
  start(workspace: { id: string; path: string }, file: string, text: string, given: JsonObject): RunState {
    const loaded: LoadedManifest = loadManifest(text, file, this.options())
    if (!loaded.document) {
      const reasons = loaded.report.valid
        ? loaded.report.refused
        : loaded.report.diagnostics.filter((d) => d.severity === 'error').map((d) => `${d.path || '/'}: ${d.message}`)
      throw new RunError('invalid_params', `refused, nothing ran: ${reasons.join('; ')}`)
    }
    const spec: Obj = loaded.document.spec
    const { inputs, problems } = checkInputs(spec.inputs ?? [], given)
    if (problems.length > 0) {
      throw new RunError('invalid_params', `refused, nothing ran: inputs: ${problems.join('; ')}`)
    }
    for (const step of spec.workflow as Obj[]) {
      if (!STEP_DIR.test(step.id)) {
        throw new RunError('invalid_params', `refused, nothing ran: step id ${step.id} cannot be used as a directory name`)
      }
    }
    const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14)
    const id = `run-${stamp}-${randomBytes(3).toString('hex')}`
    const root = this.runsRoot(workspace.path)
    fs.mkdirSync(root, { recursive: true })
    const ignore = path.join(root, '.gitignore')
    if (!fs.existsSync(ignore)) {
      // Run journals are local state, not source.
      fs.writeFileSync(ignore, '*\n')
    }
    fs.mkdirSync(path.join(root, id))
    fs.writeFileSync(path.join(root, id, 'manifest.yaml'), text)
    const run: RunState = {
      id,
      file,
      workspaceId: workspace.id,
      workspacePath: workspace.path,
      name: loaded.report.name ?? file,
      ...(loaded.report.version ? { version: loaded.report.version } : {}),
      manifestDigest: loaded.digest,
      status: 'running',
      inputs,
      steps: executionOrder(spec.workflow).map((step) => {
        const type: StepType = step.type ?? 'agent'
        return {
          id: step.id,
          type,
          status: 'pending',
          attempt: 0,
          ...(type === 'agent' ? { orcaAgent: orcaAgentOf(step, spec, this.options().defaultAgent) } : {})
        }
      }),
      warnings: loaded.report.warnings,
      createdAt: now(),
      updatedAt: now()
    }
    this.documents.set(id, loaded.document)
    this.save(run)
    this.advanceInBackground(run)
    return run
  }

  private waiting(workspacePath: string, runId: string, stepId: string, status: StepState['status']): { run: RunState; step: StepState } {
    const run = this.load(workspacePath, runId)
    const step = run.steps.find((entry) => entry.id === stepId)
    if (!step) throw new RunError('invalid_params', `run ${runId} has no step ${stepId}`)
    if (run.status !== 'waiting' || step.status !== status || this.active.has(runId)) {
      // The first decision completes the request; later ones are rejected (AWP 5.8.1, 7.6).
      throw new RunError('conflict', `step ${stepId} is not waiting for this (it is ${step.status})`)
    }
    return { run, step }
  }

  decide(workspacePath: string, runId: string, stepId: string, decision: 'approve' | 'reject'): RunState {
    const { run, step } = this.waiting(workspacePath, runId, stepId, 'waitingForApproval')
    step.decision = decision === 'approve' ? 'approved' : 'rejected'
    step.endedAt = now()
    if (decision === 'approve') {
      step.status = 'succeeded'
    } else {
      step.status = 'failed'
      step.reason = 'rejected'
    }
    run.status = 'running'
    this.save(run)
    this.advanceInBackground(run)
    return run
  }

  /** `answer` is the text a person typed; with an `answerSchema` it must be JSON. `undefined` declines. */
  answer(workspacePath: string, runId: string, stepId: string, answer: string | undefined): RunState {
    const { run, step } = this.waiting(workspacePath, runId, stepId, 'waitingForInput')
    if (answer === undefined) {
      step.status = 'failed'
      step.reason = 'declined'
      step.decision = 'declined'
    } else {
      let value: Json = answer
      if (step.answerSchema !== undefined) {
        try {
          value = JSON.parse(answer)
        } catch {
          throw new RunError('invalid_params', 'the answer must be JSON that matches the answer schema')
        }
        const findings = validateAgainst(value, step.answerSchema, this.documentOf(run).spec.schemas)
        if (findings.length > 0) {
          throw new RunError('invalid_params', `the answer does not match its schema: ${describeFindings(findings)}`)
        }
      }
      step.status = 'succeeded'
      step.outputs = { answer: value }
      step.decision = 'answered'
    }
    step.endedAt = now()
    run.status = 'running'
    this.save(run)
    this.advanceInBackground(run)
    return run
  }

  async cancel(workspacePath: string, runId: string): Promise<RunState> {
    const active = this.active.get(runId)
    if (active) {
      active.abort.abort()
      await active.finished
      return this.load(workspacePath, runId)
    }
    const run = this.load(workspacePath, runId)
    if (run.status !== 'waiting') {
      throw new RunError('conflict', `run ${runId} is ${run.status}; there is nothing to cancel`)
    }
    for (const step of run.steps) {
      if (step.status === 'waitingForApproval' || step.status === 'waitingForInput') {
        step.status = 'cancelled'
        step.endedAt = now()
      }
    }
    run.status = 'cancelled'
    this.save(run)
    return run
  }

  /** Continues a failed, interrupted or cancelled run: its unfinished steps run again from their start. */
  resume(workspacePath: string, runId: string): RunState {
    const run = this.load(workspacePath, runId)
    if (this.active.has(runId) || !['failed', 'interrupted', 'cancelled'].includes(run.status)) {
      throw new RunError('conflict', `run ${runId} is ${run.status}; only a failed, interrupted or cancelled run resumes`)
    }
    this.documentOf(run)
    for (const step of run.steps) {
      if (['failed', 'cancelled', 'skipped'].includes(step.status)) {
        const { id, type, attempt, orcaAgent } = step
        Object.keys(step).forEach((key) => delete (step as Obj)[key])
        Object.assign(step, { id, type, status: 'pending', attempt, ...(orcaAgent ? { orcaAgent } : {}) })
      }
    }
    run.status = 'running'
    delete run.note
    this.save(run)
    this.advanceInBackground(run)
    return run
  }

  /** Resolves once no run is executing. For tests and for an orderly worker stop. */
  async idle(): Promise<void> {
    while (this.active.size > 0) {
      await Promise.all([...this.active.values()].map((entry) => entry.finished))
    }
  }

  // ----- execution -------------------------------------------------------------------------------

  private advanceInBackground(run: RunState): void {
    const abort = new AbortController()
    const finished = this.advance(run, abort.signal)
      .catch((error: unknown) => {
        run.status = 'failed'
        run.note = `internal error: ${(error as Error).message}`
        this.runtime.log(`run ${run.id}: ${(error as Error).stack ?? error}`)
        try {
          this.save(run)
        } catch {
          // The workspace is gone; nothing is left to record into.
        }
      })
      .finally(() => {
        this.active.delete(run.id)
        // Once more, now that the run is no longer active: listeners see its final state.
        this.runtime.changed(run)
      })
    this.active.set(run.id, { abort, finished })
  }

  private async advance(run: RunState, signal: AbortSignal): Promise<void> {
    const spec: Obj = this.documentOf(run).spec
    const byId = new Map<string, Obj>((spec.workflow as Obj[]).map((step) => [step.id, step]))
    for (;;) {
      if (signal.aborted) break
      // A failed step skips everything that depends on it, directly or transitively (AWP 5.6.3).
      let skippedOne = true
      while (skippedOne) {
        skippedOne = false
        for (const state of run.steps) {
          if (state.status !== 'pending') continue
          const blocked = (byId.get(state.id)!.dependsOn ?? []).some((id: string) =>
            ['failed', 'skipped', 'cancelled'].includes(run.steps.find((entry) => entry.id === id)!.status)
          )
          if (blocked) {
            state.status = 'skipped'
            state.reason = 'dependencyFailed'
            skippedOne = true
          }
        }
      }
      const next = run.steps.find(
        (state) =>
          state.status === 'pending' &&
          (byId.get(state.id)!.dependsOn ?? []).every(
            (id: string) => run.steps.find((entry) => entry.id === id)!.status === 'succeeded'
          )
      )
      if (!next) break
      await this.execute(run, next, byId.get(next.id)!, spec, signal)
      if (next.status === 'waitingForApproval' || next.status === 'waitingForInput') {
        // Independent steps could go on here; this plugin runs one step at a time and waits.
        run.status = 'waiting'
        this.save(run)
        return
      }
    }
    if (signal.aborted) {
      run.status = 'cancelled'
    } else if (run.steps.every((state) => state.status === 'succeeded')) {
      run.status = 'succeeded'
    } else {
      run.status = 'failed'
    }
    this.save(run)
    this.runtime.notify(`Workflow ${run.name} ${run.status}`, this.summary(run))
  }

  private summary(run: RunState): string {
    const failed = run.steps.find((state) => state.status === 'failed')
    return failed
      ? `Step ${failed.id} failed${failed.reason ? ` (${failed.reason})` : ''}${failed.error ? `: ${failed.error}` : ''}`
      : `${run.steps.filter((state) => state.status === 'succeeded').length} of ${run.steps.length} steps succeeded`
  }

  private context(run: RunState): ExpressionContext {
    return {
      inputs: run.inputs,
      steps: Object.fromEntries(
        run.steps.filter((state) => state.status === 'succeeded').map((state) => [state.id, state.outputs ?? {}])
      ),
      executionId: run.id
    }
  }

  private async execute(run: RunState, state: StepState, step: Obj, spec: Obj, signal: AbortSignal): Promise<void> {
    state.status = 'running'
    state.attempt += 1
    state.startedAt = now()
    this.save(run)
    try {
      if (state.type === 'approval' || state.type === 'input') {
        this.askPerson(run, state, step)
        return
      }
      const directory = path.join(this.runDir(run.workspacePath, run.id), state.id, `attempt-${state.attempt}`)
      const outputsDir = path.join(directory, 'outputs')
      fs.mkdirSync(outputsDir, { recursive: true })
      if (state.type === 'command') {
        await this.runCommand(run, state, step, spec, directory, outputsDir, signal)
      } else {
        await this.runAgent(run, state, step, spec, outputsDir, signal)
      }
      state.status = 'succeeded'
    } catch (error) {
      if (signal.aborted) {
        state.status = 'cancelled'
        delete state.terminalId
      } else {
        state.status = 'failed'
        state.reason = error instanceof StepFailure ? error.reason : 'error'
        state.error = (error as Error).message
      }
      delete state.outputs
    }
    delete state.agentState
    state.endedAt = now()
    this.save(run)
  }

  private askPerson(run: RunState, state: StepState, step: Obj): void {
    const request: Obj = step[state.type]
    state.message = render(request.message ?? '', this.context(run))
    if (state.type === 'approval') {
      state.status = 'waitingForApproval'
      state.people = request.approvers ?? []
    } else {
      state.status = 'waitingForInput'
      state.people = request.answerers ?? []
      if (request.answerSchema !== undefined) state.answerSchema = request.answerSchema
    }
    this.save(run)
    this.runtime.notify(
      state.type === 'approval' ? `Approval needed: ${run.name}` : `Answer needed: ${run.name}`,
      `Step ${state.id}${state.message ? `: ${state.message}` : ''}`
    )
  }

  private async runCommand(
    run: RunState,
    state: StepState,
    step: Obj,
    spec: Obj,
    directory: string,
    outputsDir: string,
    signal: AbortSignal
  ): Promise<void> {
    if (process.platform === 'win32') {
      throw new StepFailure('unsupported', 'command steps need a POSIX shell; this plugin does not run them on Windows')
    }
    if (!this.options().commandSteps) {
      throw new StepFailure('unsupported', 'command steps are switched off in the plugin\'s settings')
    }
    if (directory.includes("'") || directory.includes('\n')) {
      throw new StepFailure('unsupported', 'the workspace path contains a quote or a line break')
    }
    const context = this.context(run)
    const env: Record<string, string> = {}
    for (const [name, value] of Object.entries((step.env ?? {}) as Record<string, string>)) {
      env[name] = render(value, context)
    }
    Object.assign(env, {
      AWP_OUTPUTS: outputsDir,
      AWP_EXECUTION_ID: run.id,
      AWP_STEP_ID: state.id,
      AWP_ATTEMPT: String(state.attempt)
    })
    const cwd = path.join(run.workspacePath, step.workingDir ?? '.')
    const exitFile = path.join(directory, 'exit')
    // The command text is written to its own file and never interpolated (AWP 5.6.2): values reach
    // it only as environment variables.
    fs.writeFileSync(path.join(directory, 'command.sh'), `${step.command}\n`)
    const script = [
      '#!/bin/sh',
      `# Written by the AWP Workflows plugin: step ${state.id}, attempt ${state.attempt} of ${run.id}.`,
      ...Object.entries(env).map(([name, value]) => `export ${name}=${shellQuote(value)}`),
      `if cd ${shellQuote(cwd)}; then sh ${shellQuote(path.join(directory, 'command.sh'))}; status=$?; else status=1; fi`,
      `echo "$status" > ${shellQuote(`${exitFile}.tmp`)} && mv ${shellQuote(`${exitFile}.tmp`)} ${shellQuote(exitFile)}`,
      'echo "[awp] step exited with status $status"',
      ''
    ].join('\n')
    fs.writeFileSync(path.join(directory, 'run.sh'), script, { mode: 0o700 })
    const { terminalId } = await this.runtime.startCommand({
      workspaceId: run.workspaceId,
      title: `AWP ${state.id}`,
      commandLine: `sh ${shellQuote(path.join(directory, 'run.sh'))}`
    })
    state.terminalId = terminalId
    this.save(run)
    let sinceCheck = 0
    while (!fs.existsSync(exitFile)) {
      if (signal.aborted) {
        await this.runtime.closeTerminal(terminalId).catch(() => {})
        throw new StepFailure('cancelled', 'cancelled')
      }
      await sleep(POLL_MS, signal)
      sinceCheck += POLL_MS
      if (sinceCheck >= TERMINAL_CHECK_MS && !fs.existsSync(exitFile)) {
        sinceCheck = 0
        if (!(await this.runtime.terminalExists(run.workspaceId, terminalId))) {
          delete state.terminalId
          throw new StepFailure('terminalClosed', 'the terminal of the command was closed before the command ended')
        }
      }
    }
    state.exitCode = Number(fs.readFileSync(exitFile, 'utf8').trim())
    if (state.exitCode !== 0) {
      // The terminal stays open so that the person can read what the command printed.
      throw new StepFailure('exitCode', `the command exited with status ${state.exitCode}`)
    }
    const declared: Obj[] = step.outputs ?? []
    const { outputs, invalid } = typeOutputs(readOutputFiles(outputsDir, declared), declared, spec.schemas)
    if (invalid.length > 0) {
      throw new StepFailure('handoffInvalid', describeInvalid(invalid))
    }
    state.outputs = outputs
    await this.runtime.closeTerminal(terminalId).catch(() => {})
    delete state.terminalId
  }

  private async runAgent(
    run: RunState,
    state: StepState,
    step: Obj,
    spec: Obj,
    outputsDir: string,
    signal: AbortSignal
  ): Promise<void> {
    const agent: Obj = (spec.agents as Obj[]).find((entry) => entry.id === step.agent)!
    const declared: Obj[] = step.outputs ?? []
    const task = render(step.task ?? '', this.context(run))
    const prompt = agentPrompt({ run, stepId: state.id, instructions: agent.instructions, task, declared, outputsDir, spec })
    const orcaAgent = orcaAgentOf(step, spec, this.options().defaultAgent)
    state.orcaAgent = orcaAgent
    const { terminalId } = await this.runtime.launchAgent({ workspaceId: run.workspaceId, agent: orcaAgent, prompt })
    state.terminalId = terminalId
    this.save(run)
    const waitForTurn = async (): Promise<void> => {
      const ended = await this.runtime.waitForAgentTurn({
        workspaceId: run.workspaceId,
        terminalId,
        signal,
        onState: (agentState) => {
          if (state.agentState !== agentState) {
            state.agentState = agentState
            this.save(run)
          }
        }
      })
      if (signal.aborted) {
        await this.runtime.closeTerminal(terminalId).catch(() => {})
        throw new StepFailure('cancelled', 'cancelled')
      }
      if (ended === 'closed') {
        delete state.terminalId
        throw new StepFailure('notCompleted', 'the terminal of the agent was closed before its turn ended')
      }
    }
    await waitForTurn()
    let texts = readOutputFiles(outputsDir, declared)
    if (declared.length > 0 && Object.keys(texts).length === 0) {
      throw new StepFailure('notCompleted', 'the agent ended its turn without writing any of the declared outputs')
    }
    let typed = typeOutputs(texts, declared, spec.schemas)
    const mayRetry = typed.invalid.some(
      (entry) => declared.find((output) => output.name === entry.name)?.onInvalid === 'retry'
    )
    if (typed.invalid.length > 0 && mayRetry) {
      // One further turn with the failed keywords and paths, never the values (AWP 5.9).
      try {
        await this.runtime.sendToAgent(terminalId, retryPrompt(typed.invalid, outputsDir))
      } catch (error) {
        // Orca lets a plugin type only into terminals of the workspace in focus.
        throw new StepFailure(
          'handoffInvalid',
          `${describeInvalid(typed.invalid)}. The agent could not be asked for another turn: ${(error as Error).message}`
        )
      }
      await waitForTurn()
      texts = readOutputFiles(outputsDir, declared)
      typed = typeOutputs(texts, declared, spec.schemas)
    }
    if (typed.invalid.length > 0) {
      throw new StepFailure('handoffInvalid', describeInvalid(typed.invalid))
    }
    state.outputs = typed.outputs
    // The agent's terminal stays open: the person may want to read or continue the conversation.
  }
}

/** The prompt of an agent step: instructions, task and how to hand the outputs over. */
export function agentPrompt(request: {
  run: { id: string; name: string }
  stepId: string
  instructions?: string
  task: string
  declared: Obj[]
  outputsDir: string
  spec: Obj
}): string {
  const lines: string[] = []
  if (request.instructions?.trim()) lines.push(request.instructions.trim(), '')
  if (request.task.trim()) lines.push(request.task.trim(), '')
  lines.push(`This is step "${request.stepId}" of the workflow "${request.run.name}" (execution ${request.run.id}), run by the AWP Workflows plugin.`)
  if (request.declared.length === 0) {
    lines.push('The step is finished when your turn ends. Do not end your turn with a question.')
    return lines.join('\n')
  }
  lines.push(
    'The step is finished when your turn ends and its outputs exist as files. Write each output below to its file, write nothing else into that directory, and do not end your turn with a question.',
    `AWP_OUTPUTS=${request.outputsDir}`
  )
  for (const output of request.declared) {
    const what = output.schema
      ? `JSON that matches this JSON Schema: ${JSON.stringify(resolveForPrompt(output.schema, request.spec.schemas))}`
      : 'plain UTF-8 text'
    lines.push(`- ${path.join(request.outputsDir, output.name)}: ${output.description ? `${output.description} ` : ''}(${what})`)
  }
  return lines.join('\n')
}

function resolveForPrompt(schema: Obj, named: Obj | undefined): unknown {
  const reference = typeof schema.$ref === 'string' ? schema.$ref.replace('#/spec/schemas/', '') : undefined
  return reference !== undefined && named && Object.hasOwn(named, reference) ? named[reference] : schema
}

function retryPrompt(invalid: { name: string; findings: SchemaFinding[] }[], outputsDir: string): string {
  // One line: the text is typed into the agent's composer, where a line break could submit early.
  return [
    'Some outputs of this step did not match their schema:',
    ...invalid.map((entry) => `${path.join(outputsDir, entry.name)} (${describeFindings(entry.findings)}).`),
    'Write these files again so that they match, then end your turn.'
  ].join(' ')
}
