/**
 * The gate: a `!` command, a built-in slash command and `/compact` reach the
 * model without the `UserPromptSubmit` hook, so they would hit a cold cache with
 * no menu. The gate asks keeper at the first model request of such a turn and
 * before a manual `/compact`, and stops the input just as a typed prompt would be
 * stopped: the menu when a handoff brief waits on a cold cache (`handoff.enabled`),
 * or keeper's own answer to `/cache-keeper:status`. A prompt the engine stamps as
 * the person's own (typed, or via Remote Control) is noted as `personAt` in `persons/<id>.json`. It runs
 * where Claude Code loads the plugin's mod; any failure lets the input through.
 */

import type { EngineInterface, Register } from 'claude-code'
// WORKAROUND: Node needs the `.ts` suffix under `npm test`, but the validator's compiler rejects it (TS5097) and
// reads no tsconfig of ours. @ts-ignore covers the next line only, so each import stays on one line.
// @ts-ignore TS5097
import { beforeCompact, isPingTurn, keepaliveCompacted, keepaliveStarted, keepaliveTurnDone, keepaliveWaitEnd, keepaliveWaitStart, manualPing } from './keepalive.ts'
// @ts-ignore TS5097
import { refresh, statusRequested, statusStarted, statusStepAnswered, statusTurnDone } from './status.ts'
// @ts-ignore TS5097
import { renderBand } from './band.ts'

const GATE_TIMEOUT_MS = 60_000

const HELD_CHARS = 4000

const PERSON_TIMEOUT_MS = 2_000

// The origins the engine stamps as the person's own: Enter at the terminal, or Remote Control.
const PERSON_ORIGINS: readonly string[] = ['composer', 'bridge']

let personChain: Promise<void> = Promise.resolve()

/** Notes a prompt of any origin, and whether the engine stamped it as the person's own; never throws. */
export function recordPerson($: EngineInterface, person: boolean, command: string | undefined): Promise<void> {
  const run = personChain.then(() => writePersonWithin($, person, command))
  personChain = run
  return run
}

// WARNING: the chain only advances when this settles, and every later prompt waits on it before next(e).
// The engine may ignore timeoutMs (or $.session.id / $.clock.now may never answer), so the module races the
// whole write against its own timer: a hung call costs at most PERSON_TIMEOUT_MS, not every later prompt.
async function writePersonWithin($: EngineInterface, person: boolean, command: string | undefined): Promise<void> {
  let timer: { cancel: () => void } | undefined
  try {
    await Promise.race([
      writePerson($, person, command),
      new Promise<void>(resolve => {
        timer = $.clock.after(PERSON_TIMEOUT_MS, resolve)
      }),
    ])
  } catch {} finally {
    timer?.cancel()
  }
}

async function writePerson($: EngineInterface, person: boolean, command: string | undefined): Promise<void> {
  try {
    const sessionId = await $.session.id()
    const at = await $.clock.now()
    await $.process.run(
      ['node', '--disable-warning=ExperimentalWarning', `${$.plugin.root}/bin/cache-keeper.ts`, 'person'],
      { stdin: JSON.stringify({ session_id: sessionId, at, person, ...(command ? { command } : {}) }), timeoutMs: PERSON_TIMEOUT_MS },
    )
  } catch {}
}

async function askGate($: EngineInterface, text: string, turn = false): Promise<string | undefined> {
  try {
    const sessionId = await $.session.id()
    const { exitCode, stdout } = await $.process.run(
      ['node', '--disable-warning=ExperimentalWarning', `${$.plugin.root}/bin/cache-keeper.ts`, 'gate'],
      { stdin: JSON.stringify({ session_id: sessionId, prompt: text.slice(0, HELD_CHARS), gate_turn: turn }), timeoutMs: GATE_TIMEOUT_MS },
    )
    if (exitCode !== 0 || stdout.trim() === '') return undefined
    const out = JSON.parse(stdout)
    return out.decision === 'block' && typeof out.reason === 'string' ? out.reason : undefined
  } catch {
    // INVARIANT: fail open: a timeout, a spawn failure or output that is not JSON lets the input through.
    return undefined
  }
}

export const register: Register = on => {
  // WARNING: a plugin loads one hooks module with one hook per event, so the fork pings (keepalive.ts)
  // and the status line (status.ts) are called from these hooks.
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    statusStarted($)
    keepaliveStarted($)
    return started
  })

  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    keepaliveTurnDone($, e)
    statusTurnDone($)
    return done
  })

  // WARNING: recorded before next(e): a settings hook beneath may block the prompt, and the person still typed it;
  // awaited, and calls run on one promise chain (a failure never breaks it), so `persons/<id>.json` is single-writer
  // and its promptAt is on disk before the prompt reaches anyone.
  on('prompt.submit', async ($, e, next) => {
    await recordPerson($, PERSON_ORIGINS.includes(e.origin?.kind ?? ''), e.command?.name)
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, ($, e, next) => renderBand($, e, next, () => refresh($)))

  const began = new Map<string, string>()

  on('turn.start', ($, e, next) => {
    if (e.agentId === undefined) began.set(e.turnId, e.text)
    return next(e)
  })

  // WORKAROUND: UserPromptSubmit never fires for a `!` command or a built-in slash command (measured on
  // Claude Code 2.1.301), so they are gated here, at the turn's first model request; a refusal sends none.
  on('turn.step', async function* ($, e, next) {
    if (e.agentId === undefined && e.index === 0) {
      const text = began.get(e.turnId) ?? ''
      began.delete(e.turnId)
      const reason = isPingTurn(text) ? await manualPing($) : await askGate($, text, true)
      if (reason !== undefined) {
        yield { kind: 'text', index: 0, text: reason }
        yield { kind: 'stop', stopReason: 'end_turn', usage: null }
        return { turnId: e.turnId, index: e.index, answer: reason, toolUses: [], stopReason: 'end_turn', usage: null }
      }
    }
    if (e.agentId === undefined) await statusRequested($, e.turnId)
    const step = yield* next(e)
    if (e.agentId === undefined) statusStepAnswered(step?.usage)
    return step
  })

  on('tool.call', { tool: 'AskUserQuestion' }, async ($, e, next) => {
    await keepaliveWaitStart($)
    try {
      return await next(e)
    } finally {
      await keepaliveWaitEnd($)
    }
  })

  on('session.compact', async ($, e, next) => {
    if (e.trigger === 'manual' && e.agentId === undefined) {
      const reason = await askGate($, '/compact')
      if (reason !== undefined) return { skip: reason }
    }
    const renewFirst = await beforeCompact($, e)
    if (renewFirst !== undefined) return renewFirst
    const result = await next(e)
    keepaliveCompacted($, e, result)
    return result
  })
}
