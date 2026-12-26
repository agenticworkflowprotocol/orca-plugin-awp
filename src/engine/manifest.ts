// Reads one manifest: is it valid AWP, and can this plugin run it?
//
// Validity is decided by the reference validator, @agenticworkflowprotocol/validator, which is
// bundled into the worker (its `browser` build: precompiled schemas, no file or network access).
// This file never re-implements the schema; it only adds the subset check of ./subset.ts.
import { createHash } from 'node:crypto'
import { validateText } from '@agenticworkflowprotocol/validator/browser'
import { parse } from 'yaml'
import { AGENT_EXTENSION, unsupported, warnings, type SubsetOptions } from './subset'
import type { Diagnostic, InputDeclaration, ManifestReport, PlanStep, StepType } from './types'

export const API_VERSION = 'awp.agenticworkflowprotocol.org/v1'
/** Larger files are not read: a manifest is a few kilobytes. */
export const MAX_MANIFEST_BYTES = 512 * 1024

type Obj = Record<string, any>

export interface LoadedManifest {
  report: ManifestReport
  /** The parsed document; present only when the manifest is runnable. */
  document?: Obj
  digest: string
}

export function manifestDigest(text: string): string {
  return `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`
}

/** Steps in the order the engine runs them: dependencies first, manifest order among ready steps. */
export function executionOrder(steps: Obj[]): Obj[] {
  const done = new Set<string>()
  const order: Obj[] = []
  const remaining = [...steps]
  while (remaining.length > 0) {
    const index = remaining.findIndex((step) => (step.dependsOn ?? []).every((id: string) => done.has(id)))
    if (index === -1) {
      throw new Error('the steps contain a cycle or depend on a step that does not exist')
    }
    const [next] = remaining.splice(index, 1)
    done.add(next.id)
    order.push(next)
  }
  return order
}

export function orcaAgentOf(step: Obj, spec: Obj, defaultAgent: string): string {
  const agent = (spec.agents ?? []).find((entry: Obj) => entry.id === step.agent)
  return step.extensions?.[AGENT_EXTENSION] ?? agent?.extensions?.[AGENT_EXTENSION] ?? defaultAgent
}

function plan(spec: Obj, options: SubsetOptions): PlanStep[] {
  return executionOrder(spec.workflow).map((step) => {
    const type: StepType = step.type ?? 'agent'
    return {
      id: step.id,
      type,
      dependsOn: step.dependsOn ?? [],
      ...(type === 'agent'
        ? { agent: step.agent, orcaAgent: orcaAgentOf(step, spec, options.defaultAgent) }
        : {}),
      outputs: type === 'input' ? ['answer'] : (step.outputs ?? []).map((output: Obj) => output.name)
    }
  })
}

function inputs(spec: Obj): InputDeclaration[] {
  return (spec.inputs ?? []).map((declared: Obj) => ({
    name: declared.name,
    type: declared.type,
    required: declared.required === true,
    ...('default' in declared ? { default: declared.default } : {}),
    ...(declared.description ? { description: declared.description } : {}),
    ...(declared.enum ? { enum: declared.enum } : {}),
    ...(declared.pattern ? { pattern: declared.pattern } : {})
  }))
}

export function loadManifest(text: string, file: string, options: SubsetOptions): LoadedManifest {
  const digest = manifestDigest(text)
  const report: ManifestReport = {
    file,
    valid: false,
    runnable: false,
    diagnostics: [],
    refused: [],
    warnings: [],
    plan: [],
    inputs: []
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_MANIFEST_BYTES) {
    report.refused.push(`the file is larger than ${MAX_MANIFEST_BYTES / 1024} KiB`)
    return { report, digest }
  }
  const result = validateText(text, { file })
  for (const document of result.documents) {
    for (const found of document.diagnostics) {
      const diagnostic: Diagnostic = {
        severity: found.severity,
        code: found.code,
        message: found.message,
        path: found.path
      }
      if (found.source?.line !== undefined) diagnostic.line = found.source.line
      report.diagnostics.push(diagnostic)
    }
  }
  if (result.documents.length !== 1) {
    report.refused.push(
      `the file holds ${result.documents.length} documents; this plugin runs a file with exactly one Workflow`
    )
    return { report, digest }
  }
  const [only] = result.documents
  if (only.name !== undefined) report.name = only.name
  if (only.version !== undefined) report.version = only.version
  report.valid = only.valid
  if (!only.valid) {
    return { report, digest }
  }
  // The validator accepted the text, so it parses; `uniqueKeys` and the core schema are its rules.
  const document = parse(text) as Obj
  if (document?.kind !== 'Workflow') {
    report.refused.push(`kind ${String(document?.kind)}: this plugin runs manifests of kind Workflow only`)
    return { report, digest }
  }
  if (document.apiVersion !== API_VERSION) {
    report.refused.push(
      `apiVersion ${String(document.apiVersion)}: this plugin runs ${API_VERSION} only (the validator can migrate older manifests)`
    )
    return { report, digest }
  }
  report.refused = unsupported(document.spec, options)
  report.warnings = warnings(document.spec)
  report.inputs = inputs(document.spec)
  try {
    report.plan = plan(document.spec, options)
  } catch (error) {
    report.refused.push((error as Error).message)
  }
  report.runnable = report.refused.length === 0
  return report.runnable ? { report, document, digest } : { report, digest }
}
