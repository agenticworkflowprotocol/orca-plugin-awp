// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
import type { ManifestReport, RunState } from './engine/types'

export interface WorkspaceInfo {
  id: string
  name: string
  path: string
}

export interface Overview {
  /** Null when no workspace is focused, or with `problem` when it cannot be used. */
  workspace: WorkspaceInfo | null
  problem?: string
  manifests: ManifestReport[]
  runs: RunState[]
  settings: { defaultAgent: string; commandSteps: boolean }
}

/** Every request may name a workspace; without one the focused workspace is used. */
type InWorkspace = { workspaceId?: string }

declare module 'orca' {
  interface PluginRequests {
    /** Manifests and runs of a workspace. */
    'awp.overview': { input: InWorkspace; output: Overview }
    /** Starts a run of a manifest file (path relative to the workspace). `inputs` is a JSON object as text. */
    'awp.run': { input: InWorkspace & { file: string; inputs?: string }; output: RunState }
    'awp.decide': {
      input: InWorkspace & { runId: string; stepId: string; decision: 'approve' | 'reject' }
      output: RunState
    }
    /** Without `answer` the request is declined. */
    'awp.answer': { input: InWorkspace & { runId: string; stepId: string; answer?: string }; output: RunState }
    'awp.cancel': { input: InWorkspace & { runId: string }; output: RunState }
    'awp.resume': { input: InWorkspace & { runId: string }; output: RunState }
  }
  interface PluginPanelEvents {
    /** A run changed; the panel asks for the overview again. */
    'awp.changed': { runId: string; status: string }
  }
}
