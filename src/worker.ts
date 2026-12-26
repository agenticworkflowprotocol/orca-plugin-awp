// The plugin's worker: finds AWP manifests in the focused workspace, validates them and runs
// them through the engine. `npm run build` bundles this file with its npm dependencies into
// dist/worker.mjs, which is what orca-plugin.json names as `main`.
import fs from 'node:fs'
import path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { Engine, RunError } from './engine/engine'
import { loadManifest, MAX_MANIFEST_BYTES } from './engine/manifest'
import type { SubsetOptions } from './engine/subset'
import type { JsonObject, ManifestReport, RunState } from './engine/types'
import { createOrcaRuntime } from './orca-runtime'
import type { Overview, WorkspaceInfo } from './protocol'

/** Agent CLI ids of Orca's host API 1.10 (`agent.resume`). */
export const KNOWN_AGENTS = [
  'claude', 'codebuddy', 'codex', 'qoder', 'qoder-cn', 'qwen-code', 'gemini', 'antigravity', 'opencode',
  'opencode2', 'pi', 'mimo-code', 'droid', 'grok', 'devin', 'omp', 'prime-agent', 'copilot', 'cursor',
  'kimi', 'muse', 'zcode', 'dsh', 'jcode', 'kiro', 'hermes'
] as const

const MANIFEST_SUFFIX = /\.(ya?ml|json)$/i
const NAMED_WORKFLOW = /(^awp|\.workflow)\.(ya?ml|json)$/i
const MAX_MANIFESTS = 50
const STATUS_ITEM = 'awp-status'

function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), { code })
}

/**
 * Manifest files of a workspace, relative to its root: every YAML or JSON file in `.awp/`, and
 * files named `awp.yaml` or `*.workflow.yaml` (also `.yml`, `.json`) in the root and in `workflows/`.
 */
export function findManifests(root: string): string[] {
  const found: string[] = []
  for (const [directory, pattern] of [['.awp', MANIFEST_SUFFIX], ['', NAMED_WORKFLOW], ['workflows', NAMED_WORKFLOW]] as const) {
    let names: string[]
    try {
      names = fs.readdirSync(path.join(root, directory)).sort()
    } catch {
      continue
    }
    for (const name of names) {
      if (!pattern.test(name) || found.length >= MAX_MANIFESTS) continue
      const relative = directory ? `${directory}/${name}` : name
      try {
        if (fs.statSync(path.join(root, relative)).isFile()) found.push(relative)
      } catch {
        // Unreadable entries are not manifests.
      }
    }
  }
  return found
}

