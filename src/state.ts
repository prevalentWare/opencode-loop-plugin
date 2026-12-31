import { randomUUID } from "node:crypto"
import { chmod, mkdir, link, readFile, readdir, rename, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, join } from "node:path"
import { Data, Effect, Schema } from "effect"

export type LoopStatus = "active" | "paused" | "stopped" | "completed"
export type LoopMode = "interval" | "dynamic"
export type LoopRunResult = "sent" | "skipped_busy" | "skipped_plan" | "failed"

export type SessionLease = {
  sessionID: string
  instanceID: string
  expiresAt: number
  revision: number
}

export type CreateLoopOptions = {
  prompt: string
  intervalMs?: number | null
  mode?: LoopMode
  maxRuns?: number | null
  agent?: string | null
  maxLoopsPerSession?: number | null
  keepAlive?: boolean
}

export type Loop = {
  id: string
  sessionID: string
  prompt: string
  mode: LoopMode
  keepAlive: boolean
  intervalMs: number | null
  status: LoopStatus
  createdAt: number
  updatedAt: number
  nextRunAt: number | null
  lastRunAt: number | null
  lastResult: LoopRunResult | null
  lastError: string | null
  consecutiveFailures: number
  nextRetryAt: number | null
  blockedReason: string | null
  lastReason: string | null
  runCount: number
  maxRuns: number | null
  agent: string | null
  stopReason: string | null
  ownerID: string | null
  ownerLeaseUntil: number | null
  ownerRevision: number
  runClaimToken: number
  scheduleRevision: number
}

export type LoopOwnerLease = { ownerID: string; ownerRevision: number; sessionLease?: SessionLease }
export type RunClaim = LoopOwnerLease & { claimToken: number; loop: LoopSnapshot }

type State = {
  version: 1
  loops: Record<string, Loop>
  sessionLeases: Record<string, SessionLease>
}

class StateReadError extends Data.TaggedError("StateReadError")<{
  readonly cause: unknown
}> {}

class StateDecodeError extends Data.TaggedError("StateDecodeError")<{
  readonly cause: unknown
}> {}

class StateWriteError extends Data.TaggedError("StateWriteError")<{
  readonly cause: unknown
}> {}

export const DEFAULT_MIN_INTERVAL_SECONDS = 30
export const DEFAULT_MAX_LOOPS_PER_SESSION = 5
export const MAX_PROMPT_CHARS = 4000
const MAX_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000

const NullableString = Schema.NullOr(Schema.String)
const NullableNumber = Schema.NullOr(Schema.Number)
const LoopSchema = Schema.Struct({
  id: Schema.String,
  sessionID: Schema.String,
  prompt: Schema.String,
  mode: Schema.optionalWith(Schema.Literal("interval", "dynamic"), { default: () => "interval" as const }),
  keepAlive: Schema.optionalWith(Schema.Boolean, { default: () => false }),
  intervalMs: NullableNumber,
  status: Schema.Literal("active", "paused", "stopped", "completed"),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
  nextRunAt: NullableNumber,
  lastRunAt: Schema.optionalWith(NullableNumber, { default: () => null }),
  lastResult: Schema.optionalWith(Schema.NullOr(Schema.Literal("sent", "skipped_busy", "skipped_plan", "failed")), {
    default: () => null,
  }),
  lastError: Schema.optionalWith(NullableString, { default: () => null }),
  consecutiveFailures: Schema.optionalWith(Schema.Number, { default: () => 0 }),
  nextRetryAt: Schema.optionalWith(NullableNumber, { default: () => null }),
  blockedReason: Schema.optionalWith(NullableString, { default: () => null }),
  lastReason: Schema.optionalWith(NullableString, { default: () => null }),
  runCount: Schema.optionalWith(Schema.Number, { default: () => 0 }),
  maxRuns: Schema.optionalWith(NullableNumber, { default: () => null }),
  agent: Schema.optionalWith(NullableString, { default: () => null }),
  stopReason: Schema.optionalWith(NullableString, { default: () => null }),
  ownerID: Schema.optionalWith(NullableString, { default: () => null }),
  ownerLeaseUntil: Schema.optionalWith(NullableNumber, { default: () => null }),
  ownerRevision: Schema.optionalWith(Schema.Number, { default: () => 0 }),
  runClaimToken: Schema.optionalWith(Schema.Number, { default: () => 0 }),
  scheduleRevision: Schema.optionalWith(Schema.Number, { default: () => 0 }),
})
const SessionLeaseSchema = Schema.Struct({
  sessionID: Schema.String,
  instanceID: Schema.String,
  expiresAt: Schema.Number,
  revision: Schema.Number,
})
const StateSchema = Schema.Struct({
  version: Schema.Literal(1),
  loops: Schema.Record({ key: Schema.String, value: LoopSchema }),
  sessionLeases: Schema.optionalWith(Schema.Record({ key: Schema.String, value: SessionLeaseSchema }), {
    default: () => ({}),
  }),
})

