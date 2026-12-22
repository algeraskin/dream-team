// team-compact plugin — checkpoint-based session compaction for the team pipeline.
// OpenCode V2 plugin API only (Plugin definition { id, setup(ctx) }): V1 plugin
// implementations do not run in V2, so no legacy export is provided.
//
// The team-lead calls the team_checkpoint tool as the LAST action of every pipeline
// step (after state.json is updated). The plugin requests a session compaction on
// the next session.idle and injects a state.json snapshot into the compaction
// prompt (ctx.session.hook("compaction")).
// Policy and continuation are configured in state.json -> settings:
//   compact_policy: "plugin" | "prompt"   (default "plugin")
//   after_compaction_auto: true | false   (default true; plugin policy only)
//     When true, after the checkpoint compaction ends (session.compaction.ended)
//     the plugin queues a continuation prompt so the pipeline resumes by itself.
//   context_guard: { enabled, threshold_pct, min_interval_min }
//     Subagent sessions only: after every completed step (session.step.ended/failed)
//     the plugin checks context fill against the model context limit (throttled to
//     one check per min_interval_min, default 3) and requests compaction with
//     delivery "queue" when fill >= threshold_pct (default 60). The lead is
//     compacted at step checkpoints instead.
// Files it maintains in team-workspace/<slug>/:
//   .compact-pending.json — transient checkpoint marker (created by team_checkpoint,
//                           consumed when the compaction ends, fails or is skipped)
//   compaction.log        — JSONL journal (read-only for agents); events: checkpoint,
//     summarize_requested, summarize_failed, skipped, compacted, compaction_failed,
//     auto_continue_queued, auto_continue_failed,
//     context_guard_compact_requested, context_guard_compact_failed, context_guard_skipped

import { existsSync, readFileSync, writeFileSync, appendFileSync, unlinkSync, readdirSync } from "node:fs"
import { join } from "node:path"

const PENDING = ".compact-pending.json"
const LOG = "compaction.log"
const STALE_MS = 15 * 60 * 1000

function findActiveWorkspace(directory) {
  const root = join(directory, "team-workspace")
  if (!existsSync(root)) return null
  let slugs = []
  try {
    slugs = readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
  } catch {
    return null
  }
  for (const slug of slugs) {
    const state = readState(join(root, slug))
    if (state?.phase && state.phase !== "done") return join(root, slug)
  }
  return null
}

function readState(workspace) {
  try {
    return JSON.parse(readFileSync(join(workspace, "state.json"), "utf8"))
  } catch {
    return null
  }
}

function readSettings(state) {
  const s = (state && state.settings) || {}
  const guard = s.context_guard && typeof s.context_guard === "object" ? s.context_guard : {}
  const pct = Number(guard.threshold_pct)
  const min = Number(guard.min_interval_min)
  return {
    policy: s.compact_policy === "prompt" ? "prompt" : "plugin",
    auto: s.after_compaction_auto !== false,
    guard: {
      enabled: guard.enabled !== false,
      thresholdPct: Number.isFinite(pct) ? Math.min(100, Math.max(1, pct)) : 60,
      minIntervalMs: (Number.isFinite(min) && min > 0 ? min : 3) * 60 * 1000,
    },
  }
}

function projectOf(workspace) {
  const state = readState(workspace)
  return state?.project ?? null
}

function readPending(workspace) {
  try {
    return JSON.parse(readFileSync(join(workspace, PENDING), "utf8"))
  } catch {
    return null
  }
}

function consumePending(workspace) {
  try {
    unlinkSync(join(workspace, PENDING))
  } catch {
    // already gone
  }
}

function logLine(workspace, record) {
  try {
    appendFileSync(join(workspace, LOG), JSON.stringify(record) + "\n")
  } catch {
    // never break the session because of logging
  }
}

function oneLine(value, fallback) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim()
  return text || fallback
}

