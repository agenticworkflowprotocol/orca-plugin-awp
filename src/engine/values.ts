// Values that pass between steps: expressions (AWP 3.9), schemas (AWP 5.9), inputs (AWP 5.3).
import Ajv2020 from 'ajv/dist/2020.js'
import type { Json, JsonObject } from './types'

type Obj = Record<string, any>

/** A step failure with the reason AWP names for it. */
export class StepFailure extends Error {
  constructor(
    public reason: string,
    message: string
  ) {
    super(message)
  }
}

export const MAX_OUTPUT_BYTES = 256 * 1024
export const MAX_STEP_OUTPUT_BYTES = 1024 * 1024
const MAX_INSTANCE_DEPTH = 32

export interface ExpressionContext {
  inputs: JsonObject
  /** Outputs of the steps that succeeded so far, by step id. */
  steps: Record<string, JsonObject | undefined>
  executionId: string
}

const EXPRESSION = /\$\{\{\s*([^}]*?)\s*\}\}/g

function resolve(reference: string, context: ExpressionContext): Json | undefined {
  if (reference === 'execution.id') return context.executionId
  const parts = reference.split('.')
  if (parts[0] === 'inputs' && parts.length === 2) {
    return context.inputs[parts[1]]
  }
  if (parts[0] === 'steps' && parts[2] === 'outputs' && parts.length >= 4) {
    const outputs = context.steps[parts[1]]
    if (!outputs || !(parts[3] in outputs)) {
      throw new StepFailure('missingOutput', `\${{ ${reference} }}: the output has no value`)
    }
    let value: Json | undefined = outputs[parts[3]]
    for (const key of parts.slice(4)) {
      if (Array.isArray(value)) {
        value = /^\d+$/.test(key) ? value[Number(key)] : undefined
      } else if (value !== null && typeof value === 'object') {
        value = Object.hasOwn(value, key) ? value[key] : undefined
      } else {
        value = undefined
      }
    }
    return value
  }
  // The validator rejects every other reference; this is a second lock.
  throw new StepFailure('expressionError', `\${{ ${reference} }}: not a reference this plugin resolves`)
}

/** Renders an expression-enabled string. Objects and lists become their JSON text (AWP 5.9). */
export function render(template: string, context: ExpressionContext): string {
  return template.replace(EXPRESSION, (_whole, reference: string) => {
    const value = resolve(reference, context)
    if (value === undefined || value === null) return ''
    return typeof value === 'string' ? value : JSON.stringify(value)
  })
}

function depth(value: unknown, level = 1): number {
  if (value === null || typeof value !== 'object') return level
  if (level > MAX_INSTANCE_DEPTH) return level
  let deepest = level
  for (const item of Array.isArray(value) ? value : Object.values(value)) {
    deepest = Math.max(deepest, depth(item, level + 1))
  }
  return deepest
}

function hasProtoKey(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false
  if (!Array.isArray(value) && Object.hasOwn(value, '__proto__')) return true
  return (Array.isArray(value) ? value : Object.values(value)).some(hasProtoKey)
}

/** Replaces `$ref: '#/spec/schemas/<name>'` by the named schema. The validator rules out recursion. */
function inline(schema: unknown, named: Obj, seen: string[] = []): unknown {
  if (Array.isArray(schema)) return schema.map((item) => inline(item, named, seen))
  if (schema === null || typeof schema !== 'object') return schema
  const object = schema as Obj
  if (typeof object.$ref === 'string') {
    const name = object.$ref.replace('#/spec/schemas/', '')
    if (!object.$ref.startsWith('#/spec/schemas/') || !Object.hasOwn(named, name) || seen.includes(name)) {
      throw new StepFailure('handoffInvalid', `schema reference ${object.$ref} cannot be resolved`)
    }
    return inline(named[name], named, [...seen, name])
  }
  return Object.fromEntries(Object.entries(object).map(([key, value]) => [key, inline(value, named, seen)]))
}

export interface SchemaFinding {
  keyword: string
  instancePath: string
}

/**
 * Validates a JSON value against a schema of the AWP schema subset with JSON Schema 2020-12
 * semantics: no format assertions, no coercion, no defaults (AWP 5.9). Returns the failed keywords
 * and instance paths, never the values.
 */
export function validateAgainst(value: unknown, schema: unknown, namedSchemas: Obj | undefined): SchemaFinding[] {
  if (depth(value) > MAX_INSTANCE_DEPTH) return [{ keyword: 'depth', instancePath: '' }]
  if (hasProtoKey(value)) return [{ keyword: '__proto__', instancePath: '' }]
  const ajv = new Ajv2020({ allErrors: true, strict: false, validateFormats: false })
  const validate = ajv.compile(inline(schema, namedSchemas ?? {}) as object)
  if (validate(value)) return []
  return (validate.errors ?? []).map((error) => ({ keyword: error.keyword, instancePath: error.instancePath }))
}

export function describeFindings(findings: SchemaFinding[]): string {
  return findings.map((finding) => `${finding.keyword} at ${finding.instancePath || '/'}`).join('; ')
}

const INPUT_TYPES: Record<string, (value: unknown) => boolean> = {
  string: (value) => typeof value === 'string',
  integer: (value) => Number.isInteger(value),
  number: (value) => typeof value === 'number' && Number.isFinite(value),
  boolean: (value) => typeof value === 'boolean',
  object: (value) => value !== null && typeof value === 'object' && !Array.isArray(value),
  array: (value) => Array.isArray(value)
}

/** Checks the given inputs against `spec.inputs` and fills in defaults (AWP 5.3). */
export function checkInputs(declared: Obj[], given: JsonObject): { inputs: JsonObject; problems: string[] } {
  const problems: string[] = []
  const inputs: JsonObject = {}
  const names = new Set(declared.map((entry) => entry.name))
  for (const name of Object.keys(given)) {
    if (!names.has(name)) problems.push(`${name}: not an input of this workflow`)
  }
  for (const entry of declared) {
    const name: string = entry.name
    let value: Json | undefined = Object.hasOwn(given, name) ? given[name] : undefined
    if (value === undefined && 'default' in entry) value = entry.default
    if (value === undefined) {
      if (entry.required) problems.push(`${name}: required`)
      continue
    }
    if (!INPUT_TYPES[entry.type]?.(value)) {
      problems.push(`${name}: must be of type ${entry.type}`)
      continue
    }
    if (entry.enum && !entry.enum.some((allowed: Json) => JSON.stringify(allowed) === JSON.stringify(value))) {
      problems.push(`${name}: must be one of ${JSON.stringify(entry.enum)}`)
      continue
    }
    if (entry.pattern && typeof value === 'string') {
      let matches = false
      try {
        // AWP patterns are ECMA-262; the validator has already checked the pattern's form.
        matches = new RegExp(entry.pattern, 'u').test(value)
      } catch {
        problems.push(`${name}: its pattern is not a regular expression this plugin can evaluate`)
        continue
      }
      if (!matches) {
        problems.push(`${name}: does not match the pattern ${entry.pattern}`)
        continue
      }
    }
    inputs[name] = value
  }
  return { inputs, problems }
}