export type LoopSnapshot = Loop & {
  sampledAt: number
}

function defaultStateFile() {
  const dataHome =
    process.env.XDG_DATA_HOME ||
    (process.platform === "win32" && process.env.APPDATA ? process.env.APPDATA : join(homedir(), ".local", "share"))
  return join(dataHome, "opencode-loop-plugin", "loops.json")
}

export function statePath() {
  return process.env.OPENCODE_LOOP_STATE_PATH || defaultStateFile()
}

function now() {
  return Date.now()
}

function emptyState(): State {
  return { version: 1, loops: {}, sessionLeases: {} }
}

function isMissingStateFile(error: unknown) {
  return typeof error === "object" && error !== null && (error as NodeJS.ErrnoException).code === "ENOENT"
}

function mutableState(state: Schema.Schema.Type<typeof StateSchema>): State {
  return JSON.parse(JSON.stringify(state)) as State
}

function decodeState(value: unknown) {
  return Schema.decodeUnknown(StateSchema)(value).pipe(
    Effect.map(mutableState),
    Effect.mapError((cause) => new StateDecodeError({ cause })),
  )
}

function readStateEffect() {
  return Effect.tryPromise({
    try: () => readFile(statePath(), "utf8"),
    catch: (cause) => new StateReadError({ cause }),
  }).pipe(
    Effect.flatMap((raw) =>
      Effect.try({
        try: () => JSON.parse(raw) as unknown,
        catch: (cause) => new StateDecodeError({ cause }),
      }),
    ),
    Effect.flatMap(decodeState),
    Effect.catchAll((error) =>
      error._tag === "StateReadError" && isMissingStateFile(error.cause) ? Effect.succeed(emptyState()) : Effect.fail(error),
    ),
  )
}

function writeStateEffect(state: State, before: string | null) {
  return Effect.tryPromise({
    try: async () => {
      const contents = JSON.stringify(state, null, 2) + "\n"
      if (contents === before) return
      const file = statePath()
      await mkdir(dirname(file), { recursive: true, mode: 0o700 })
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
      await writeFile(tmp, contents, { mode: 0o600 })
      await rename(tmp, file)
      await chmod(file, 0o600).catch(() => undefined)
    },
    catch: (cause) => new StateWriteError({ cause }),
  })
}

async function readState(): Promise<State> {
  return Effect.runPromise(readStateEffect())
}

let mutationQueue: Promise<void> = Promise.resolve()

function enqueueMutation<T>(operation: () => Promise<T>) {
  const current = mutationQueue.then(operation, operation)
  mutationQueue = current.then(
    () => undefined,
    () => undefined,
  )
  return current
}

async function readRawState() {
  try {
    return await readFile(statePath(), "utf8")
  } catch (error) {
    if (isMissingStateFile(error)) return null
    throw error
  }
}

const LOCK_WAIT_MS = 30_000
const LOCK_RETRY_MS = 10
// Windows reports benign lock handoffs (delete-pending handles, antivirus
// scans) as EPERM/EBUSY/EACCES/ENOTEMPTY on open/link. Retry those briefly;
// anything longer is genuine contention (handled via the EEXIST path) or a
// persistent problem worth surfacing instead of hanging until the lock
// deadline.
const TRANSIENT_LOCK_CODES = new Set(["EPERM", "EBUSY", "EACCES", "ENOTEMPTY"])
const TRANSIENT_LOCK_BUDGET_MS = 5_000

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function isTransientLockError(error: unknown) {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string" &&
    TRANSIENT_LOCK_CODES.has(error.code)
  )
}

function processIsAlive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH"
  }
}

const pendingLockReleases = new Map<string, () => Promise<void>>()

async function retryLockOperation<T>(operation: () => Promise<T>, acquisitionDeadline = Infinity) {
  const deadline = Math.min(acquisitionDeadline, Date.now() + TRANSIENT_LOCK_BUDGET_MS)
  for (;;) {
    try {
      return await operation()
    } catch (error) {
      if (!isTransientLockError(error) || Date.now() >= deadline) throw error
      await sleep(LOCK_RETRY_MS)
    }
  }
}

function processLockRelease(lock: string, ownerPath: string, token: string) {
  let running: Promise<void> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const finish = () => {
    running ??= (async () => {
      await retryLockOperation(async () => {
        const current = await readFile(lock, "utf8").catch((error: unknown) => {
          if (isMissingStateFile(error)) return null
          throw error
        })
        if (current === token) await rm(lock, { force: true })
      })
      if (pendingLockReleases.get(lock) === finish) pendingLockReleases.delete(lock)
      if (timer) clearTimeout(timer)
      timer = undefined
      await rm(ownerPath, { force: true }).catch(() => undefined)
    })().finally(() => { running = undefined })
    return running
  }
  const release = async () => {
    try {
      await finish()
    } catch {
      // Keep the exact token available for recovery even while this pid lives.
      pendingLockReleases.set(lock, finish)
      if (!timer) {
        timer = setTimeout(() => { timer = undefined; void release() }, 1000)
        timer.unref?.()
      }
    }
  }
  return release
}

