// Shared shapes of the engine, the worker and the panel. Plain JSON, so they pass through
// `plugin.request` and into the run journal unchanged.

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
export type JsonObject = { [key: string]: Json }

/** Step statuses of AWP v1, section 5.6.3. */
export type StepStatus =
  | 'pending'
  | 'running'
  | 'waitingForApproval'
  | 'waitingForInput'
  | 'succeeded'
  | 'failed'
  | 'skipped'
  | 'cancelled'

export type StepType = 'agent' | 'command' | 'approval' | 'input'

export type RunStatus = 'running' | 'waiting' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted'

export interface Diagnostic {
  severity: 'error' | 'warning' | 'info'
  code: string
  message: string
  path: string
  line?: number
}

export interface PlanStep {
  id: string
  type: StepType
  dependsOn: string[]
  /** Agent steps: the AWP agent id and the Orca agent CLI that runs it. */
  agent?: string
  orcaAgent?: string
  outputs: string[]
}

export interface InputDeclaration {
  name: string
  type: string
  required: boolean
  default?: Json
  description?: string
  enum?: Json[]
  pattern?: string
}

/** What the plugin knows about a manifest file before a run. */
export interface ManifestReport {
  /** Path relative to the workspace root, with forward slashes. */
  file: string
  name?: string
  version?: string
  /** Valid AWP according to @agenticworkflowprotocol/validator. */
  valid: boolean
  /** Valid, and inside the subset this plugin executes. */
  runnable: boolean
  diagnostics: Diagnostic[]
  /** Fields outside the subset; a manifest with one is refused before any step runs. */
  refused: string[]
  /** Accepted, but only partly honoured. */
  warnings: string[]
  plan: PlanStep[]
  inputs: InputDeclaration[]
}

export interface StepState {
  id: string
  type: StepType
  status: StepStatus
  /** Machine-readable cause of `failed` or `skipped`, as far as AWP names one. */
  reason?: string
  error?: string
  attempt: number
  startedAt?: number
  endedAt?: number
  outputs?: JsonObject
  /** The Orca terminal the step ran in, while it exists. */
  terminalId?: string
  orcaAgent?: string
  /** What Orca last reported for the agent of a running agent step. */
  agentState?: string
  /** Approval and input steps: the rendered message, the declared people and the decision. */
  message?: string
  people?: Json
  answerSchema?: Json
  decision?: string
  exitCode?: number
}

export interface RunState {
  id: string
  file: string
  workspaceId: string
  workspacePath: string
  name: string
  version?: string
  /** `sha256:` digest of the manifest text the run was started from. */
  manifestDigest: string
  status: RunStatus
  inputs: JsonObject
  steps: StepState[]
  warnings: string[]
  createdAt: number
  updatedAt: number
  /** Why the run stopped, when a step does not say it. */
  note?: string
}