function contextTokens(tokens) {
  return (
    (tokens?.input ?? 0) +
    (tokens?.cache?.read ?? 0) +
    (tokens?.cache?.write ?? 0) +
    (tokens?.output ?? 0) +
    (tokens?.reasoning ?? 0)
  )
}

// Deterministic snapshot of state.json injected into the compaction prompt.
function buildSnapshot(state, pending) {
  const lines = []
  lines.push("ACTIVE TEAM STATE (authoritative snapshot taken at compaction time):")
  lines.push(
    "project=" + oneLine(state.project, "?") +
    " request_type=" + oneLine(state.request_type, "?") +
    " phase=" + oneLine(state.phase, "?") +
    " step=" + oneLine(state.step, "?"),
  )
  const iterations = state.iterations && typeof state.iterations === "object"
    ? Object.entries(state.iterations).map(([k, v]) => k + "=" + v).join(" ")
    : ""
  if (iterations) lines.push("iterations: " + iterations)
  if (state.git && (state.git.base || state.git.branch)) {
    lines.push("git: base=" + oneLine(state.git.base, "?") + " branch=" + oneLine(state.git.branch, "?"))
  }
  const gates = state.quality_gates && typeof state.quality_gates === "object"
    ? Object.entries(state.quality_gates)
        .map(([name, gate]) => name + "=" + (gate && gate.passed ? "PASS" : "not-passed") + "(" + oneLine(gate?.checked_at, "-") + ")")
        .join(" ")
    : ""
  if (gates) lines.push("quality_gates: " + gates)
  const tasks = Array.isArray(state.tasks) ? state.tasks : []
  if (tasks.length) {
    lines.push("tasks (" + tasks.length + "):")
    const shown = tasks.slice(0, 20)
    for (const task of shown) {
      lines.push(
        "  " + oneLine(task.id, "?") +
        " | status=" + oneLine(task.status, "?") +
        " | assignee=" + oneLine(task.assignee, "?") +
        " | group=" + (task.parallel_group ?? "-") +
        " | twin=" + oneLine(task.contract_twin_status, "-") +
        " | feedback=" + oneLine(task.executable_feedback_status, "-") +
        " | review=" + oneLine(task.review_status, "-"),
      )
    }
    if (tasks.length > shown.length) lines.push("  ... " + (tasks.length - shown.length) + " more tasks (see state.json)")
  }
  if (state.customer_question && state.customer_question.question) {
    lines.push("customer_question: " + oneLine(state.customer_question.question, "?"))
  }
  if (pending) {
    lines.push(
      "pending_checkpoint: phase=" + oneLine(pending.phase, "?") +
      " step=" + oneLine(pending.step, "?") +
      " next_action=" + oneLine(pending.next_action, "N/A"),
    )
  }
  lines.push(
    "RULES: state.json is authoritative over this summary. After compaction, re-read " +
    "team-workspace/" + oneLine(state.project, "<slug>") + "/state.json and the artifacts it references " +
    "before acting. Continue the pipeline from the recorded step.",
  )
  return lines.join("\n")
}