async function acquireProcessLock(lock: string, deadline: number): Promise<() => Promise<void>> {
  await pendingLockReleases.get(lock)?.()
  const token = `${process.pid}-${randomUUID()}`
  const ownerPath = `${lock}.owner.${token}`
  let acquired = false
  try {
    await retryLockOperation(async () => {
      // A failed create may leave a partial file at this attempt's unique path.
      await rm(ownerPath, { force: true })
      await writeFile(ownerPath, token, { mode: 0o600, flag: "wx" })
    }, deadline)
    for (;;) {
      if (Date.now() >= deadline) throw new Error("timed out waiting for the loop state lock")
      try {
        // Publish the complete identity atomically without requiring symlink privileges.
        await retryLockOperation(() => link(ownerPath, lock), deadline)
        acquired = true
        return processLockRelease(lock, ownerPath, token)
      } catch (error) {
        if (typeof error !== "object" || error === null || !("code" in error) || error.code !== "EEXIST") throw error
        try {
          const owner = await retryLockOperation(() => readFile(lock, "utf8"), deadline)
          const pid = Number(owner.split("-", 1)[0])
          if (/^\d+-[0-9a-f-]{36}$/.test(owner) && !processIsAlive(pid)) {
            const release = await acquireProcessLock(`${lock}.reclaim.${owner}`, deadline)
            try {
              await retryLockOperation(async () => {
                if (await readFile(lock, "utf8") === owner) {
                  await rm(lock, { force: true })
                  await rm(`${lock}.owner.${owner}`, { force: true })
                }
              }, deadline)
            } finally {
              await release()
            }
          }
        } catch (lockError) {
          if (!isMissingStateFile(lockError)) throw lockError
        }
        if (Date.now() >= deadline) throw new Error("timed out waiting for the loop state lock", { cause: error })
        await sleep(LOCK_RETRY_MS)
      }
    }
  } finally {
    if (!acquired) await rm(ownerPath, { force: true }).catch(() => undefined)
  }
}

async function sweepStaleOwnerFiles(lock: string) {
  // Contenders that crashed between creating their owner file and linking
  // leave orphans no other path removes. Reclaim only dead pids; a live
  // contender's file may be mid-link.
  try {
    const dir = dirname(lock)
    const prefix = `${basename(lock)}.owner.`
    const entries = await readdir(dir)
    for (const entry of entries) {
      if (!entry.startsWith(prefix)) continue
      const rest = entry.slice(prefix.length)
      if (!/^\d+-[0-9a-f-]{36}$/.test(rest)) continue
      const pid = Number(rest.split("-", 1)[0])
      if (pid === process.pid || processIsAlive(pid)) continue
      await rm(join(dir, entry), { force: true }).catch(() => undefined)
    }
  } catch {
    // Best-effort hygiene; lock acquisition proceeds regardless.
  }
}

async function acquireMutationLock() {
  const file = statePath()
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  await sweepStaleOwnerFiles(`${file}.lock`)
  return acquireProcessLock(`${file}.lock`, Date.now() + LOCK_WAIT_MS)
}

async function mutate<T>(fn: (state: State) => T | Promise<T>) {
  return enqueueMutation(async () => {
    // mkdir is atomic across processes. Holding this lock across the read,
    // predicate, and atomic rename makes conditional mutations true
    // compare-and-swap operations for every plugin context using this state.
    const release = await acquireMutationLock()
    try {
      const before = await readRawState()
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const state =
            before == null
              ? emptyState()
              : yield* Effect.try({
                  try: () => JSON.parse(before) as unknown,
                  catch: (cause) => new StateDecodeError({ cause }),
                }).pipe(Effect.flatMap(decodeState))
          const value = yield* Effect.tryPromise({
            try: () => Promise.resolve(fn(state)),
            catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
          })
          return { state, value }
        }),
      )
      await Effect.runPromise(writeStateEffect(result.state, before))
      return result.value
    } finally {
      await release()
    }
  })
}

const INTERVAL_PATTERN = /^(\d+(?:\.\d+)?)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$/i

const UNIT_MS: Record<string, number> = {
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
}

