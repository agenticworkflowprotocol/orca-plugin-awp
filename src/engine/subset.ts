// The part of AWP v1 this plugin executes on Orca.
//
// `unsupported` names every field of a manifest that the plugin does not implement. A manifest
// with one is refused before anything runs (AWP 3.3, fail closed). `warnings` names what is
// accepted but only partly honoured. The README's "Supported subset" table is written from this
// file; keep the two in step.

type Obj = Record<string, any>

export interface SubsetOptions {
  /** The person switched on "Run command steps in the workspace" in the plugin's settings. */
  commandSteps: boolean
  /** Agent CLI ids Orca knows (`claude`, `codex`, ...). */
  knownAgents: readonly string[]
  defaultAgent: string
}

/** Extension field that picks the Orca agent CLI for an AWP agent or one agent step. */
export const AGENT_EXTENSION = 'x-orca-agent'

// Fields bound to a conformance profile (AWP 3.3) that this plugin does not implement at all.
const PROFILE_FIELDS: Record<string, string> = {
  dataPolicy: 'governance',
  modelPolicy: 'governance',
  approval: 'governance',
  policies: 'governance',
  environments: 'governance',
  audit: 'audit',
  signature: 'security',
  mcpServers: 'mcp',
  httpApis: 'http'
}
const NOT_IMPLEMENTED: Record<string, string> = {
  integrity: 'the manifest digest (AWP 9.1) is not verified',
  provenance: 'provenance (AWP 9.3) is not verified',
  secrets: 'secrets (AWP 7.9) cannot be resolved',
  environment: 'environments (AWP 7.10) are not implemented',
  permissions:
    'permissions (AWP 7.5) cannot be enforced: an agent step is a coding-agent CLI with its own tools, and command steps are not sandboxed',
  actionGroups: 'action groups only matter for permissions, which are not implemented'
}
const STEP_COMMON = ['id', 'type', 'dependsOn', 'outputs', 'extensions']
const STEP_FIELDS: Record<string, string[]> = {
  agent: ['agent', 'task'],
  command: ['command', 'env', 'workingDir'],
  approval: ['approval'],
  input: ['input']
}
const CREDENTIAL_FIELDS = new Set(['token', 'password', 'apiKey', 'secret', 'privateKey'])

function extra(obj: Obj, allowed: string[], path: string, problems: string[]): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      problems.push(`${path}.${key}: not implemented by this plugin`)
    }
  }
}

function specFields(spec: Obj, problems: string[]): void {
  for (const [field, profile] of Object.entries(PROFILE_FIELDS)) {
    if (field in spec) {
      problems.push(
        `spec.${field}: belongs to the ${profile} profile, which this plugin does not implement`
      )
    }
  }
  for (const [field, reason] of Object.entries(NOT_IMPLEMENTED)) {
    if (field in spec) {
      problems.push(`spec.${field}: ${reason}`)
    }
  }
  if (['high', 'critical'].includes(spec.risk?.level)) {
    problems.push(
      'spec.risk.level: high and critical belong to the governance profile, which this plugin does not implement'
    )
  }
  const triggers: Obj[] | undefined = spec.triggers
  if (triggers && !triggers.some((trigger) => trigger.type === 'manual')) {
    problems.push('spec.triggers: no manual trigger; this plugin only starts runs on request')
  }
  ;(spec.inputs ?? []).forEach((declared: Obj, index: number) => {
    if (declared.type === 'artifact') {
      problems.push(`spec.inputs[${index}].type: artifact inputs are not implemented by this plugin`)
    }
  })
  const budget: Obj = spec.budget ?? {}
  for (const key of Object.keys(budget)) {
    if (key === 'extensions') continue
    if (key !== 'resources') {
      problems.push(
        `spec.budget.${key}: not enforced by this plugin (it cannot count an agent CLI's model calls, tokens or cost)`
      )
      continue
    }
    for (const resource of Object.keys(budget.resources ?? {})) {
      if (resource !== 'maxConcurrency' && resource !== 'extensions') {
        problems.push(`spec.budget.resources.${resource}: not enforced by this plugin`)
      }
    }
  }
}

function agents(spec: Obj, options: SubsetOptions, problems: string[]): void {
  ;(spec.agents ?? []).forEach((agent: Obj, index: number) => {
    const path = `spec.agents[${index}]`
    if (!('model' in agent)) {
      problems.push(`${path}: only inline agents are implemented by this plugin (no ref, no protocol)`)
      return
    }
    extra(agent, ['id', 'model', 'instructions', 'extensions'], path, problems)
    extra(agent.model, ['provider', 'name', 'version', 'extensions'], `${path}.model`, problems)
    orcaAgentProblem(agent, path, options, problems)
  })
}

function orcaAgentProblem(holder: Obj, path: string, options: SubsetOptions, problems: string[]): void {
  const chosen = holder.extensions?.[AGENT_EXTENSION]
  if (chosen === undefined) return
  if (typeof chosen !== 'string' || !options.knownAgents.includes(chosen)) {
    problems.push(
      `${path}.extensions.${AGENT_EXTENSION}: ${JSON.stringify(chosen)} is not an agent id of this Orca (${options.knownAgents.join(', ')})`
    )
  }
}

