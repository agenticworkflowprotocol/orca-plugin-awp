// The sidebar panel: the workflows of the focused workspace, their validation result, and their
// runs. No build step: Orca strips the types and compiles the JSX when the panel loads. All the
// work happens in the worker (src/worker.ts); this file only asks and draws.
import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  Code,
  Collapsible,
  EmptyState,
  Heading,
  IconButton,
  on,
  plugin,
  read,
  RelativeTime,
  Row,
  set,
  Stack,
  Text,
  Textarea,
  update,
  type PanelContext
} from 'orca'
import type { ManifestReport, RunState, StepState } from './engine/types'
import type { Overview } from './protocol'

type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

const overview = atom<Overview | null>(null)
const failure = atom<string | null>(null)
/** Inputs typed per manifest file, and answers typed per waiting step. */
const inputTexts = atom<Record<string, string>>({})
const answerTexts = atom<Record<string, string>>({})

let latest = 0
async function refresh(): Promise<void> {
  const current = ++latest
  try {
    const answer = await plugin.request('awp.overview', {})
    if (current === latest) set(overview, answer)
  } catch (error) {
    if (current === latest) set(failure, (error as Error).message)
  }
}

async function act(request: () => Promise<unknown>): Promise<void> {
  set(failure, null)
  try {
    await request()
  } catch (error) {
    set(failure, (error as Error).message)
  }
  await refresh()
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('awp.changed', () => void refresh()),
    on('workspace.changed', () => void refresh())
  )
  void refresh()
}

/** A JSON object with the declared defaults, as the starting text of the inputs field. */
function defaultInputs(report: ManifestReport): string {
  const values: Record<string, unknown> = {}
  for (const input of report.inputs) {
    values[input.name] = 'default' in input ? input.default : input.type === 'string' ? '' : null
  }
  return JSON.stringify(values, null, 2)
}

function ManifestCard({ report }: { report: ManifestReport }) {
  const errors = report.diagnostics.filter((diagnostic) => diagnostic.severity === 'error')
  const typed = read(inputTexts)[report.file]
  const inputs = typed ?? defaultInputs(report)
  return (
    <Card title={report.name ? `${report.name}${report.version ? ` ${report.version}` : ''}` : report.file} description={report.file}>
      <Stack gap="sm">
        <Row gap="xs" wrap>
          <Badge tone={report.valid ? 'success' : 'danger'}>{report.valid ? 'valid AWP' : 'not valid AWP'}</Badge>
          {report.valid ? (
            <Badge tone={report.runnable ? 'success' : 'warning'}>{report.runnable ? 'runnable here' : 'refused by this plugin'}</Badge>
          ) : null}
        </Row>
        {errors.slice(0, 5).map((diagnostic) => (
          <Text size="xs" tone="danger">
            {diagnostic.line !== undefined ? `line ${diagnostic.line}: ` : ''}
            {diagnostic.message}
          </Text>
        ))}
        {errors.length > 5 ? <Text size="xs" muted>{`and ${errors.length - 5} more errors`}</Text> : null}
        {report.refused.map((reason) => (
          <Text size="xs" tone="warning">
            {reason}
          </Text>
        ))}
        {report.plan.length > 0 ? (
          <Collapsible title={`${report.plan.length} steps`} defaultOpen={report.runnable}>
            <Stack gap="xs">
              {report.plan.map((step, index) => (
                <Text size="xs">
                  {`${index + 1}. ${step.id} · ${step.type}${step.orcaAgent ? ` (${step.orcaAgent})` : ''}${step.dependsOn.length > 0 ? ` · after ${step.dependsOn.join(', ')}` : ''}`}
                </Text>
              ))}
            </Stack>
          </Collapsible>
        ) : null}
        {report.warnings.length > 0 ? (
          <Collapsible title={report.warnings.length === 1 ? '1 limit of this plugin applies' : `${report.warnings.length} limits of this plugin apply`}>
            <Stack gap="xs">
              {report.warnings.map((warning) => (
                <Text size="xs" muted>
                  {warning}
                </Text>
              ))}
            </Stack>
          </Collapsible>
        ) : null}
        {report.runnable && report.inputs.length > 0 ? (
          <Textarea
            label="Inputs (JSON object)"
            rows={Math.min(8, report.inputs.length + 2)}
            value={inputs}
            onChange={(value) => update(inputTexts, (previous) => ({ ...previous, [report.file]: value }))}
          />
        ) : null}
        <Row>
          <Button
            icon="play"
            size="sm"
            disabled={!report.runnable}
            onPress={() => act(() => plugin.request('awp.run', { file: report.file, inputs: report.inputs.length > 0 ? inputs : '' }))}
          >
            Run
          </Button>
        </Row>
      </Stack>
    </Card>
  )
}

const STEP_TONE: Record<string, Tone> = {
  succeeded: 'success',
  failed: 'danger',
  running: 'accent',
  waitingForApproval: 'warning',
  waitingForInput: 'warning',
  skipped: 'neutral',
  cancelled: 'neutral',
  pending: 'neutral'
}
const RUN_TONE: Record<string, Tone> = {
  succeeded: 'success',
  failed: 'danger',
  running: 'accent',
  waiting: 'warning',
  interrupted: 'danger',
  cancelled: 'neutral'
}

function people(step: StepState): string {
  const entries = Array.isArray(step.people) ? step.people : []
  const names = entries.map((entry) => {
    const person = entry as { role?: string; user?: string }
    return person.role ? `role ${person.role}` : `user ${person.user ?? '?'}`
  })
  return names.length > 0 ? `Declared: ${names.join(', ')} (recorded, not verified)` : ''
}