export function parseInterval(text: string, minSeconds = DEFAULT_MIN_INTERVAL_SECONDS) {
  const match = INTERVAL_PATTERN.exec(text.trim())
  if (!match) {
    throw new Error(`invalid interval "${text}"; use a number followed by s, m, h, or d (for example "30s", "10m", "1h", "1d")`)
  }
  const amount = Number(match[1])
  const unit = match[2]!.charAt(0).toLowerCase()
  const ms = Math.round(amount * UNIT_MS[unit]!)
  const minMs = Math.max(0, minSeconds) * 1000
  if (!Number.isFinite(ms) || ms <= 0) throw new Error(`invalid interval "${text}"; the amount must be greater than zero`)
  if (ms < minMs) throw new Error(`interval "${text}" is below the minimum of ${minSeconds} seconds`)
  if (ms > MAX_INTERVAL_MS) throw new Error(`interval "${text}" is above the maximum of 7 days`)
  return ms
}

export function formatInterval(ms: number | null) {
  if (ms == null) return "dynamic"
  const units: [number, string][] = [
    [86_400_000, "d"],
    [3_600_000, "h"],
    [60_000, "m"],
    [1000, "s"],
  ]
  for (const [size, suffix] of units) {
    if (ms >= size && ms % size === 0) return `${ms / size}${suffix}`
  }
  return `${Math.round(ms / 1000)}s`
}

export function generateLoopID() {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789"
  let suffix = ""
  for (let index = 0; index < 5; index += 1) {
    suffix += alphabet[Math.floor(Math.random() * alphabet.length)]
  }
  return `loop_${suffix}`
}

export function validatePrompt(prompt: string) {
  const value = prompt.trim()
  if (!value) throw new Error("loop instruction must not be empty")
  if ([...value].length > MAX_PROMPT_CHARS) throw new Error(`loop instruction must be at most ${MAX_PROMPT_CHARS} characters`)
  return value
}

function positiveIntegerOrNull(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null
}

function isOpen(status: LoopStatus) {
  return status === "active" || status === "paused"
}

export function snapshot(loop: Loop): LoopSnapshot {
  return { ...loop, sampledAt: now() }
}

function requireLoop(state: State, loopID: string) {
  const loop = state.loops[loopID]
  if (!loop) throw new Error(`no loop found with id "${loopID}"`)
  return loop
}

export async function createLoop(sessionID: string, options: CreateLoopOptions) {
  const prompt = validatePrompt(options.prompt)
  const mode: LoopMode = options.mode === "dynamic" ? "dynamic" : "interval"
  const keepAlive = options.keepAlive === true
  // A keep-alive future needs a self-sufficient heartbeat. Dynamic pacing puts
  // the next run in the agent's hands every turn, so one missed reschedule
  // would end the very future the flag promises to hold open.
  if (keepAlive && mode !== "interval") throw new Error("keep-alive loops require a fixed interval")
  const intervalMs = mode === "interval" ? positiveIntegerOrNull(options.intervalMs) : null
  if (mode === "interval" && intervalMs == null) throw new Error("interval loops require a positive interval")
  const maxRuns = positiveIntegerOrNull(options.maxRuns)
  const maxLoops = positiveIntegerOrNull(options.maxLoopsPerSession) ?? DEFAULT_MAX_LOOPS_PER_SESSION
  const agent = typeof options.agent === "string" && options.agent.trim() ? options.agent.trim() : null
  return mutate((state) => {
    const open = Object.values(state.loops).filter((loop) => loop.sessionID === sessionID && isOpen(loop.status))
    if (open.length >= maxLoops) {
      throw new Error(`this session already has ${open.length} open loop(s); stop one before creating another (limit ${maxLoops})`)
    }
    let id = generateLoopID()
    while (state.loops[id]) id = generateLoopID()
    const timestamp = now()
    const loop: Loop = {
      id,
      sessionID,
      prompt,
      mode,
      keepAlive,
      intervalMs,
      status: "active",
      createdAt: timestamp,
      updatedAt: timestamp,
      nextRunAt: mode === "interval" ? timestamp + intervalMs! : null,
      lastRunAt: null,
      lastResult: null,
      lastError: null,
      consecutiveFailures: 0,
      nextRetryAt: null,
      blockedReason: null,
      lastReason: null,
      runCount: 0,
      maxRuns,
      agent,
      stopReason: null,
      ownerID: null,
      ownerLeaseUntil: null,
      ownerRevision: 0,
      runClaimToken: 0,
      scheduleRevision: 0,
    }
    state.loops[id] = loop
    return snapshot(loop)
  })
}

export async function getLoop(loopID: string) {
  const state = await readState()
  const loop = state.loops[loopID]
  return loop ? snapshot(loop) : null
}

function validLeaseMs(value: number) {
  const leaseMs = positiveIntegerOrNull(Math.round(value))
  if (leaseMs == null) throw new Error("session lease must be a positive number of milliseconds")
  return leaseMs
}

/** Atomically acquires an absent/expired lease, or renews this instance's lease. */
export async function acquireSessionLease(sessionID: string, instanceID: string, leaseMs: number) {
  const duration = validLeaseMs(leaseMs)
  return mutate((state) => {
    const timestamp = now()
    const current = state.sessionLeases[sessionID]
    if (current && current.instanceID !== instanceID && current.expiresAt > timestamp) return null
    const lease: SessionLease = {
      sessionID,
      instanceID,
      expiresAt: timestamp + duration,
      revision: current?.instanceID === instanceID && current.expiresAt > timestamp
        ? current.revision
        : (current?.revision ?? 0) + 1,
    }
    state.sessionLeases[sessionID] = lease
    return { ...lease }
  })
}

