import { appendFile } from "node:fs/promises"
import { execFile } from "node:child_process"

// OpenCode 2.5.1 server plugin. Model input uses role/tool-call, session history
// uses type/tool. All decisions are scoped to one session and agent.
type Part = { type?: string; text?: string; id?: string; state?: { status?: string } }
type Message = {
  id?: string; role?: string; type?: string; phase?: string
  content?: string | Part[]; parts?: Part[]
  time?: { created?: number; firstToken?: number; streamed?: number }
}
type Session = { sessionID?: string; agent?: string }
type Request = Session & { messages?: Message[]; system?: Part[] }
type Call = Session & { messageID?: string; id?: string; tool?: string; codemode?: boolean }
type Todo = { status?: string; content?: string }
type Result = Call & {
  status?: string
  input?: { command?: string; todos?: Todo[] }
  result?: { metadata?: { exit?: number; status?: string }; output?: { exitCode?: number } }
}
type Options = {
  enabled?: boolean; guard?: boolean; agents?: string[]; logPath?: string
  maxRounds?: number; maxSteps?: number; maxSeconds?: number; maxViolations?: number
  minInterval?: number; targetInterval?: number; initialUpdate?: boolean
  milestoneUpdates?: boolean; failureUpdates?: boolean; deduplicate?: boolean
  rejectFiller?: boolean; heartbeat?: boolean; heartbeatInterval?: number
}
type Context = {
  options?: Options
  session: {
    hook(name: "context", fn: (request: Request) => void): unknown
    context(args: { sessionID: string }): Promise<Message[]>
    interrupt(args: { sessionID: string; resume: boolean }): Promise<{ interrupted: boolean }>
  }
  tool: {
    hook(name: "execute.before", fn: (call: Call) => Promise<void>): unknown
    hook(name: "execute.after", fn: (result: Result) => void): unknown
  }
}
const MARKER = "<!-- opencode.commentary -->"
const RULE = `<commentary_spec>
用用户的语言汇报进展。复杂任务如有任务列表工具，可按可验证的阶段维护计划，避免把每次操作列成任务。同一阶段的搜索、读取和重试通常静默进行。确认关键结果、遇到阻塞或改变方案时，用一两句话说明结论和依据。
继续工作时先在可见正文中写进展，再在同一条回复里调用工具。不要复述操作、重复计划或编造进展。
可以收尾就直接回答，需要用户决定就提问。不要为播报而调用工具。
</commentary_spec>`
const REMINDER = `<progress_reminder>
若还要使用工具，须在第一个工具调用前写一句有新信息的正文，说明已确认的结果、未解决的问题或等待中的事项。思考、工具参数、空话和重复播报均无效。可以收尾时直接回答。
</progress_reminder>`
const NUDGE = `<progress_reminder>
工作已持续一段时间。如果有了新的发现、进展或阻塞，请在下一步前用一两句话简短告知用户；没有变化时可以继续工作。可以收尾时直接回答。
</progress_reminder>`
const PAUSE = "本轮已暂停，未执行被拦截的工具。发送新消息可继续。"
function numberOption(value: unknown, fallback: number, min = 1) {
  const n = Number(value)
  return Number.isSafeInteger(n) && n >= min && n <= 2_147_483 ? n : fallback
}
function bounded<T>(map: Map<string, T>, key: string, value: T) {
  map.delete(key)
  map.set(key, value)
  if (map.size > 256) map.delete(map.keys().next().value!)
  return value
}