function humanStep(step: Obj, kind: 'approval' | 'input', path: string, problems: string[]): void {
  if (kind === 'approval') {
    extra(step.approval, ['approvers', 'minApprovals', 'message', 'extensions'], `${path}.approval`, problems)
    if ((step.approval.minApprovals ?? 1) !== 1) {
      problems.push(`${path}.approval.minApprovals: only 1 is implemented by this plugin`)
    }
    return
  }
  extra(
    step.input,
    ['message', 'answerSchema', 'answerers', 'classification', 'extensions'],
    `${path}.input`,
    problems
  )
}

function commandStep(step: Obj, path: string, options: SubsetOptions, problems: string[]): void {
  if (!options.commandSteps) {
    problems.push(
      `${path}.type: command steps are switched off. AWP 5.6.2 requires an isolated environment for them and this plugin has none; ` +
        'to run them unsandboxed in the workspace, switch on "Run command steps in the workspace" in the plugin\'s settings'
    )
  }
  const dir = step.workingDir
  if (typeof dir === 'string' && (dir.startsWith('/') || /^[A-Za-z]:/.test(dir) || dir.split(/[\\/]/).includes('..'))) {
    problems.push(`${path}.workingDir: must be a relative path inside the workspace, without ".."`)
  }
}

function step(step: Obj, path: string, options: SubsetOptions, problems: string[]): void {
  const kind: string = step.type ?? 'agent'
  if (!(kind in STEP_FIELDS)) {
    problems.push(`${path}.type: steps of type ${kind} are not implemented by this plugin`)
    return
  }
  extra(step, [...STEP_COMMON, ...STEP_FIELDS[kind]], path, problems)
  if (!(kind in step)) {
    problems.push(`${path}.${kind}: required on a step of type ${kind}`)
    return
  }
  if (kind === 'approval' || kind === 'input') {
    if ('outputs' in step) {
      problems.push(`${path}.outputs: a step of type ${kind} declares no outputs`)
    }
    humanStep(step, kind, path, problems)
  } else if (kind === 'command') {
    commandStep(step, path, options, problems)
  } else {
    orcaAgentProblem(step, path, options, problems)
  }
}

/** Literal credential fields anywhere outside `extensions` (AWP 7.9). */
function credentials(value: unknown, path: string, problems: string[]): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => credentials(item, `${path}[${index}]`, problems))
    return
  }
  if (value === null || typeof value !== 'object') return
  for (const [key, item] of Object.entries(value)) {
    if (key === 'extensions') continue
    if (CREDENTIAL_FIELDS.has(key) && ['string', 'number'].includes(typeof item)) {
      problems.push(`${path}.${key}: literal credential fields are not allowed in a manifest (AWP 7.9)`)
    }
    credentials(item, `${path}.${key}`, problems)
  }
}

/** Expression references the plugin cannot resolve (AWP 3.9). */
function expressions(value: unknown, path: string, problems: string[]): void {
  if (typeof value === 'string') {
    for (const match of value.matchAll(/\$\{\{\s*([^}]*?)\s*\}\}/g)) {
      const reference = match[1]
      if (reference === 'execution.environment' || reference.startsWith('forEach.')) {
        problems.push(`${path}: the expression \${{ ${reference} }} is not implemented by this plugin`)
      }
    }
    return
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => expressions(item, `${path}[${index}]`, problems))
  } else if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (key !== 'extensions') expressions(item, `${path}.${key}`, problems)
    }
  }
}

export function unsupported(spec: Obj, options: SubsetOptions): string[] {
  const problems: string[] = []
  specFields(spec, problems)
  agents(spec, options, problems)
  ;(spec.workflow ?? []).forEach((entry: Obj, index: number) => {
    step(entry, `spec.workflow[${index}]`, options, problems)
  })
  credentials(spec, 'spec', problems)
  expressions(spec.workflow, 'spec.workflow', problems)
  return problems
}

export function warnings(spec: Obj): string[] {
  const steps: Obj[] = spec.workflow ?? []
  const kinds = new Set(steps.map((entry) => entry.type ?? 'agent'))
  const notes: string[] = []
  if (kinds.has('agent')) {
    notes.push(
      'Agent steps run a coding-agent CLI in an Orca terminal of this workspace, with that CLI\'s own tools, model and permission mode. ' +
        'spec.agents[].model is not applied, and an agent without `tools` is not limited to no tools.'
    )
  }
  if (kinds.has('command')) {
    notes.push(
      'Command steps run with `sh` in an Orca terminal of this workspace, as you, without a sandbox. This deviates from AWP 5.6.2.'
    )
  }
  if (kinds.has('approval') || kinds.has('input')) {
    notes.push(
      'approvers and answerers are recorded but not verified: whoever presses the button in the panel decides. ' +
        'This is not a security boundary against an agent that runs as the same user.'
    )
  }
  ;(spec.triggers ?? []).forEach((trigger: Obj, index: number) => {
    if (trigger.type !== 'manual') {
      notes.push(`spec.triggers[${index}]: ${trigger.type} triggers are not registered; runs start only on request`)
    }
  })
  if ((spec.budget?.resources?.maxConcurrency ?? 1) > 1) {
    notes.push('spec.budget.resources.maxConcurrency: steps run one at a time')
  }
  return notes
}