/** Renews only the exact lease revision previously returned to this instance. */
export async function renewSessionLease(sessionID: string, instanceID: string, revision: number, leaseMs: number, recoverExpired = false) {
  const renewed = await renewSessionLeases([{ sessionID, instanceID, revision }], leaseMs, recoverExpired)
  return renewed.get(sessionID) ?? null
}

/** Renew a heartbeat in one locked mutation, fencing each session independently. */
export async function renewSessionLeases(
  leases: readonly Pick<SessionLease, "sessionID" | "instanceID" | "revision">[],
  leaseMs: number,
  recoverExpired = false,
) {
  const duration = validLeaseMs(leaseMs)
  const renewed = new Map<string, SessionLease>()
  if (!leases.length) return renewed
  return mutate((state) => {
    const timestamp = now()
    for (const { sessionID, instanceID, revision } of leases) {
      const current = state.sessionLeases[sessionID]
      if (!current || current.instanceID !== instanceID || current.revision !== revision) continue
      if (current.expiresAt <= timestamp) {
        if (!recoverExpired) continue
        current.revision += 1
      }
      current.expiresAt = timestamp + duration
      renewed.set(sessionID, { ...current })
    }
    return renewed
  })
}

/** Checks persisted ownership without extending it. */
export async function ownsSessionLease(sessionID: string, instanceID: string, revision: number) {
  const state = await readState()
  const lease = state.sessionLeases[sessionID]
  return Boolean(lease && lease.instanceID === instanceID && lease.revision === revision && lease.expiresAt > now())
}

/** Releases only the exact lease held by this instance; stale owners are no-ops. */
export async function releaseSessionLease(sessionID: string, instanceID: string, revision: number) {
  return mutate((state) => {
    const current = state.sessionLeases[sessionID]
    if (!current || current.instanceID !== instanceID || current.revision !== revision) return false
    // Retain the epoch so reacquiring with the same instance ID cannot revive old claims.
    current.expiresAt = 0
    return true
  })
}

export async function claimDueRun(loopID: string, leaseMs: number) {
  const lease = positiveIntegerOrNull(Math.round(leaseMs))
  if (lease == null) throw new Error("run claim lease must be a positive number of milliseconds")
  return mutate((state) => {
    const loop = requireLoop(state, loopID)
    const timestamp = now()
    if (loop.status !== "active" || loop.nextRunAt == null || loop.nextRunAt > timestamp) return null
    loop.nextRunAt = timestamp + lease
    loop.updatedAt = timestamp
    return snapshot(loop)
  })
}

/** Acquire or renew the scheduler-owner lease without changing the run schedule. */
export async function acquireLoopOwner(loopID: string, ownerID: string, leaseMs: number, sessionLease?: SessionLease) {
  const lease = positiveIntegerOrNull(Math.round(leaseMs))
  if (!ownerID.trim()) throw new Error("loop owner id must not be empty")
  if (lease == null) throw new Error("owner lease must be a positive number of milliseconds")
  return mutate((state) => {
    const loop = requireLoop(state, loopID)
    const timestamp = now()
    if (loop.status !== "active" || (sessionLease && !matchesSessionLease(state, sessionLease, timestamp))) return null
    if (loop.ownerID !== ownerID && loop.ownerLeaseUntil != null && loop.ownerLeaseUntil > timestamp) return null
    if (loop.ownerID !== ownerID) loop.ownerRevision += 1
    loop.ownerID = ownerID
    loop.ownerLeaseUntil = timestamp + lease
    loop.updatedAt = timestamp
    return { ownerID, ownerRevision: loop.ownerRevision, ...(sessionLease ? { sessionLease } : {}) } satisfies LoopOwnerLease
  })
}

/** Claim a due run only while the supplied fencing lease is still current. */
export async function claimDueRunOwned(loopID: string, owner: LoopOwnerLease, leaseMs: number): Promise<RunClaim | null> {
  const lease = positiveIntegerOrNull(Math.round(leaseMs))
  if (lease == null) throw new Error("run claim lease must be a positive number of milliseconds")
  return mutate((state) => {
    const loop = requireLoop(state, loopID)
    const timestamp = now()
    if (!matchesOwner(loop, owner, state, timestamp)) return null
    if (loop.status !== "active" || loop.nextRunAt == null || loop.nextRunAt > timestamp) return null
    loop.runClaimToken += 1
    loop.nextRunAt = timestamp + lease
    loop.updatedAt = timestamp
    return { ...owner, claimToken: loop.runClaimToken, loop: snapshot(loop) }
  })
}

