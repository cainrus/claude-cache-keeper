#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
/** The keeper CLI: every hook command and the subcommands a person runs. */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { end, gate, person, record, touch, wake, type Ctx, type HookInput } from '../src/commands.ts'
import { loadConfig, resolveHome } from '../src/config.ts'
import { recordError } from '../src/errors.ts'
import { arm, compactCheck, compacted, compactedStart, forked, forkRetry, forkWake, pingNow, waitEnd, waitStart } from '../src/fork.ts'
import { realIO } from '../src/handoff-run.ts'
import { buildHooks, shellQuote, waitCommand } from '../src/hooks.ts'
import { readLedger } from '../src/ledger.ts'
import { isBackgroundSession, readIdleSeconds } from '../src/presence.ts'
import { formatReport, summarize } from '../src/report.ts'
import { loadTuning } from '../src/tune.ts'
import { runSkipIf } from '../src/veto.ts'

const VERSION = '0.7.0'

const USAGE = `cache-keeper ${VERSION} — keep an idle Claude Code session's prompt cache warm

Hook subcommands (read the hook input JSON on stdin):
  record            Stop, sync: note the finished turn, score a wake turn
  wake              Stop, after the sleep (asyncRewake): exit 2 = ping, 0 = no ping
  touch             UserPromptSubmit: a real prompt closes the idle stretch;
                    into a cold cache with a handoff brief, it asks first.
                    Answers /cache-keeper:done and /cache-keeper:status itself
  end               SessionEnd: forget the session
  gate              called by the plugin's mod (hooks/gate.ts) before a "!" command, a slash
                    command or a compaction reaches the model; same menu as touch
  person            called by the plugin's mod (hooks/gate.ts) for every prompt: writes
                    persons/<id>.json (promptAt; personAt, personCommand when the engine
                    stamped it as the person's own: composer, bridge)
  arm, fork-wake,   called by the plugin's mod (hooks/keepalive.ts), which sends pings as
  forked,           $.model.fork; each answers one JSON line (see src/fork.ts)
  fork-retry,
  compact-check,
  compacted, ping-now,
  wait-start, wait-end  (the last two: AskUserQuestion holds the turn open; forks hold the cache)
  compacted-start   SessionStart after a compaction (via bin/cache-keeper.sh check):
                    no pings until the next turn, without the mod too

Other:
  report [--json]   summarise the decision ledger
  install-snippet   print a settings.json "hooks" block for use without the plugin
  wait-cmd          print the shell command of the waiting Stop hook
  --help, --version

State lives in $CACHE_KEEPER_HOME (default ~/.claude-cache-keeper).
Design: https://github.com/cainrus/claude-cache-keeper/blob/main/docs/DESIGN.md`

function readStdin(): string {
  if (process.stdin.isTTY) return ''
  try {
    return readFileSync(0, 'utf8')
  } catch {
    return ''
  }
}

function parseInput(raw: string): HookInput {
  try {
    const v = JSON.parse(raw)
    return v && typeof v === 'object' ? (v as HookInput) : {}
  } catch {
    return {}
  }
}

const HOOKS: Record<string, (input: HookInput, ctx: Ctx) => number> = {
  record,
  wake,
  touch,
  end,
  gate,
  person,
  arm: (input, ctx) => arm(input, ctx),
  'fork-wake': forkWake,
  forked,
  'fork-retry': forkRetry,
  'compact-check': compactCheck,
  compacted,
  'compacted-start': compactedStart,
  'wait-start': (input, ctx) => waitStart(input, ctx),
  'wait-end': waitEnd,
  'ping-now': pingNow,
}

function main(argv: string[]): number {
  const [cmd, ...rest] = argv
  if (cmd === undefined || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }
  if (cmd === '--version' || cmd === '-v') {
    process.stdout.write(`${VERSION}\n`)
    return 0
  }

  const hook = HOOKS[cmd]
  if (hook) {
    // INVARIANT: a hook must never break the session it runs in: any failure is exit 0 and leaves a trace (errors.ts).
    let input: HookInput = {}
    let home: string | undefined
    try {
      const config = loadConfig()
      home = config.home
      const { skipIf } = config
      const ctx: Ctx = {
        config,
        now: Date.now(),
        idleSeconds: () => readIdleSeconds(),
        stderr: (text) => process.stderr.write(text),
        stdout: (text) => process.stdout.write(text),
        handoffIO: realIO(config),
        background: (transcriptPath) => isBackgroundSession(process.env, transcriptPath),
        ...(skipIf ? { skipIf: (facts) => runSkipIf(skipIf, facts) } : {}),
      }
      input = parseInput(readStdin())
      return hook(input, ctx)
    } catch (err) {
      process.stderr.write(`cache-keeper ${cmd}: ${(err as Error)?.message ?? err}\n`)
      try {
        recordError(home ?? resolveHome(), cmd, input.session_id, err, Date.now())
      } catch {}
      return 0
    }
  }

  const script = shellQuote(fileURLToPath(new URL('./cache-keeper.sh', import.meta.url)))
  switch (cmd) {
    case 'report': {
      const config = loadConfig()
      const summary = summarize(readLedger(config.home), config)
      const tuning = config.maxPingsAuto ? loadTuning(config.home) : undefined
      const cap = {
        maxPings: tuning?.maxPings ?? config.thresholds.maxPings,
        auto: config.maxPingsAuto,
        why: tuning?.why,
        step: tuning?.step,
        from: tuning?.from,
      }
      process.stdout.write(
        rest.includes('--json')
          ? `${JSON.stringify({ ...summary, maxPings: { ...cap, stats: tuning?.stats, breakeven: tuning?.breakeven } }, null, 2)}\n`
          : formatReport(summary, cap),
      )
      return 0
    }
    case 'install-snippet':
      process.stderr.write('# Merge this "hooks" object into ~/.claude/settings.json (or a project settings file):\n')
      process.stdout.write(`${JSON.stringify(buildHooks(script), null, 2)}\n`)
      return 0
    case 'wait-cmd':
      process.stdout.write(`${waitCommand(script)}\n`)
      return 0
    default:
      process.stderr.write(`cache-keeper: unknown command "${cmd}"\n\n${USAGE}\n`)
      return 64
  }
}

process.exitCode = main(process.argv.slice(2))
