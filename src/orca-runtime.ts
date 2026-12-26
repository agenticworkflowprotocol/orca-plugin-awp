// Binds the engine's `Runtime` to Orca's plugin host API (host API 1, worker surface).
import type { OrcaWorkerApi } from 'orca/worker'
import type { Runtime } from './engine/engine'
import type { RunState } from './engine/types'

/**
 * Decides when the turn that a prompt started has ended, from the states Orca reports for one
 * agent terminal. An agent is `done` at rest before it gets its prompt, so the first `done` is
 * not the end of the turn: the turn ends at a `done` after the agent was seen busy, or at a `done`
 * that started later than the rest it was first seen in.
 */
export class TurnWatch {
  private sawBusy = false
  private restAt: number | undefined

  /** An event said the agent is not at rest. */
  busy(): void {
    this.sawBusy = true
  }

  /** `state` and `at` (`stateStartedAt`) as `agents.list` reports them. True when the turn ended. */
  observe(state: string, at: number): boolean {
    if (state !== 'done') {
      this.sawBusy = true
      return false
    }
    if (this.sawBusy || (this.restAt !== undefined && at > this.restAt)) {
      this.sawBusy = false
      this.restAt = at
      return true
    }
    this.restAt ??= at
    return false
  }
}

const AGENT_POLL_MS = 4000

export interface OrcaRuntime extends Runtime {
  /** Feeds an `agent.status.changed` event to the turns that wait for it. */
  agentEvent(payload: { terminalId?: string | null; state?: string; mainAgent?: { state?: string } | null }): void
}

export function createOrcaRuntime(orca: OrcaWorkerApi, onChanged: (run: RunState) => void): OrcaRuntime {
  const watches = new Map<string, TurnWatch>()
  const wake = new Map<string, () => void>()

  return {
    async launchAgent({ workspaceId, agent, prompt }) {
      const { terminalId } = await orca.host.call('agent.launch', { workspaceId, agent, prompt })
      watches.set(terminalId, new TurnWatch())
      return { terminalId }
    },

    async sendToAgent(terminalId, text) {
      const { accepted } = await orca.host.call('terminal.sendText', { terminalId, text, enter: true })
      if (!accepted) throw new Error('Orca did not accept the text for the agent terminal')
    },

    async waitForAgentTurn({ workspaceId, terminalId, signal, onState }) {
      const watch = watches.get(terminalId) ?? new TurnWatch()
      watches.set(terminalId, watch)
      try {
        for (;;) {
          if (signal.aborted) return 'done'
          const { agents } = await orca.host.call('agents.list', { workspaceId })
          const entry = agents.find((agent) => agent.terminalId === terminalId)
          if (entry) {
            onState(entry.state)
            if (watch.observe(entry.state, entry.stateStartedAt)) return 'done'
          } else {
            const { terminals } = await orca.host.call('terminal.list', { workspaceId })
            if (!terminals.some((terminal) => terminal.id === terminalId)) {
              watches.delete(terminalId)
              return 'closed'
            }
          }
          // Until the next status event for this terminal, the poll interval or a cancel.
          await new Promise<void>((resolve) => {
            const timer = setTimeout(finish, AGENT_POLL_MS)
            function finish(): void {
              clearTimeout(timer)
              signal.removeEventListener('abort', finish)
              wake.delete(terminalId)
              resolve()
            }
            signal.addEventListener('abort', finish, { once: true })
            wake.set(terminalId, finish)
          })
        }
      } finally {
        wake.delete(terminalId)
      }
    },

    agentEvent(payload) {
      const terminalId = payload.terminalId
      if (!terminalId || !watches.has(terminalId)) return
      const state = payload.mainAgent?.state ?? payload.state
      if (state && state !== 'done') watches.get(terminalId)!.busy()
      wake.get(terminalId)?.()
    },

    async startCommand({ workspaceId, title, commandLine }) {
      return orca.host.call('terminal.create', { workspaceId, title, command: commandLine })
    },

    async terminalExists(workspaceId, terminalId) {
      const { terminals, truncated } = await orca.host.call('terminal.list', { workspaceId })
      // A truncated list (more than 50 terminals) cannot prove that the terminal is gone.
      return truncated || terminals.some((terminal) => terminal.id === terminalId)
    },

    async closeTerminal(terminalId) {
      watches.delete(terminalId)
      await orca.host.call('terminal.close', { terminalId })
    },

    notify(title, body) {
      orca.host.call('notifications.show', { title, body: body.slice(0, 300) }).catch(() => {})
    },

    changed: onChanged,

    log(message) {
      orca.log(message)
    }
  }
}