function matchesSessionLease(state: State, expected: SessionLease, timestamp = now()) {
  const current = state.sessionLeases[expected.sessionID]
  return current != null && current.instanceID === expected.instanceID &&
    current.revision === expected.revision && current.expiresAt > timestamp
}

function matchesOwner(loop: Loop, owner: LoopOwnerLease, state: State, timestamp = now()) {
  return loop.ownerID === owner.ownerID && loop.ownerRevision === owner.ownerRevision &&
    (loop.ownerLeaseUntil ?? 0) > timestamp &&
    (!owner.sessionLease || (owner.sessionLease.sessionID === loop.sessionID && matchesSessionLease(state, owner.sessionLease, timestamp)))
}

function matchesClaim(loop: Loop, claim: RunClaim, state: State, timestamp = now()) {
  return matchesOwner(loop, claim, state, timestamp) && loop.runClaimToken === claim.claimToken
}

export async function confirmRunClaim(loopID: string, claim: RunClaim) {
  const state = await readState()
  const loop = state.loops[loopID]
  return loop != null && loop.status === "active" && loop.scheduleRevision === claim.loop.scheduleRevision &&
    matchesClaim(loop, claim, state) ? snapshot(loop) : null
}

export async function listLoops(sessionID?: string) {
  const state = await readState()
  return Object.values(state.loops)
    .filter((loop) => sessionID == null || loop.sessionID === sessionID)
    .sort((a, b) => a.createdAt - b.createdAt)
    .map(snapshot)
}

export async function openLoops(sessionID?: string) {
  const loops = await listLoops(sessionID)
  return loops.filter((loop) => isOpen(loop.status))
}

export async function activeLoops(sessionID?: string) {
  const loops = await listLoops(sessionID)
  return loops.filter((loop) => loop.status === "active")
}

export async function pauseLoop(loopID: string) {
  return mutate((state) => {
    const loop = requireLoop(state, loopID)
    if (loop.status !== "active") throw new Error(`loop "${loopID}" is ${loop.status}; only active loops can be paused`)
    loop.status = "paused"
    loop.runClaimToken += 1
    loop.nextRunAt = null
    loop.nextRetryAt = null
    loop.stopReason = "paused"
    loop.updatedAt = now()
    return snapshot(loop)
  })
}

export async function resumeLoop(loopID: string) {
  return mutate((state) => {
    const loop = requireLoop(state, loopID)
    if (loop.status !== "paused") throw new Error(`loop "${loopID}" is ${loop.status}; only paused loops can be resumed`)
    const timestamp = now()
    loop.status = "active"
    loop.runClaimToken += 1
    loop.stopReason = null
    loop.blockedReason = null
    loop.consecutiveFailures = 0
    loop.nextRetryAt = null
    loop.nextRunAt = loop.mode === "interval" ? timestamp + loop.intervalMs! : timestamp
    loop.updatedAt = timestamp
    return snapshot(loop)
  })
}

export async function stopLoop(loopID: string, reason?: string | null) {
  return mutate((state) => {
    const loop = requireLoop(state, loopID)
    if (!isOpen(loop.status)) throw new Error(`loop "${loopID}" is already ${loop.status}`)
    loop.status = "stopped"
    loop.nextRunAt = null
    loop.nextRetryAt = null
    loop.stopReason = typeof reason === "string" && reason.trim() ? reason.trim().slice(0, 400) : "stopped"
    loop.updatedAt = now()
    return snapshot(loop)
  })
}

export async function stopLoopIfUnchanged(
  loopID: string,
  expectedUpdatedAt: number,
  reason: string,
  sessionLease?: SessionLease,
  expectedScheduleRevision?: number,
) {
  return mutate((state) => {
    const loop = state.loops[loopID]
    if (!loop || (sessionLease && (sessionLease.sessionID !== loop.sessionID || !matchesSessionLease(state, sessionLease)))) return null
    if (
      loop.updatedAt !== expectedUpdatedAt ||
      (expectedScheduleRevision !== undefined && loop.scheduleRevision !== expectedScheduleRevision) ||
      loop.status !== "active" ||
      loop.mode !== "dynamic" ||
      loop.nextRunAt != null
    ) {
      return null
    }
    loop.status = "stopped"
    loop.stopReason = reason.trim().slice(0, 400) || "stopped"
    loop.updatedAt = now()
    return snapshot(loop)
  })
}

