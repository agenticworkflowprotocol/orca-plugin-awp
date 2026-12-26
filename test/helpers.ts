// A fake host for the engine: command steps really run with `sh` in a child process, agents are
// functions that write output files, and nothing touches Orca.
import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Engine, type Runtime } from '../src/engine/engine'
import type { SubsetOptions } from '../src/engine/subset'
import type { RunState } from '../src/engine/types'

export const ROOT = process.env.AWP_PLUGIN_ROOT ?? process.cwd()
export const KNOWN = ['claude', 'codex']

export function options(overrides: Partial<SubsetOptions> = {}): SubsetOptions {
  return { commandSteps: true, defaultAgent: 'claude', knownAgents: KNOWN, ...overrides }
}

/** What a fake agent does with its prompt: write files into `outputsDir`, or `'close'` its terminal. */
export type AgentScript = (turn: { prompt: string; outputsDir: string; turn: number; agent: string }) => void | 'close' | 'hang'

export interface Fake {
  runtime: Runtime
  engine: Engine
  workspace: { id: string; path: string }
  prompts: { agent: string; prompt: string }[]
  followUps: string[]
  notifications: string[]
  commandLines: string[]
  agent: AgentScript
  /** Makes `sendToAgent` fail, as Orca does for a terminal outside the focused workspace. */
  refuseFollowUp: boolean
  terminalGone: boolean
  start(file: string, text: string, inputs?: Record<string, unknown>): Promise<RunState>
  reload(runId: string): RunState
  cleanup(): void
}

export function fake(overrides: Partial<SubsetOptions> = {}): Fake {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'awp-plugin-test-'))
  const children = new Map<string, ChildProcess>()
  const pending = new Map<string, { prompt: string; agent: string; turn: number }>()
  const hung = new Map<string, () => void>()
  let counter = 0
  const self = {
    workspace: { id: 'ws-1', path: directory },
    prompts: [],
    followUps: [],
    notifications: [],
    commandLines: [],
    agent: () => {},
    refuseFollowUp: false,
    terminalGone: false
  } as unknown as Fake
  const outputsOf = (prompt: string): string => /AWP_OUTPUTS=(\S+)/.exec(prompt)?.[1] ?? ''
  const lastOutputs = new Map<string, string>()
  self.runtime = {
    async launchAgent({ agent, prompt }) {
      const terminalId = `agent-${++counter}`
      self.prompts.push({ agent, prompt })
      pending.set(terminalId, { prompt, agent, turn: 1 })
      lastOutputs.set(terminalId, outputsOf(prompt))
      return { terminalId }
    },
    async sendToAgent(terminalId, text) {
      if (self.refuseFollowUp) throw new Error('terminal is outside the active worktree')
      self.followUps.push(text)
      pending.set(terminalId, { prompt: text, agent: 'follow-up', turn: 2 })
    },
    async waitForAgentTurn({ terminalId, signal, onState }) {
      const turn = pending.get(terminalId)!
      onState('working')
      const result = self.agent({ ...turn, outputsDir: lastOutputs.get(terminalId)! })
      if (result === 'close') return 'closed'
      if (result === 'hang') {
        await new Promise<void>((resolve) => {
          hung.set(terminalId, resolve)
          signal.addEventListener('abort', () => resolve(), { once: true })
        })
      }
      onState('done')
      return 'done'
    },
    async startCommand({ commandLine }) {
      const terminalId = `command-${++counter}`
      self.commandLines.push(commandLine)
      children.set(terminalId, spawn('sh', ['-c', commandLine], { stdio: 'ignore', detached: true }))
      return { terminalId }
    },
    async terminalExists() {
      return !self.terminalGone
    },
    async closeTerminal(terminalId) {
      const child = children.get(terminalId)
      if (child?.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {
          // Already gone.
        }
      }
    },
    notify(title) {
      self.notifications.push(title)
    },
    changed() {},
    log() {}
  }
  let current = options(overrides)
  self.engine = new Engine(self.runtime, () => current)
  self.start = async (file, text, inputs = {}) => {
    const run = self.engine.start(self.workspace, file, text, inputs as never)
    await self.engine.idle()
    return self.reload(run.id)
  }
  self.reload = (runId) => JSON.parse(fs.readFileSync(path.join(directory, '.awp', 'runs', runId, 'run.json'), 'utf8'))
  self.cleanup = () => {
    for (const terminalId of children.keys()) void self.runtime.closeTerminal(terminalId)
    fs.rmSync(directory, { recursive: true, force: true })
  }
  Object.defineProperty(self, 'options', { set: (value: Partial<SubsetOptions>) => (current = options(value)) })
  return self
}

type Obj = Record<string, any>

/** A minimal valid Workflow; `change` edits its spec before it is serialized (JSON is YAML). */
export function manifest(change: (spec: Obj, document: Obj) => void = () => {}): string {
  const document: Obj = {
    apiVersion: 'awp.agenticworkflowprotocol.org/v1',
    kind: 'Workflow',
    metadata: { name: 'test-workflow' },
    spec: {
      version: '0.1.0',
      owner: { team: 'platform-team' },
      classification: 'internal',
      agents: [{ id: 'worker', model: { provider: 'example-provider', name: 'example-model' }, instructions: 'Be brief.' }],
      workflow: [{ id: 'work', agent: 'worker', task: 'Do the work.', outputs: [{ name: 'result' }] }]
    }
  }
  change(document.spec, document)
  return JSON.stringify(document, null, 2)
}

export function example(name: string): string {
  return fs.readFileSync(path.join(ROOT, 'examples', name), 'utf8')
}

export function step(run: RunState, id: string) {
  const found = run.steps.find((entry) => entry.id === id)
  if (!found) throw new Error(`no step ${id}`)
  return found
}
