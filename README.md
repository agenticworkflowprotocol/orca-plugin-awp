# AWP Workflows for Orca

An [Orca](https://github.com/stablyai/orca) plugin that reads
[Agentic Workflow Protocol](https://agenticworkflowprotocol.org) (AWP) `v1` workflow files in a
workspace, checks them with the reference validator, and runs a stated subset of them: agent steps
in Orca terminals, command steps, approvals and questions to a person, one step at a time, with a
journal on disk.

It is a community plugin. It is not part of Orca and not made by Orca's maintainers.

**Status: 0.1.0, experimental.** It claims no AWP conformance level. Read
[What it does not do](#what-it-does-not-do) before you rely on it.

<img src="docs/panel.png" alt="The plugin's panel in Orca: a run that waits for an approval" width="340">

## What you get

- A panel **AWP Workflows** in the right sidebar. It lists the AWP files of the focused workspace,
  says for each one whether it is valid AWP and whether this plugin can run it, and shows the plan.
- **Run** starts a run. Agent steps open an agent terminal in the workspace through Orca, so you
  see the agent work and can type into it. Approval and input steps wait in the panel.
- Every run keeps a journal in `<workspace>/.awp/runs/<run id>/`: `run.json`, a copy of the
  manifest as it was at the start, and per step the prompt, the script and the output files.
- Commands **AWP: Validate workflows in this workspace** and **AWP: Show workflow runs of this
  workspace**, a status bar item, and a notification when a run waits for you or ends.

A manifest is found when it is `.awp/*.yaml|yml|json`, or named `awp.yaml` or
`*.workflow.yaml|yml|json` in the workspace root or in `workflows/`.

## Install

Orca 1.4.323 or later, desktop app (the headless `orca serve` has no plugin service).

```sh
orca plugin install agenticworkflowprotocol/orca-plugin-awp
```

Orca shows what the plugin asks for before it enables it:

| Capability | Why |
| --- | --- |
| `workspace:read` | Find the focused workspace and its folder. |
| `agent:launch` | Start the agent CLI for an agent step. |
| `agent:read` | See when the agent's turn has ended. |
| `terminal:send` | Open the terminal for a command step; ask an agent for one more turn. |
| `notifications:show` | Tell you that a run waits for you or has ended. |
| `settings:own` | Read the two settings below. |

The plugin runs as a **trusted worker**: a Node process with your user's rights. It reads the
manifest files and reads and writes `.awp/runs/` in the workspace. It makes no network request and
sends no telemetry.

Settings:

| Setting | Default | Meaning |
| --- | --- | --- |
| Agent for agent steps | `claude` | The Orca agent id that runs an agent step. |
| Run command steps in the workspace | off | See [Command steps](#command-steps). |

## Try it

Copy a file from [`examples/`](examples) into `.awp/` of a repository you have open in Orca.

- [`release-gate.workflow.yaml`](examples/release-gate.workflow.yaml): a question with an answer
  schema, then an approval. Runs with the default settings and starts no agent.
- [`count-todos.workflow.yaml`](examples/count-todos.workflow.yaml): two command steps and a typed
  output. Needs command steps switched on.
- [`change-pipeline.workflow.yaml`](examples/change-pipeline.workflow.yaml): an agent implements, a
  command runs the tests, a second agent reviews and returns a typed verdict, a person approves.
  Needs command steps switched on and the `claude` and `codex` CLIs set up in Orca.

## Supported subset

The manifest is first checked by the reference validator
[`@agenticworkflowprotocol/validator`](https://www.npmjs.com/package/@agenticworkflowprotocol/validator)
1.0.1 (schema and semantic rules; the plugin does not have its own copy of the schema). An invalid
manifest never runs. A valid manifest that uses anything outside the subset below is **refused
before anything runs**, with the path of each field (AWP 3.3, fail closed). Nothing is silently
ignored except the items under [Accepted, not enforced](#accepted-not-enforced).

| Area | Runs | Refused |
| --- | --- | --- |
| Document | One `Workflow` document, `apiVersion: awp.agenticworkflowprotocol.org/v1`, up to 1 MiB | Other kinds and versions, several documents in one file |
| Steps | `agent`, `command` (if switched on), `approval`, `input`; `dependsOn`; `outputs` | `tool` and `workflow` steps; `when`, `forEach`, `retries`, `timeout`, step `budget`, `image` |
| Order | Sequential, in declaration order among the steps that are ready | — (`maxConcurrency` above 1 is accepted; steps still run one at a time) |
| Failure | A failed step skips all steps that depend on it (`dependencyFailed`); the others still run | — |
| Agents | Inline agents with `id`, `model`, `instructions` | `ref` and `protocol` agents; `tools`, `humanInput` and every other agent field |
| Inputs | `string`, `integer`, `number`, `boolean`, `array`, `object` with `required`, `default`, `enum`, `pattern` | `artifact` inputs |
| Outputs | Text, or JSON checked against `schema` (JSON Schema 2020-12, `$ref` to `spec.schemas`); `onInvalid: retry` | Outputs over 256 KiB, more than 1 MiB per step, symbolic links |
| Expressions | `${{ inputs.x }}`, `${{ steps.id.outputs.name }}` with field access, `${{ execution.id }}` | `${{ execution.environment }}`, `${{ forEach.* }}` |
| Approval | `approvers`, `message`, `minApprovals: 1` | `minApprovals` above 1, `timeout`, `onTimeout`, and other approval fields |
| Input step | `message`, `answerSchema`, `answerers`, `classification` | `timeout` and other fields |
| Triggers | `manual` (a person presses Run) | Manifests whose triggers do not include `manual` |
| Governance and security | — | `permissions`, `actionGroups`, `secrets`, `environment`, `integrity`, `provenance`, `dataPolicy`, `modelPolicy`, `approval`, `policies`, `environments`, `audit`, `signature`, `mcpServers`, `httpApis`, `risk.level` `high`/`critical`, any `budget` except `resources.maxConcurrency`, literal credential fields |

The rules are in [`src/engine/subset.ts`](src/engine/subset.ts).

### Accepted, not enforced

These fields do not make the plugin refuse a manifest, and it does nothing with them beyond what is
said here:

- `classification` (workflow, inputs, input steps), `owner`, `description`, `risk.level` `low` and
  `medium`, labels and annotations: read by the validator, not acted on.
- `agents[].model`: not applied (see below).
- `budget.resources.maxConcurrency`: steps run one at a time whatever it says.
- Triggers other than `manual`, when a `manual` trigger is also present: not registered.
- `approvers` and `answerers`: shown and recorded, not verified.

The panel lists the ones that apply to a manifest under "limits of this plugin".

Note: the validator warns `lint.permissions-absent` for a workflow without `spec.permissions`, and
this plugin refuses a workflow with it, because it cannot enforce permissions. So every runnable
manifest carries that warning.

### Agent steps

An agent step starts the agent CLI through Orca (`agent.launch`) in a terminal of the workspace.
The CLI is chosen by the extension field `x-orca-agent` on the step, else on the agent, else by the
setting:

```yaml
agents:
  - id: reviewer
    model: { provider: openai, name: gpt-5 }
    extensions:
      x-orca-agent: codex
```

The prompt is the agent's `instructions`, the rendered `task`, and where to write each declared
output: one file per output in a folder named in the prompt. The step is complete when Orca reports
that the agent's turn has ended. Then the plugin reads the files.

- No declared output written, or the terminal closed: the step fails with `notCompleted`.
- A typed output that is not valid: with `onInvalid: retry` the agent gets one more turn in the same
  terminal. The follow-up names only keywords and paths of the findings, no values. Still invalid:
  `handoffInvalid`.

AWP recommends a `complete_step` tool for this. Orca gives a plugin no way to offer a tool to an
agent CLI, so this plugin uses files; AWP allows a runtime to document another completion format.

What an agent step does **not** honour:

- `model` is not applied. The CLI uses its own model and account.
- The CLI keeps its own tools and permission mode. An agent without `tools` is not limited to no
  tools, and the `task` is not kept apart from the instructions as untrusted data beyond the
  prompt's wording.
- Turn detection relies on the agent status Orca gets from the CLI (hooks or terminal title). A CLI
  for which Orca reports no status never completes its step; cancel the run.

### Command steps

AWP requires an isolated environment for command steps (5.6.2). **This plugin has none.** So they
are off by default and a manifest with one is refused. If you switch them on, a command step runs
with `sh` in an Orca terminal of the workspace, as you, with your environment, network and files.
That deviates from AWP; only switch it on for manifests you would run by hand.

What is kept from the protocol: the `command` text is never expression-rendered; values reach it
only through `env`; outputs are files in `$AWP_OUTPUTS`; `AWP_EXECUTION_ID`, `AWP_STEP_ID` and
`AWP_ATTEMPT` are set; a non-zero exit code fails the step (`exitCode`).

### Approvals and questions

`approvers` and `answerers` are shown and recorded, not verified. Whoever presses the button in the
panel decides. The first decision counts. **This is not a security boundary:** an agent that runs
as the same user can change the journal or call the worker.

### Runs

- **Cancel** stops the running step, closes its terminal (an agent's terminal too) and ends the run
  as `cancelled`. After a step has ended normally, an agent's terminal stays open so you can read it.
- **Resume** continues a failed, cancelled or interrupted run: failed, cancelled and skipped steps
  run again from their start, succeeded steps keep their outputs. A step that had side effects
  repeats them.
- If Orca or the plugin worker stops during a run, the run is shown as `interrupted`. Waiting
  approvals and questions survive a restart.
- A run uses the manifest copy taken at its start, not the file as it is later.

## What it does not do

- No AWP conformance claim: not `core`, and none of the profiles. The conformance tests of the
  specification were not run against it.
- No sandbox, no permission enforcement, no budgets, no secrets, no audit log, no signatures, no
  MCP or HTTP tool governance. Manifests that ask for these are refused.
- No parallel steps, no conditions, no loops, no retries, no timeouts, no sub-workflows.
- Only workspaces on this machine. SSH, WSL and remote workspaces are refused.
- Only starts on request. Schedules and webhooks are not registered.
- `onInvalid: retry` can only reach the agent while the run's workspace is the focused one. Orca
  refuses text to a terminal outside the active workspace; the step then fails with
  `handoffInvalid` and says so. Resume runs it again.

## How this was tested

Automated, in CI on every push:

- `npm test`: the engine against a fake host, with command steps really run by `sh`
  (`test/*.spec.ts`).
- `orca plugin test .`: the built worker and the panel over Orca's mock host (`src/*.test.ts*`).
- `orca plugin validate .`, `orca plugin check .`, the TypeScript check against Orca's typings, and
  a check that the committed `dist/worker.mjs` is what the sources build.

By hand, once, in a real Orca 1.4.323 desktop app on Linux x64 with a separate profile
(see [`test/e2e`](test/e2e)):

- Panel in the real window: listing, refusal reasons, Run with inputs, Answer, Approve; the status
  bar item.
- Through the worker's requests: invalid and refused manifests, bad inputs, a path outside the
  workspace; the release gate with wrong and right answers and a double decision; command steps in
  Orca terminals with typed outputs; cancel of a running command; a terminal closed by hand; a
  worker restart during a run; reject at an approval; resume.
- `orca plugin install agenticworkflowprotocol/orca-plugin-awp` from the default branch, approval
  with the printed fingerprint, then a run started and declined in the panel of the installed copy.
- Agent steps with a **stand-in for the `claude` CLI** that makes no model call but uses Orca's
  real launch, prompt paste, status hooks and follow-up text, including one `onInvalid: retry`.

Not tested:

- Any real agent CLI with a model (Claude Code, Codex, or another). In particular the `codex` path
  of the change-pipeline example has not run.
- macOS and Windows. Command steps need `sh`, so they are not expected to work on Windows.
- The two palette commands and the notifications in the real window (they are covered only with the
  mock host).
- Orca versions other than 1.4.323, which is why the manifest asks for at least that version.
- Installing a tagged version or from Orca's plugin list. The install from this repository's
  default branch was tried (see above).

## Develop

```sh
npm ci
orca plugin types .      # writes .orca/types (not committed)
npm run typecheck
npm run build            # src/worker.ts -> dist/worker.mjs
npm test
orca plugin validate . && orca plugin test . && orca plugin check .
orca plugin dev load .   # load this folder into a running Orca
```

Orca loads plugins without a build step and without `node_modules`, so the worker is committed as
one bundled file, `dist/worker.mjs`. Its own code is not minified. It contains the published browser
build of `@agenticworkflowprotocol/validator` (Apache-2.0), which is minified by its publisher and
includes ajv, yaml and @noble/hashes; the source is at
<https://github.com/agenticworkflowprotocol/awp-validator>. It also contains ajv (MIT) and yaml
(ISC). CI rebuilds the bundle and fails if it differs from the committed file.

## License

Apache-2.0. See [LICENSE](LICENSE).