export async function rescheduleDynamicIfUnchanged(
  loopID: string,
  expectedUpdatedAt: number,
  delayMs: number,
  reason: string,
  sessionLease?: SessionLease,
) {
  const delay = positiveIntegerOrNull(Math.round(delayMs))
  if (delay == null) throw new Error("delay must be a positive number of milliseconds")
  return mutate((state) => {
    const loop = state.loops[loopID]
    if (!loop || (sessionLease && (sessionLease.sessionID !== loop.sessionID || !matchesSessionLease(state, sessionLease)))) return null
    if (
      loop.updatedAt !== expectedUpdatedAt ||
      loop.status !== "active" ||
      loop.mode !== "dynamic" ||
      loop.nextRunAt != null
    ) {
      return null
    }
    loop.scheduleRevision += 1
    loop.nextRunAt = now() + delay
    loop.nextRetryAt = null
    loop.lastReason = reason.trim().slice(0, 400) || loop.lastReason
    loop.updatedAt = now()
    return snapshot(loop)
  })
}

export async function stopLoopsForSession(sessionID: string, reason: string) {
  return mutate((state) => {
    const stopped: LoopSnapshot[] = []
    for (const loop of Object.values(state.loops)) {
      if (loop.sessionID !== sessionID || !isOpen(loop.status)) continue
      loop.status = "stopped"
      loop.nextRunAt = null
      loop.nextRetryAt = null
      loop.stopReason = reason
      loop.updatedAt = now()
      stopped.push(snapshot(loop))
    }
    return stopped
  })
}

export async function clearClosedLoops(sessionID: string) {
  return mutate((state) => {
    let cleared = 0
    for (const [id, loop] of Object.entries(state.loops)) {
      if (loop.sessionID !== sessionID || isOpen(loop.status)) continue
      delete state.loops[id]
      cleared += 1
    }
    return cleared
  })
}

export async function scheduleNextRun(loopID: string, delayMs: number, reason?: string | null) {
  const delay = positiveIntegerOrNull(Math.round(delayMs))
  if (delay == null) throw new Error("delay must be a positive number of milliseconds")
  return mutate((state) => {
    const loop = requireLoop(state, loopID)
    if (loop.status !== "active") throw new Error(`loop "${loopID}" is ${loop.status}; only active loops can be scheduled`)
    const timestamp = now()
    loop.scheduleRevision += 1
    loop.nextRunAt = timestamp + delay
    loop.nextRetryAt = null
    loop.lastReason = typeof reason === "string" && reason.trim() ? reason.trim().slice(0, 400) : loop.lastReason
    loop.updatedAt = timestamp
    return snapshot(loop)
  })
}

export async function recordRunSent(loopID: string) {
  return mutate((state) => {
    const loop = requireLoop(state, loopID)
    if (loop.status !== "active") return snapshot(loop)
    const timestamp = now()
    loop.runCount += 1
    loop.lastRunAt = timestamp
    loop.lastResult = "sent"
    loop.lastError = null
    loop.consecutiveFailures = 0
    loop.nextRetryAt = null
    loop.blockedReason = null
    loop.updatedAt = timestamp
    if (loop.maxRuns != null && loop.runCount >= loop.maxRuns) {
      loop.status = "completed"
      loop.nextRunAt = null
      loop.stopReason = `max runs reached (${loop.maxRuns})`
    } else if (loop.mode === "interval") {
      loop.nextRunAt = timestamp + loop.intervalMs!
    } else {
      loop.nextRunAt = null
    }
    return snapshot(loop)
  })
}

export async function recordRunSentClaimed(loopID: string, claim: RunClaim) {
  return mutate((state) => {
    const loop = requireLoop(state, loopID)
    if (!matchesClaim(loop, claim, state) || loop.status !== "active") return null
    const rescheduled = loop.scheduleRevision !== claim.loop.scheduleRevision
    const timestamp = now()
    loop.runCount += 1
    loop.lastRunAt = timestamp
    loop.lastResult = "sent"
    loop.lastError = null
    loop.consecutiveFailures = 0
    loop.nextRetryAt = null
    loop.blockedReason = null
    loop.updatedAt = timestamp
    if (loop.maxRuns != null && loop.runCount >= loop.maxRuns) {
      loop.status = "completed"
      loop.nextRunAt = null
      loop.stopReason = `max runs reached (${loop.maxRuns})`
    } else if (!rescheduled) loop.nextRunAt = loop.mode === "interval" ? timestamp + loop.intervalMs! : null
    return snapshot(loop)
  })
}

export async function recordRunDeferred(loopID: string, result: "skipped_busy" | "skipped_plan", retryDelayMs: number) {
  return mutate((state) => {
    const loop = requireLoop(state, loopID)
    if (loop.status !== "active") return snapshot(loop)
    const timestamp = now()
    loop.lastResult = result
    loop.nextRetryAt = null
    loop.nextRunAt = timestamp + Math.max(0, Math.round(retryDelayMs))
    loop.updatedAt = timestamp
    return snapshot(loop)
  })
}

/**
 * Records a provider/model injection failure. Retries use exponential backoff,
 * capped by maxRetryDelayMs; after maxConsecutiveFailures the loop is paused.
 * `error` is deliberately reduced to a fixed category so provider responses,
 * credentials, prompts, and session data can never enter persisted state.
 */