export default {
  id: "team-compact",
  async setup(ctx) {
    const directory = ctx?.location?.directory
    const busy = new Set() // compaction request in flight
    const compacting = new Set() // queued compaction awaiting session.compaction.ended/failed
    const limitCache = new Map()
    const unknownLimitLogged = new Set()
    const lastGuardCheck = new Map()
    const steps = new Map() // session.step.started meta: agent/model by sessionID\0assistantMessageID
    const sessions = new Map() // agent/model fallback by sessionID

    const stepKey = (data) => `${data?.sessionID ?? ""}\u0000${data?.assistantMessageID ?? ""}`

    const modelRefOf = (model) =>
      model?.providerID && model?.id ? { providerID: model.providerID, modelID: model.id } : null

    async function contextLimit(providerID, modelID) {
      const cacheKey = providerID + "/" + modelID
      if (limitCache.has(cacheKey)) return limitCache.get(cacheKey)
      let limit = null
      try {
        const model = await ctx.model.get(providerID, modelID)
        const value = Number(model?.limit?.context)
        if (Number.isFinite(value) && value > 0) limit = value
      } catch {
        // leave the limit unknown; the guard will skip
      }
      limitCache.set(cacheKey, limit)
      return limit
    }

    // V2 compaction takes no model/auto arguments: it runs on the session's own
    // model at the next step boundary. Retried once, like V1's summarize.
    async function requestCompaction(sessionID) {
      let result = null
      try {
        result = await ctx.session.compact({ sessionID, delivery: "queue" })
      } catch (error) {
        result = { error }
      }
      if (result && result.error) {
        await new Promise((resolve) => setTimeout(resolve, 1000))
        try {
          result = await ctx.session.compact({ sessionID, delivery: "queue" })
        } catch (error) {
          result = { error }
        }
      }
      if (result && !result.error) compacting.add(sessionID)
      return result
    }

    // Context guard: subagent sessions only. Runs after every completed step,
    // throttled to one check per settings.guard.minIntervalMs.
    async function runContextGuard({ sessionID, agent, model, tokens }) {
      try {
        if (!agent || agent === "team-lead" || agent === "primary") return
        if (!sessionID || busy.has(sessionID) || compacting.has(sessionID)) return
        const workspace = findActiveWorkspace(directory)
        if (!workspace) return
        if (existsSync(join(workspace, PENDING))) return // checkpoint compaction in flight
        const state = readState(workspace)
        if (!state || state.phase === "done") return
        const settings = readSettings(state)
        if (!settings.guard.enabled) return
        const now = Date.now()
        if (now - (lastGuardCheck.get(sessionID) ?? 0) < settings.guard.minIntervalMs) return
        lastGuardCheck.set(sessionID, now)
        const used = contextTokens(tokens)
        if (!used) return
        const ref = modelRefOf(model)
        const limit = ref ? await contextLimit(ref.providerID, ref.modelID) : null
        if (!limit) {
          const modelKey = ref ? ref.providerID + "/" + ref.modelID : "unknown"
          if (!unknownLimitLogged.has(modelKey)) {
            unknownLimitLogged.add(modelKey)
            logLine(workspace, {
              ts: new Date().toISOString(),
              event: "context_guard_skipped",
              project: state.project,
              session: sessionID,
              reason: "unknown_context_limit",
              model: modelKey,
            })
          }
          return
        }
        const pct = Math.round((used / limit) * 100)
        if (pct < settings.guard.thresholdPct) return
        busy.add(sessionID)
        try {
          const base = {
            project: state.project,
            session: sessionID,
            tokens: used,
            context_limit: limit,
            fill_pct: pct,
            threshold_pct: settings.guard.thresholdPct,
            auto: true,
          }
          const result = await requestCompaction(sessionID)
          if (result && result.error) {
            logLine(workspace, {
              ts: new Date().toISOString(),
              event: "context_guard_compact_failed",
              ...base,
              ok: false,
              error: result.error?.message ?? String(result.error),
            })
          } else {
            logLine(workspace, {
              ts: new Date().toISOString(),
              event: "context_guard_compact_requested",
              ...base,
              ok: true,
            })
          }
        } finally {
          busy.delete(sessionID)
        }
      } catch {
        // never break the session because of the context guard
      }
    }

    // Checkpoint path: session.idle with a pending marker -> request compaction.
    async function onIdle(sessionID) {
      try {
        if (!sessionID) return
        const workspace = findActiveWorkspace(directory)
        if (!workspace) return
        const pendingPath = join(workspace, PENDING)
        if (!existsSync(pendingPath)) return
        const pending = readPending(workspace)
        if (!pending || pending.session_id !== sessionID) return
        if (busy.has(sessionID) || compacting.has(sessionID)) return
        const requestedAt = Date.parse(pending.requested_at ?? "") || 0
        if (requestedAt && Date.now() - requestedAt > STALE_MS) {
          consumePending(workspace)
          logLine(workspace, {
            ts: new Date().toISOString(),
            event: "skipped",
            project: projectOf(workspace),
            session: sessionID,
            phase: pending.phase,
            step: pending.step,
            reason: "stale checkpoint marker",
          })
          return
        }
        const state = readState(workspace)
        if (!state || state.phase === "done") {
          consumePending(workspace)
          logLine(workspace, {
            ts: new Date().toISOString(),
            event: "skipped",
            project: projectOf(workspace),
            session: sessionID,
            reason: "no active pipeline",
          })
          return
        }
        const settings = readSettings(state)
        if (settings.policy !== "plugin") {
          consumePending(workspace)
          logLine(workspace, {
            ts: new Date().toISOString(),
            event: "skipped",
            project: state.project,
            session: sessionID,
            phase: pending.phase,
            step: pending.step,
            policy: settings.policy,
            reason: "compact_policy is not plugin",
          })
          return
        }
        busy.add(sessionID)
        try {
          const result = await requestCompaction(sessionID)
          if (result && result.error) {
            consumePending(workspace) // do not retry on every idle
            logLine(workspace, {
              ts: new Date().toISOString(),
              event: "summarize_failed",
              project: state.project,
              session: sessionID,
              phase: pending.phase,
              step: pending.step,
              policy: "plugin",
              auto: pending.auto === true,
              ok: false,
              error: result.error?.message ?? String(result.error),
            })
          } else {
            // the marker stays until session.compaction.ended consumes it
            logLine(workspace, {
              ts: new Date().toISOString(),
              event: "summarize_requested",
              project: state.project,
              session: sessionID,
              phase: pending.phase,
              step: pending.step,
              policy: "plugin",
              auto: pending.auto === true,
              ok: true,
            })
          }
        } finally {
          busy.delete(sessionID)
        }
      } catch {
        // never break the session because of compaction bookkeeping
      }
    }

    // after_compaction_auto: queue a continuation prompt once the checkpoint
    // compaction has actually finished.
    async function onCompactionEnded(data) {
      try {
        const sessionID = data?.sessionID
        compacting.delete(sessionID)
        const workspace = findActiveWorkspace(directory)
        if (workspace) {
          logLine(workspace, {
            ts: new Date().toISOString(),
            event: "compacted",
            project: projectOf(workspace),
            session: sessionID,
            reason: data?.reason ?? null,
          })
        }
        if (!workspace || !sessionID) return
        const pendingPath = join(workspace, PENDING)
        if (!existsSync(pendingPath)) return
        const pending = readPending(workspace)
        if (!pending || pending.session_id !== sessionID) return
        consumePending(workspace)
        const state = readState(workspace)
        const settings = state ? readSettings(state) : null
        if (!settings || settings.policy !== "plugin" || pending.auto !== true) {
          logLine(workspace, {
            ts: new Date().toISOString(),
            event: "skipped",
            project: state?.project ?? projectOf(workspace),
            session: sessionID,
            phase: pending.phase,
            step: pending.step,
            reason: settings?.policy !== "plugin" ? "compact_policy is not plugin" : "after_compaction_auto is off",
          })
          return
        }
        const text = [
          "[AUTO-CONTINUE] phase=" + oneLine(pending.phase, "?") + " step=" + oneLine(pending.step, "?"),
          "Checkpoint compaction finished. Continue the pipeline from the recorded step:",
          "1. Re-read team-workspace/" + oneLine(state?.project, "<slug>") + "/state.json (authoritative) and the artifacts it references.",
          "2. Next action recorded at the checkpoint: " + (pending.next_action || "N/A") + ".",
          "If the pipeline is finished or waits on the customer, report the status instead of starting new work.",
        ].join("\n")
        try {
          await ctx.session.prompt({
            sessionID,
            text,
            delivery: "queue",
            metadata: { source: "team-compact", kind: "auto_continue" },
          })
          logLine(workspace, {
            ts: new Date().toISOString(),
            event: "auto_continue_queued",
            project: state?.project ?? null,
            session: sessionID,
            phase: pending.phase,
            step: pending.step,
            next_action: pending.next_action ?? null,
          })
        } catch (error) {
          logLine(workspace, {
            ts: new Date().toISOString(),
            event: "auto_continue_failed",
            project: state?.project ?? null,
            session: sessionID,
            phase: pending.phase,
            step: pending.step,
            error: error?.message ?? String(error),
          })
        }
      } catch {
        // never break the session because of continuation bookkeeping
      }
    }

    function onCompactionFailed(data) {
      try {
        const sessionID = data?.sessionID
        compacting.delete(sessionID)
        const workspace = findActiveWorkspace(directory)
        if (!workspace) return
        const pendingPath = join(workspace, PENDING)
        let pending = null
        if (existsSync(pendingPath)) {
          pending = readPending(workspace)
          if (pending && pending.session_id === sessionID) consumePending(workspace)
        }
        logLine(workspace, {
          ts: new Date().toISOString(),
          event: "compaction_failed",
          project: projectOf(workspace),
          session: sessionID,
          phase: pending?.phase ?? null,
          step: pending?.step ?? null,
          error: data?.error?.message ?? String(data?.error ?? "unknown"),
        })
      } catch {
        // never break the session because of compaction bookkeeping
      }
    }

    // team_checkpoint: checkpoint tool, team-lead only.
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "team_checkpoint",
        description:
          "Record a pipeline step checkpoint (team-lead only). Call it as the LAST action of a pipeline step, " +
          "after state.json has been updated. With compact_policy=plugin the session is compacted automatically " +
          "when the turn ends; with compact_policy=prompt it returns a manual compaction instruction for the customer.",
        input: {
          type: "object",
          properties: {
            phase: { type: "string", description: "Current phase from state.json, e.g. analysis." },
            step: { type: "string", description: "Short step id, e.g. 3-analysis, 6-development, 8-review." },
            next_action: {
              type: "string",
              description: "What the team should do after compaction; empty string when nothing special.",
            },
          },
          required: ["phase", "step"],
          additionalProperties: false,
        },
        async execute(args, toolCtx) {
          try {
            if (toolCtx?.agent !== "team-lead") {
              return { content: "ERROR: team_checkpoint may be called only by team-lead." }
            }
            const phase = String(args?.phase ?? "").trim()
            const step = String(args?.step ?? "").trim()
            const next = String(args?.next_action ?? "").trim()
            if (!phase || !step) return { content: "ERROR: phase and step are required." }
            const workspace = findActiveWorkspace(directory)
            if (!workspace) {
              return {
                content:
                  "ERROR: no active workspace found (team-workspace/<slug>/state.json with phase != done).",
              }
            }
            const state = readState(workspace)
            if (!state) return { content: "ERROR: state.json is unreadable. Fix it first, then retry." }
            if (state.phase !== phase) {
              return {
                content:
                  'ERROR: state.json phase is "' + state.phase + '" but the checkpoint declares "' +
                  phase + '". Update state.json first, then retry.',
              }
            }
            if (!state.step) {
              return { content: "ERROR: state.json step is empty. Update state.json first, then retry." }
            }
            const settings = readSettings(state)
            const digest =
              "[COMPACT] phase=" + state.phase +
              " step=" + step +
              " policy=" + settings.policy +
              " auto=" + (settings.policy === "plugin" ? settings.auto : false) +
              " next=" + (next || "N/A")
            if (settings.policy === "prompt") {
              return {
                content: [
                  digest,
                  "Compaction policy is prompt: no automatic compaction.",
                  "Ask the customer to compact the session: press ctrl+x c (Compact session).",
                  "End your turn now. Do not start the next step.",
                  "After the customer compacts, re-read state.json and continue the pipeline from the committed step.",
                ].join("\n"),
              }
            }
            const pending = {
              session_id: toolCtx.sessionID,
              project: state.project ?? null,
              phase: state.phase,
              step,
              next_action: next || null,
              requested_at: new Date().toISOString(),
              auto: settings.auto,
            }
            writeFileSync(join(workspace, PENDING), JSON.stringify(pending, null, 2) + "\n")
            logLine(workspace, {
              ts: new Date().toISOString(),
              event: "checkpoint",
              project: pending.project,
              session: toolCtx.sessionID,
              phase: pending.phase,
              step: pending.step,
              policy: "plugin",
              auto: pending.auto,
            })
            return {
              content: [
                digest,
                "Checkpoint recorded. Session compaction starts automatically when this turn ends.",
                settings.auto
                  ? "After compaction, re-read state.json first, then continue the pipeline."
                  : "After compaction, wait for the customer before continuing.",
                "Do not start the next step in this turn.",
              ].join("\n"),
            }
          } catch (error) {
            return { content: "ERROR: team_checkpoint failed: " + (error?.message ?? String(error)) }
          }
        },
      })
    })

    // Inject the state.json snapshot into every compaction summary request.
    await ctx.session.hook("compaction", (event) => {
      try {
        const workspace = findActiveWorkspace(directory)
        if (!workspace) return
        const state = readState(workspace)
        if (!state) return
        const pending = readPending(workspace)
        event.messages.push({
          role: "user",
          content: [{ type: "text", text: buildSnapshot(state, pending) }],
        })
      } catch {
        // never break compaction because of snapshot injection
      }
    })

    // Event stream: step tracking (context guard), idle (checkpoint compaction),
    // compaction lifecycle (marker consumption + auto-continue).
    const abort = new AbortController()
    void (async () => {
      try {
        const events = ctx.event.subscribe({
          types: [
            "session.created",
            "session.deleted",
            "session.agent.selected",
            "session.model.selected",
            "session.idle",
            "session.step.started",
            "session.step.ended",
            "session.step.failed",
            "session.compaction.ended",
            "session.compaction.failed",
          ],
          signal: abort.signal,
        })
        for await (const event of events) {
          try {
            if (!event || event.type === "server.connected") continue
            const data = event.data ?? {}
            const key = stepKey(data)

            if (event.type === "session.created") {
              sessions.set(data.sessionID, { agent: data.agent ?? null, model: data.model ?? null })
              continue
            }
            if (event.type === "session.deleted") {
              sessions.delete(data.sessionID)
              const prefix = (data.sessionID ?? "") + "\u0000"
              for (const k of steps.keys()) {
                if (k.startsWith(prefix)) steps.delete(k)
              }
              continue
            }
            if (event.type === "session.agent.selected") {
              const session = sessions.get(data.sessionID) ?? {}
              sessions.set(data.sessionID, { ...session, agent: data.agent ?? null })
              continue
            }
            if (event.type === "session.model.selected") {
              const session = sessions.get(data.sessionID) ?? {}
              sessions.set(data.sessionID, { ...session, model: data.model ?? null })
              continue
            }
            if (event.type === "session.step.started") {
              steps.set(key, { agent: data.agent ?? null, model: data.model ?? null })
              continue
            }
            if (event.type === "session.step.ended" || event.type === "session.step.failed") {
              const meta = steps.get(key) ?? sessions.get(data.sessionID) ?? {}
              steps.delete(key)
              await runContextGuard({
                sessionID: data.sessionID,
                agent: meta.agent,
                model: meta.model,
                tokens: data.tokens,
              })
              continue
            }
            if (event.type === "session.compaction.ended") {
              await onCompactionEnded(data)
              continue
            }
            if (event.type === "session.compaction.failed") {
              onCompactionFailed(data)
              continue
            }
            if (event.type === "session.idle") {
              await onIdle(data.sessionID)
              continue
            }
          } catch {
            // ignore malformed events; keep the subscription alive
          }
        }
      } catch {
        // the server connection closed; the plugin is disposed with the session
      }
    })()

    return () => abort.abort()
  },
}