function StepRow({ run, step }: { run: RunState; step: StepState }) {
  const key = `${run.id}/${step.id}`
  const answer = read(answerTexts)[key] ?? ''
  const detail = [
    step.type,
    step.orcaAgent,
    step.agentState ? `agent ${step.agentState}` : '',
    step.reason,
    step.exitCode !== undefined && step.exitCode !== 0 ? `exit ${step.exitCode}` : ''
  ].filter(Boolean)
  return (
    <Stack gap="xs">
      <Row gap="xs" justify="between">
        <Text size="sm" weight="medium">
          {step.id}
        </Text>
        <Badge tone={STEP_TONE[step.status] ?? 'neutral'}>{step.status}</Badge>
      </Row>
      <Text size="xs" muted>
        {detail.join(' · ')}
      </Text>
      {step.error ? (
        <Text size="xs" tone="danger">
          {step.error}
        </Text>
      ) : null}
      {step.status === 'waitingForApproval' || step.status === 'waitingForInput' ? (
        <Callout tone="warning" title={step.status === 'waitingForApproval' ? 'Approval needed' : 'Answer needed'}>
          <Stack gap="sm">
            {step.message ? <Text size="sm">{step.message}</Text> : null}
            {people(step) ? (
              <Text size="xs" muted>
                {people(step)}
              </Text>
            ) : null}
            {step.status === 'waitingForApproval' ? (
              <Row gap="xs">
                <Button size="sm" icon="check" onPress={() => act(() => plugin.request('awp.decide', { runId: run.id, stepId: step.id, decision: 'approve' }))}>
                  Approve
                </Button>
                <Button size="sm" variant="outline" tone="danger" onPress={() => act(() => plugin.request('awp.decide', { runId: run.id, stepId: step.id, decision: 'reject' }))}>
                  Reject
                </Button>
              </Row>
            ) : (
              <Stack gap="xs">
                <Textarea
                  label={step.answerSchema !== undefined ? 'Answer (JSON matching the schema)' : 'Answer'}
                  rows={3}
                  value={answer}
                  onChange={(value) => update(answerTexts, (previous) => ({ ...previous, [key]: value }))}
                />
                {step.answerSchema !== undefined ? <Code block>{JSON.stringify(step.answerSchema)}</Code> : null}
                <Row gap="xs">
                  <Button size="sm" icon="check" disabled={answer.trim() === ''} onPress={() => act(() => plugin.request('awp.answer', { runId: run.id, stepId: step.id, answer }))}>
                    Answer
                  </Button>
                  <Button size="sm" variant="outline" tone="danger" onPress={() => act(() => plugin.request('awp.answer', { runId: run.id, stepId: step.id }))}>
                    Decline
                  </Button>
                </Row>
              </Stack>
            )}
          </Stack>
        </Callout>
      ) : null}
    </Stack>
  )
}

function RunCard({ run }: { run: RunState }) {
  const canCancel = run.status === 'running' || run.status === 'waiting'
  const canResume = ['failed', 'interrupted', 'cancelled'].includes(run.status)
  return (
    <Card title={run.name} description={`${run.id} · ${run.file}`}>
      <Stack gap="sm">
        <Row gap="xs" justify="between">
          <Badge tone={RUN_TONE[run.status] ?? 'neutral'}>{run.status}</Badge>
          <RelativeTime at={run.updatedAt} muted />
        </Row>
        {run.note ? (
          <Text size="xs" tone="warning">
            {run.note}
          </Text>
        ) : null}
        {run.steps.map((step) => (
          <StepRow run={run} step={step} />
        ))}
        {canCancel || canResume ? (
          <Row gap="xs">
            {canCancel ? (
              <Button size="sm" variant="outline" icon="stop" onPress={() => act(() => plugin.request('awp.cancel', { runId: run.id }))}>
                Cancel
              </Button>
            ) : null}
            {canResume ? (
              <Button size="sm" variant="outline" icon="refresh" tooltip="Runs the unfinished steps again from their start" onPress={() => act(() => plugin.request('awp.resume', { runId: run.id }))}>
                Resume
              </Button>
            ) : null}
          </Row>
        ) : null}
      </Stack>
    </Card>
  )
}

export default function Panel() {
  const data = read(overview)
  const error = read(failure)
  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading>AWP Workflows</Heading>
        <IconButton icon="refresh" label="Refresh" variant="ghost" onPress={() => refresh()} />
      </Row>
      {error ? (
        <Callout tone="danger" title="Not done">
          <Text size="sm">{error}</Text>
        </Callout>
      ) : null}
      {data === null ? (
        <Text muted>Loading…</Text>
      ) : data.workspace === null ? (
        <EmptyState icon="layers" title="No workspace" description={data.problem ?? 'Open a workspace to see its AWP workflows.'} />
      ) : data.problem ? (
        <Callout tone="warning" title={data.workspace.name}>
          <Text size="sm">{data.problem}</Text>
        </Callout>
      ) : (
        <Stack gap="md">
          <Text size="xs" muted>
            {`${data.workspace.name} · agent steps use ${data.settings.defaultAgent} · command steps ${data.settings.commandSteps ? 'run unsandboxed in the workspace' : 'are refused'}`}
          </Text>
          {data.manifests.length === 0 ? (
            <EmptyState
              icon="file-text"
              title="No AWP workflows here"
              description="Put a manifest into .awp/, or name it awp.yaml or *.workflow.yaml in the workspace root or in workflows/."
            />
          ) : (
            data.manifests.map((report) => <ManifestCard report={report} />)
          )}
          {data.runs.length > 0 ? <Heading level={3}>Runs</Heading> : null}
          {data.runs.map((run) => (
            <RunCard run={run} />
          ))}
        </Stack>
      )}
    </Stack>
  )
}