export async function recordRunFailed(
  loopID: string,
  _error: string,
  retryDelayMs: number,
  maxConsecutiveFailures = 5,
  maxRetryDelayMs = 60 * 60 * 1000,
) {
  return mutate((state) => {
    const loop = requireLoop(state, loopID)
    const timestamp = now()
    loop.lastResult = "failed"
    loop.lastError = "provider/model request failed"
    loop.consecutiveFailures += 1
    loop.updatedAt = timestamp
    if (loop.status === "active") {
      if (loop.consecutiveFailures >= Math.max(1, Math.round(maxConsecutiveFailures))) {
        loop.status = "paused"
        loop.nextRunAt = null
        loop.nextRetryAt = null
        loop.blockedReason = `paused after ${loop.consecutiveFailures} consecutive provider/model failures`
        loop.stopReason = loop.blockedReason
      } else {
        const baseDelay = Math.max(1, Math.round(retryDelayMs))
        const cap = Math.max(1, Math.round(maxRetryDelayMs))
        const delay = Math.min(cap, baseDelay * 2 ** (loop.consecutiveFailures - 1))
        loop.nextRetryAt = timestamp + delay
        loop.nextRunAt = loop.nextRetryAt
        loop.blockedReason = null
      }
    }
    return snapshot(loop)
  })
}

export async function recordRunFailedClaimed(
  loopID: string,
  claim: RunClaim,
  _error: string,
  retryDelayMs: number,
  maxConsecutiveFailures = 5,
  maxRetryDelayMs = 60 * 60 * 1000,
) {
  return mutate((state) => {
    const loop = requireLoop(state, loopID)
    if (!matchesClaim(loop, claim, state) || loop.status !== "active") return null
    const timestamp = now()
    loop.lastResult = "failed"
    loop.lastError = "provider/model request failed"
    loop.consecutiveFailures += 1
    loop.updatedAt = timestamp
    if (loop.consecutiveFailures >= Math.max(1, Math.round(maxConsecutiveFailures))) {
      loop.status = "paused"
      loop.nextRunAt = null
      loop.nextRetryAt = null
      loop.blockedReason = `paused after ${loop.consecutiveFailures} consecutive provider/model failures`
      loop.stopReason = loop.blockedReason
    } else {
      const baseDelay = Math.max(1, Math.round(retryDelayMs))
      const cap = Math.max(1, Math.round(maxRetryDelayMs))
      const delay = Math.min(cap, baseDelay * 2 ** (loop.consecutiveFailures - 1))
      loop.nextRetryAt = timestamp + delay
      loop.nextRunAt = loop.nextRetryAt
      loop.blockedReason = null
    }
    return snapshot(loop)
  })
}

export async function recordRunDeferredClaimed(
  loopID: string,
  claim: RunClaim,
  result: "skipped_busy" | "skipped_plan",
  retryDelayMs: number,
) {
  return mutate((state) => {
    const loop = requireLoop(state, loopID)
    if (!matchesClaim(loop, claim, state) || loop.status !== "active") return null
    const timestamp = now()
    loop.lastResult = result
    loop.nextRetryAt = null
    loop.nextRunAt = timestamp + Math.max(0, Math.round(retryDelayMs))
    loop.updatedAt = timestamp
    return snapshot(loop)
  })
}

export async function stopLoopClaimed(loopID: string, claim: RunClaim, reason?: string | null) {
  return mutate((state) => {
    const loop = requireLoop(state, loopID)
    if (!matchesClaim(loop, claim, state) || !isOpen(loop.status)) return null
    loop.status = "stopped"
    loop.nextRunAt = null
    loop.nextRetryAt = null
    loop.stopReason = typeof reason === "string" && reason.trim() ? reason.trim().slice(0, 400) : "stopped"
    loop.updatedAt = now()
    return snapshot(loop)
  })
}

export function formatLoop(loop: LoopSnapshot) {
  const parts = [
    `${loop.id} [${loop.status}]`,
    loop.mode === "interval" ? `every ${formatInterval(loop.intervalMs)}` : "dynamic pacing",
    `runs ${loop.runCount}${loop.maxRuns == null ? "" : `/${loop.maxRuns}`}`,
  ]
  if (loop.nextRunAt != null) parts.push(`next ${new Date(loop.nextRunAt).toISOString()}`)
  else if (loop.status === "active" && loop.mode === "dynamic") parts.push("next run not scheduled yet")
  if (loop.lastResult) parts.push(`last ${loop.lastResult}`)
  if (loop.stopReason && loop.status !== "active") parts.push(`reason: ${loop.stopReason}`)
  const summary = loop.prompt.replace(/\s+/g, " ").slice(0, 120)
  return `${parts.join(", ")} - ${summary}`
}

export function formatLoops(loops: LoopSnapshot[]) {
  if (loops.length === 0) return "No loops exist for this session."
  return loops.map(formatLoop).join("\n")
}