// Use the same text boundary in the preflight check and in replay. A later
// text part cannot retroactively authorize a tool. Some providers omit phase.
function classify(m: Message, rejectFiller: boolean) {
  const parts = Array.isArray(m.content) ? m.content : Array.isArray(m.parts) ? m.parts :
    typeof m.content === "string" ? [{ type: "text", text: m.content }] : []
  let text = "", batch = false
  for (const p of parts) {
    if (p?.type === "tool" || p?.type === "tool-call" || p?.type === "tool_call" || p?.type === "tool_use") {
      batch = true
      break
    }
    if (p?.type === "text" && typeof p.text === "string") text += p.text
  }
  if (!text) return { batch, text: "" }
  const phase = m.phase ?? (batch ? "commentary" : "unknown")
  const normalized = text.normalize("NFKC").trim().replace(/\s+/gu, " ").replace(/[。.!！…，,、：:;；\s]+$/u, "")
  const filler = /^(?:(?:好的?|收到|明白|了解|继续|下一步|稍等|正在处理|请稍候)|(?:我(?:来|会|将)?|让我|现在|接下来|然后|下面|继续|再|进一步|先|开始|进行|[，, ])*(?:继续|看看|看一下|检查|检查一下|分析|查看|处理|执行|验证|测试|调查|下一步)|ok(?:ay)?|got it|working on it|continuing|let me (?:check|continue)|i(?:'ll| will) continue)$/iu
  const valid = phase !== "final_answer" && /[\p{L}\p{N}]/u.test(normalized) &&
    !(rejectFiller && normalized.length < 48 && filler.test(normalized))
  return { batch, text: valid ? normalized : "" }
}

type EventSummary = {
  edits: number; checks: number; failures: number; background: number
  plan?: string; stage?: string
}
function emptyEvents(): EventSummary { return { edits: 0, checks: 0, failures: 0, background: 0 } }
function observe(e: EventSummary, result: Result) {
  const { tool, input, status } = result
  const meta = result.result?.metadata
  const exit = meta?.exit ?? result.result?.output?.exitCode
  if (status === "error" || meta?.status === "failed" || (typeof exit === "number" && exit !== 0)) {
    e.failures++
    return
  }
  if (status !== "completed") return
  if (tool === "write" || tool === "edit" || tool === "patch" || tool === "apply_patch") e.edits++
  if (tool === "shell" && (meta?.status === "running" || meta?.status === "background")) e.background++
  const command = input?.command
  if (tool === "shell" && exit === 0 && typeof command === "string" &&
    !/(?:^|\s)(?:--version|--help|-V|-h)(?=\s|$)/.test(command) &&
    !/^\s*(?:echo|printf)\s/.test(command) &&
    /(?:^|[\s/;&|])(?:pytest|ctest|vitest|jest|tsc|ninja|make|cmake\s+--build|(?:cargo|go|npm|pnpm|yarn|bun|dotnet)\s+(?:run\s+)?(?:test|build|check|lint)|node\s+--test)(?=\s|$)/i.test(command)) e.checks++
  const todos = input?.todos
  if ((tool === "todowrite" || tool === "write_todos") && Array.isArray(todos)) {
    const count = (s: string) => todos.filter(t => t?.status === s).length
    e.plan = `计划共 ${todos.length} 项，完成 ${count("completed")} 项，进行中 ${count("in_progress")} 项，阻塞 ${count("blocked")} 项。`
    // Only compare indexes and counts. Never inject tool output or task names into system text.
    e.stage = e.plan + "/" + todos.findIndex(t => t?.status === "in_progress")
  }
}

type State = {
  user?: string; anchor?: string; since: number; requested: number; due: boolean
  firstToolAt?: number; violations: number; events: EventSummary; stage?: string; pending?: string
}
type Log = (line: string) => void

// One replaceable, silent local notification per active batch. Never export
// commands, paths, prompt text, model content or session identifiers to the UI.
function heartbeat(ctx: Context, interval: number, log: Log) {
  const desktop = process.platform === "linux" && process.env.OPENCODE_CLIENT === "desktop" &&
    !!process.env.DBUS_SESSION_BUS_ADDRESS
  type Beat = { started: number; timer?: NodeJS.Timeout; notification?: string }
  const beats = new Map<string, Beat>()
  function close(id?: string) {
    if (id) execFile("gdbus", ["call", "--session", "--dest", "org.freedesktop.Notifications",
      "--object-path", "/org/freedesktop/Notifications", "--method", "org.freedesktop.Notifications.CloseNotification",
      id], { timeout: 2000 }, () => {})
  }
  function stop(key: string) {
    const b = beats.get(key)
    if (!b) return
    beats.delete(key)
    clearTimeout(b.timer)
    close(b.notification)
  }
  function start(sessionID: string, messageID: string) {
    const key = sessionID + "/" + messageID
    if (beats.has(key)) return
    const b: Beat = { started: Date.now() }
    beats.set(key, b)
    function schedule() {
      b.timer = setTimeout(() => void tick(), interval * 1000)
      b.timer.unref?.()
    }
    async function tick() {
      try {
        const history = await ctx.session.context({ sessionID })
        if (beats.get(key) !== b) return
        const content = history.find(m => m.id === messageID)?.content
        const count = Array.isArray(content) ? content.filter(p => p.type === "tool" && p.state?.status === "running").length : 0
        if (!count) return stop(key)
        const seconds = Math.floor((Date.now() - b.started) / 1000)
        log(`heartbeat session=${sessionID} running=${count} seconds=${seconds}`)
        if (desktop) {
          const args = ["-a", "OpenCode", "-u", "low", "-e", "-p", "-h", "boolean:suppress-sound:true",
            "-t", String(interval * 1000 + 1500), ...(b.notification ? ["-r", b.notification] : []),
            "OpenCode · 工作中", `本轮工具已运行 ${seconds} 秒，仍有 ${count} 项在执行。`]
          execFile("notify-send", args, { timeout: 2500, encoding: "utf8" }, (err, out) => {
            if (err || !/^\d+$/.test(out.trim())) { log("desktop heartbeat unavailable"); return }
            if (beats.get(key) === b) b.notification = out.trim()
            else close(out.trim())
          })
        }
        schedule()
      } catch { stop(key) }
    }
    schedule()
  }
  return { start, stop }
}

export default {
  id: "opencode.commentary",
  async setup(ctx: Context) {
    const o = ctx.options ?? {}
    const env = process.env
    if (o.enabled === false || env.OPENCODE_COMMENTARY_DISABLE === "1") return
    const guard = env.OPENCODE_COMMENTARY_GUARD_DISABLE !== "1" &&
      env.OPENCODE_PROGRESS_GUARD_DISABLE !== "1" &&
      (o.guard === true || env.OPENCODE_COMMENTARY_GUARD === "1")
    const agents = new Set(o.agents ?? ["build", "plan"])
    const maxRounds = numberOption(o.maxRounds ?? o.maxSteps ??
      env.OPENCODE_COMMENTARY_MAX_ROUNDS ?? env.OPENCODE_COMMENTARY_MAX_STEPS, 8)
    const maxSeconds = numberOption(o.maxSeconds ?? env.OPENCODE_COMMENTARY_MAX_SECONDS, 120)
    const maxViolations = numberOption(o.maxViolations ?? env.OPENCODE_COMMENTARY_MAX_VIOLATIONS, 3)
    const min = numberOption(o.minInterval ?? env.OPENCODE_COMMENTARY_MIN_INTERVAL, 20, 0)
    const target = numberOption(o.targetInterval ?? env.OPENCODE_COMMENTARY_TARGET_INTERVAL, 60)
    const path = o.logPath ?? env.OPENCODE_COMMENTARY_LOG
    const log: Log = line => {
      if (path) void appendFile(path, `[${new Date().toISOString()}] ${line}\n`).catch(() => {})
    }
    const beat = o.heartbeat !== false && env.OPENCODE_COMMENTARY_HEARTBEAT !== "0" &&
      (path || process.env.OPENCODE_CLIENT === "desktop")
      ? heartbeat(ctx, numberOption(o.heartbeatInterval ?? env.OPENCODE_COMMENTARY_HEARTBEAT_INTERVAL, 30), log)
      : undefined
    const states = new Map<string, State>()
    const decisions = new Map<string, Promise<string | undefined>>()
    const active = new Map<string, Set<string>>()
    const due = (rounds: number, seconds: number) =>
      rounds >= maxRounds || (rounds > 0 && seconds >= maxSeconds)
    const classifyMessage = (m: Message) => classify(m, o.rejectFiller !== false)

    // Look back only within the current user turn. Deduplicate against the
    // previous three candidates, including when recovering an evicted policy.
    function progress(messages: Message[], end = messages.length) {
      const recent: { text: string; message: Message; rounds: number }[] = []
      let rounds = 0, first = true, steer = false, user: Message | undefined
      for (let i = end - 1; i >= 0; i--) {
        const m = messages[i]
        const role = m?.role ?? m?.type
        if (role === "user") {
          user = m
          if (first) {
            for (let k = i - 1; k >= 0; k--) {
              const prior = messages[k]
              const kind = prior.role ?? prior.type
              if (kind === "user") { steer = true; break }
              if (kind !== "assistant") continue
              steer = classifyMessage(prior).batch || prior.phase === "commentary" || prior.phase === "partial_answer"
              break
            }
          }
          break
        }
        if (role !== "assistant") continue
        first = false
        // Once a unique anchor is known, only user boundaries still matter.
        if (recent.length >= 4) {
          const i = recent.length - 4
          if (o.deduplicate === false || !recent.slice(i + 1).some(x => x.text === recent[i].text)) continue
        }
        const { batch, text } = classifyMessage(m)
        if (batch) rounds++
        if (text) recent.push({ text, message: m, rounds })
      }
      const anchor = recent.find((r, i) => o.deduplicate === false ||
        !recent.slice(i + 1, i + 4).some(prev => prev.text === r.text))
      return { rounds: anchor?.rounds ?? rounds, anchor: anchor?.message ?? user, user: user?.id,
        first, steer, previous: recent.slice(0, 3).map(r => r.text) }
    }

    await ctx.session.hook("context", ({ agent, sessionID, messages, system }) => {
      if (!agent || !agents.has(agent) || !sessionID) return
      const key = sessionID + "/" + agent
      if (!Array.isArray(messages)) { states.delete(key); return }
      const p = progress(messages)
      const prev = states.get(key)
      const last = p.first || prev?.user !== p.user ? undefined : prev
      // A rejected batch has already been recorded as a tool error. Interrupt
      // before issuing another model request, so the reason remains visible.
      if (last && last.violations >= maxViolations) {
        log(`paused session=${sessionID} violations=${last.violations}`)
        if (last.violations > maxViolations || !ctx.session.interrupt) throw new Error(PAUSE)
        last.violations++
        void ctx.session.interrupt({ sessionID, resume: false }).catch(() => log("interrupt failed"))
        return
      }
      const now = Date.now()
      const same = last && p.anchor?.id !== undefined && last.anchor === p.anchor.id
      // The first tool start is closer to the visible update than request start.
      const since = !p.rounds || !last ? now : same ? last.since : (last.firstToolAt ?? last.requested)
      const seconds = Math.floor((now - since) / 1000)
      const required = due(p.rounds, seconds) || !!last?.violations
      const firstUpdate = p.first && o.initialUpdate !== false
      const events = last?.events ?? emptyEvents()
      const state = bounded<State>(states, key, {
        user: p.user, anchor: p.anchor?.id, since, requested: now, due: required || firstUpdate,
        violations: last?.violations ?? 0, events: emptyEvents(), stage: events.stage ?? last?.stage,
        pending: same ? last?.pending : undefined,
      })
      if (o.milestoneUpdates !== false) {
        if (events.edits) state.pending = "文件修改工具已返回，请区分已写入和已验证。"
        if (events.checks) state.pending = "疑似构建或验证命令返回零退出码，请结合实际输出确认结果。"
        if (events.background) state.pending = "有工具转入后台，请区分已启动和已完成。"
        if (events.stage && events.stage !== last?.stage) state.pending = events.plan
      }
      const hints: string[] = []
      if (p.steer) hints.push("用户在工作中补充了消息。先简短回应并调整当前工作，保留仍适用的原目标。")
      else if (firstUpdate)
        hints.push("需要调用工具时，第一条可见正文必须先说明要解决的问题和第一步；只写在思考里无效。简单问答、单次查询和指定只输出结果时略过开场。")
      if (o.failureUpdates !== false && events.failures)
        hints.push(`上轮有 ${events.failures} 项工具异常或非零退出。先判断是否符合预期，若影响结论或造成阻塞，立即说明影响和调整。`)
      if ((seconds >= min || required) && state.pending) {
        hints.push(state.pending + " 有阶段性结果时简述变化。")
        state.pending = undefined
      }
      if (required) hints.push(guard ? REMINDER : NUDGE)
      else if (p.rounds && seconds >= Math.max(target, min)) hints.push("工作已经持续一段时间，有新信息时请主动更新。")
      else if (!p.first && seconds < min && !events.failures) hints.push("本阶段刚开始或刚汇报过，除非有关键变化，暂时保持安静。")
      log(`session=${sessionID} agent=${agent} rounds=${p.rounds} seconds≈${seconds} due=${required} failures=${events.failures}`)
      if (!Array.isArray(system)) return
      const text = [MARKER, RULE, ...hints].join("\n")
      const index = system.findIndex(part => part?.type === "text" && part.text?.startsWith(MARKER))
      if (index < 0) system.push({ type: "text", text })
      else system[index] = { type: "text", text }
    })

    async function verify(sessionID: string, messageID: string, key: string, state?: State) {
      let valid = false, missing = false
      try {
        const history = await ctx.session.context({ sessionID })
        let index = history.length - 1
        while (index >= 0 && (history[index].id !== messageID || history[index].type !== "assistant")) index--
        if (index < 0) throw new Error("missing message")
        const p = progress(history, index)
        if (!state) {
          const now = history[index].time?.created ?? Date.now()
          const t = p.anchor?.time
          const since = t?.streamed ?? t?.firstToken ?? t?.created ?? now
          if (!due(p.rounds, (now - since) / 1000)) return
          state = bounded(states, key, { user: p.user, anchor: p.anchor?.id, since, requested: now,
            due: true, violations: 0, events: emptyEvents() })
        }
        const { text } = classifyMessage(history[index])
        valid = !!text && (o.deduplicate === false || !p.previous.includes(text))
      } catch { missing = true }
      if (valid) {
        if (state) state.violations = 0
        return
      }
      if (!state) return "COMMENTARY_CONTEXT_MISSING: 无法核对进度，工具未执行。"
      const n = ++state.violations
      log(`blocked session=${sessionID} message=${messageID} attempt=${n}`)
      const reason = missing ? "无法读取当前回复。" : "没有在调用工具前提供新的有效进展。"
      const retry = n >= maxViolations ? PAUSE : n === 1
        ? "请在下条回复开头先用可见正文写明当前结论、阻塞或下一步后重试。能收尾就直接回答。"
        : "请按“已确认的事实 + 依据 + 下一步”组织正文，例如“测试复现了问题，我会检查失败路径”。请使用真实信息，勿照抄示例。"
      return `PROGRESS_REQUIRED (${n}/${maxViolations}): ${reason}本次工具未执行。${retry}`
    }

    await ctx.tool.hook("execute.before", async call => {
      const { sessionID, messageID, agent, id } = call
      if (!sessionID || !agent || !agents.has(agent)) return
      const key = sessionID + "/" + agent
      const state = states.get(key)
      const batch = sessionID + "/" + messageID
      if (guard && (!state || state.due)) {
        if (!messageID) throw new Error("COMMENTARY_CONTEXT_MISSING: 缺少回复 ID，工具未执行。")
        const decision = decisions.get(batch) ?? bounded(decisions, batch, verify(sessionID, messageID, key, state))
        const error = await decision
        if (error) throw new Error(error)
      }
      if (state) state.firstToolAt ??= Date.now()
      if (beat && messageID && id && !call.codemode) {
        const ids = active.get(batch) ?? bounded(active, batch, new Set<string>())
        ids.add(id)
        beat.start(sessionID, messageID)
      }
    })
    await ctx.tool.hook("execute.after", result => {
      const { sessionID, messageID, agent, id } = result
      if (!sessionID || !agent || !agents.has(agent)) return
      const batch = sessionID + "/" + messageID
      const ids = active.get(batch)
      if (ids && id && ids.delete(id) && !ids.size) {
        active.delete(batch)
        beat?.stop(batch)
      }
      const state = states.get(sessionID + "/" + agent)
      if (state) observe(state.events, result)
    })
    log(`registered guard=${guard} maxRounds=${maxRounds} maxSeconds=${maxSeconds} maxViolations=${maxViolations}`)
  },
}