/** Reads a manifest by a path relative to the workspace; refuses paths that leave the workspace. */
function readManifest(root: string, file: string): string {
  const real = fs.realpathSync(root)
  let target: string
  try {
    target = fs.realpathSync(path.resolve(real, file))
  } catch {
    return fail('invalid_params', `${file}: no such file in this workspace`)
  }
  if (target !== real && !target.startsWith(real + path.sep)) {
    fail('invalid_params', `${file}: outside this workspace`)
  }
  if (fs.statSync(target).size > MAX_MANIFEST_BYTES) {
    fail('invalid_params', `${file}: larger than ${MAX_MANIFEST_BYTES / 1024} KiB`)
  }
  return fs.readFileSync(target, 'utf8')
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  let options: SubsetOptions = { commandSteps: false, defaultAgent: 'claude', knownAgents: KNOWN_AGENTS }
  async function readSettings(): Promise<void> {
    const settings = await orca.settings.get()
    const agent = settings.defaultAgent
    options = {
      commandSteps: settings.commandSteps === true,
      defaultAgent: typeof agent === 'string' && (KNOWN_AGENTS as readonly string[]).includes(agent) ? agent : 'claude',
      knownAgents: KNOWN_AGENTS
    }
  }
  await readSettings().catch((error: unknown) => orca.log(`settings: ${(error as Error).message}`))
  orca.settings.onDidChange(() => {
    void readSettings().catch(() => {})
  })

  const busy = new Map<string, string>()
  function showStatus(run: RunState): void {
    if (run.status === 'running') busy.set(run.id, `AWP: ${run.name} running`)
    else if (run.status === 'waiting') busy.set(run.id, `AWP: ${run.name} needs you`)
    else busy.delete(run.id)
    const texts = [...busy.values()]
    const waiting = texts.some((text) => text.endsWith('needs you'))
    if (!orca.host.has('statusBar.update')) return
    orca.host
      .call('statusBar.update', {
        id: STATUS_ITEM,
        text: (texts.length === 1 ? texts[0] : texts.length > 1 ? `AWP: ${texts.length} runs` : 'AWP').slice(0, 64),
        tone: waiting ? 'warning' : texts.length > 0 ? 'accent' : 'neutral'
      })
      .catch(() => {})
  }

  const runtime = createOrcaRuntime(orca, (run) => {
    showStatus(run)
    orca.panels.post('awp.changed', { runId: run.id, status: run.status })
  })
  const engine = new Engine(runtime, () => options)
  orca.events.on('agent.status.changed', (payload) => runtime.agentEvent(payload))

  async function workspaceOf(workspaceId: string | undefined): Promise<{ workspace: WorkspaceInfo | null; problem?: string }> {
    const id = workspaceId ?? (await orca.host.call('workspace.readContext', {}))?.workspaceId
    if (!id) return { workspace: null }
    const { workspaces } = await orca.host.call('workspace.list', {})
    const found = workspaces.find((workspace) => workspace.id === id)
    if (!found) return { workspace: null, problem: 'Orca does not list this workspace.' }
    const info = { id: found.id, name: found.name, path: found.path }
    // The worker runs on the desktop machine and reads the run's files itself, so the workspace
    // must be on this machine too (not SSH, not a paired runtime, not inside WSL).
    const remote = (found.hostId !== null && found.hostId !== 'local') || /^(\\\\wsl|\/\/wsl)/i.test(found.path)
    if (remote || !fs.existsSync(found.path)) {
      return { workspace: info, problem: 'This plugin runs workflows only in workspaces on this machine (not SSH, paired or WSL hosts).' }
    }
    return { workspace: info }
  }

  async function usable(workspaceId: string | undefined): Promise<WorkspaceInfo> {
    const { workspace, problem } = await workspaceOf(workspaceId)
    if (!workspace) fail('invalid_params', problem ?? 'No workspace is focused.')
    if (problem) fail('invalid_params', problem)
    return workspace
  }

  function reports(root: string): ManifestReport[] {
    return findManifests(root).map((file) => {
      try {
        return loadManifest(fs.readFileSync(path.join(root, file), 'utf8'), file, options).report
      } catch (error) {
        return {
          file, valid: false, runnable: false, diagnostics: [], refused: [`cannot be read: ${(error as Error).message}`],
          warnings: [], plan: [], inputs: []
        }
      }
    })
  }

  /** Engine errors keep their host error code on the way to the panel. */
  async function steer<T>(action: () => T | Promise<T>): Promise<T> {
    try {
      // A copy: the engine keeps changing the run it returns, and an answer must be plain JSON.
      return structuredClone(await action())
    } catch (error) {
      if (error instanceof RunError) fail(error.code, error.message)
      throw error
    }
  }

  orca.panels.handle('awp.overview', async ({ workspaceId }): Promise<Overview> => {
    await readSettings().catch(() => {})
    const settings = { defaultAgent: options.defaultAgent, commandSteps: options.commandSteps }
    const { workspace, problem } = await workspaceOf(workspaceId)
    if (!workspace || problem) {
      return { workspace, ...(problem ? { problem } : {}), manifests: [], runs: [], settings }
    }
    return { workspace, manifests: reports(workspace.path), runs: engine.list(workspace.path), settings }
  })

  orca.panels.handle('awp.run', async ({ workspaceId, file, inputs }) => {
    await readSettings().catch(() => {})
    const workspace = await usable(workspaceId)
    let given: JsonObject = {}
    if (inputs?.trim()) {
      try {
        given = JSON.parse(inputs)
      } catch {
        fail('invalid_params', 'inputs must be a JSON object')
      }
      if (given === null || typeof given !== 'object' || Array.isArray(given)) {
        fail('invalid_params', 'inputs must be a JSON object')
      }
    }
    const text = readManifest(workspace.path, file)
    return steer(() => engine.start({ id: workspace.id, path: workspace.path }, file.replaceAll('\\', '/'), text, given))
  })

  orca.panels.handle('awp.decide', async ({ workspaceId, runId, stepId, decision }) => {
    if (decision !== 'approve' && decision !== 'reject') fail('invalid_params', 'decision must be approve or reject')
    const workspace = await usable(workspaceId)
    return steer(() => engine.decide(workspace.path, runId, stepId, decision))
  })

  orca.panels.handle('awp.answer', async ({ workspaceId, runId, stepId, answer }) => {
    const workspace = await usable(workspaceId)
    return steer(() => engine.answer(workspace.path, runId, stepId, answer))
  })

  orca.panels.handle('awp.cancel', async ({ workspaceId, runId }) => {
    const workspace = await usable(workspaceId)
    return steer(() => engine.cancel(workspace.path, runId))
  })

  orca.panels.handle('awp.resume', async ({ workspaceId, runId }) => {
    await readSettings().catch(() => {})
    const workspace = await usable(workspaceId)
    return steer(() => engine.resume(workspace.path, runId))
  })

  orca.commands.register('awp.validate', async () => {
    const { workspace, problem } = await workspaceOf(undefined)
    if (!workspace || problem) return problem ?? 'No workspace is focused.'
    const found = reports(workspace.path)
    if (found.length === 0) {
      return `No AWP manifests in ${workspace.name}. Put one in .awp/, or name it *.workflow.yaml.`
    }
    return found
      .map((report) => {
        if (!report.valid) {
          const errors = report.diagnostics.filter((d) => d.severity === 'error')
          return `${report.file}: not valid AWP (${errors.length} error${errors.length === 1 ? '' : 's'}): ${errors.slice(0, 3).map((d) => d.message).join('; ')}`
        }
        return report.runnable
          ? `${report.file}: valid AWP, runnable (${report.plan.length} steps)`
          : `${report.file}: valid AWP, refused by this plugin: ${report.refused.slice(0, 3).join('; ')}`
      })
      .join('\n')
  })

  orca.commands.register('awp.status', async () => {
    const { workspace, problem } = await workspaceOf(undefined)
    if (!workspace || problem) return problem ?? 'No workspace is focused.'
    const runs = engine.list(workspace.path, 5)
    if (runs.length === 0) return `No workflow runs in ${workspace.name}.`
    return runs
      .map((run) => `${run.id} ${run.name}: ${run.status} (${run.steps.map((step) => `${step.id}=${step.status}`).join(', ')})`)
      .join('\n')
  })
}
