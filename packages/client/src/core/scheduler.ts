import { PredictionCoordinator } from "./coordinator";
import type {
  PredictionCandidate,
  PredictionCalibrationController,
  PredictionHandle,
  PredictionLoader,
  PredictionScheduleOptions,
  PredictionSchedulerCancellationReason,
  PredictionSchedulerEvent,
  PredictionSchedulerEventListener,
  PredictionSchedulerStartMode,
  PredictionScheduledTask,
  PredictionSchedulerOptions,
  PredictionSchedulerRuntime,
  ScheduledPrediction,
  ScheduledPredictionStatus,
} from "./types";

const DEFAULT_IDLE_TIMEOUT_MS = 2_500;

const SYSTEM_RUNTIME: PredictionSchedulerRuntime = {
  now: () => Date.now(),
  schedule(delayMs, task) {
    const timer = setTimeout(task, delayMs);
    return { cancel: () => clearTimeout(timer) };
  },
  scheduleIdle(_timeoutMs, task) {
    const timer = setTimeout(task, 0);
    return { cancel: () => clearTimeout(timer) };
  },
};

interface Claim {
  candidate: Readonly<PredictionCandidate>;
  loader: PredictionLoader;
  options: RequiredScheduleOptions;
  eligibleAt: number;
  forceAt: number | undefined;
  calibration: PredictionCalibrationController | undefined;
  urgent: boolean;
}
interface ScheduledRecord extends Claim {
  readonly claims: Set<Claim>;
  owner: Claim;
  revision: number;
  readonly sequence: number;
  readonly started: Promise<PredictionHandle | null>;
  readonly resolveStarted: (handle: PredictionHandle | null) => void;
  status: ScheduledPredictionStatus;
  starting: boolean;
  prediction: PredictionHandle | undefined;
}

interface RequiredScheduleOptions {
  delayMs: number;
  idle: boolean;
  idleTimeoutMs: number;
  maxDeferMs: number | undefined;
  allowDuringForeground: boolean;
}

/**
 * Coordinates prediction admission with host activity and environment state.
 *
 * The host owns the signals: call setForegroundActivity as requests start and
 * settle, and setEnvironmentAllowed when visibility or network policy changes.
 * The scheduler owns defer ceilings, idle starts, direct-intent escalation,
 * priority ordering, and pending-work deduplication.
 */
export class PredictionScheduler {
  readonly #coordinator: PredictionCoordinator;
  readonly #ownsCoordinator: boolean;
  readonly #runtime: PredictionSchedulerRuntime;
  readonly #calibration: PredictionCalibrationController | undefined;
  readonly #onEvent: PredictionSchedulerEventListener | undefined;
  readonly #listeners = new Set<PredictionSchedulerEventListener>();
  readonly #pending = new Map<string, ScheduledRecord>();
  #foregroundActivity: number;
  #environmentAllowed: boolean;
  #sequence = 0;
  #wakeAt = Infinity;
  readonly #maxPending: number;
  readonly #timeout: number;
  #wakeTask: PredictionScheduledTask | null = null;
  #idleTask: PredictionScheduledTask | null = null;
  #idleRecord: ScheduledRecord | null = null;
  readonly #promote: boolean;
  #disposed = false;

  constructor(options: PredictionSchedulerOptions = {}) {
    this.#promote = options.promoteIntent ?? true;
    this.#maxPending = nonNegativeInteger(options.maxPending ?? 64, "maxPending");
    this.#timeout = nonNegativeFinite(
      options.calibrationTimeoutMs ?? 8,
      "calibrationTimeoutMs",
    );
    this.#runtime = options.runtime ?? SYSTEM_RUNTIME;
    this.#coordinator =
      options.coordinator ??
      new PredictionCoordinator({
        ...options.coordinatorOptions,
        runtime: this.#runtime,
      });
    this.#ownsCoordinator = options.coordinator === undefined;
    this.#calibration = options.calibration;
    this.#onEvent = options.onEvent;
    this.#environmentAllowed = options.environmentAllowed ?? true;
    this.#foregroundActivity = nonNegativeInteger(
      options.foregroundActivity ?? 0,
      "foregroundActivity",
    );
  }

  get coordinator(): PredictionCoordinator {
    return this.#coordinator;
  }

  get foregroundActivity(): number {
    return this.#foregroundActivity;
  }

  get environmentAllowed(): boolean {
    return this.#environmentAllowed;
  }

  schedule(
    candidateInput: PredictionCandidate,
    loader: PredictionLoader,
    scheduleOptions: PredictionScheduleOptions = {},
  ): ScheduledPrediction {
    if (this.#disposed) return cancelledSchedule(candidateInput);
    const existing = this.#pending.get(candidateInput.key);
    const options = normalizeScheduleOptions(scheduleOptions);
    const scheduledAt = this.#runtime.now();
    const candidate = Object.freeze({ ...candidateInput });
    let calibration = this.#calibration;
    try {
      calibration = calibration?.capture?.(candidate) ?? calibration;
    } catch {
      calibration = undefined;
    }
    const claim: Claim = {
      candidate,
      loader,
      options,
      eligibleAt: scheduledAt + options.delayMs,
      forceAt:
        options.maxDeferMs === undefined ? undefined : scheduledAt + options.maxDeferMs,
      calibration,
      urgent: false,
    };
    if (existing) {
      // The pending limit counts distinct keys. Even a single slot can be promoted.
      if (existing.claims.size >= 64) return cancelledSchedule(candidate);
      this.#emit({ type: "schedule_deduplicated", at: scheduledAt, candidate });
      existing.claims.add(claim);
      this.#choose(existing);
      return this.#handle(existing, claim);
    }
    if (this.#pending.size >= this.#maxPending) {
      const last = [...this.#pending.values()].sort(compareRecords).at(-1);
      if (
        !last ||
        last.urgent ||
        (last.candidate.priority ?? 0) >= (candidate.priority ?? 0)
      )
        return cancelledSchedule(candidate);
      this.#cancelPending(last, "cancelled_by_host");
    }
    let resolveStarted!: (handle: PredictionHandle | null) => void;
    const started = new Promise<PredictionHandle | null>((resolve) => {
      resolveStarted = resolve;
    });
    const record: ScheduledRecord = {
      ...claim,
      owner: claim,
      claims: new Set([claim]),
      revision: 0,
      sequence: this.#sequence++,
      started,
      resolveStarted,
      status: "pending",
      starting: false,
      prediction: undefined,
    };
    this.#pending.set(record.candidate.key, record);
    this.#emit({
      type: "scheduled",
      at: scheduledAt,
      candidate: record.candidate,
      options: record.options,
      eligibleAt: record.eligibleAt,
      ...(record.forceAt === undefined ? {} : { forceAt: record.forceAt }),
    });
    if (record.eligibleAt < this.#wakeAt || (record.forceAt ?? Infinity) < this.#wakeAt)
      this.#pump();
    return this.#handle(record, claim);
  }

  setForegroundActivity(count: number): void {
    const previous = this.#foregroundActivity;
    this.#foregroundActivity = nonNegativeInteger(count, "foregroundActivity");
    this.#emit({
      type: "foreground_activity_changed",
      at: this.#runtime.now(),
      count: this.#foregroundActivity,
    });
    if (count > 0) this.#cancelIdle();
    if (previous > 0 && count === 0) {
      const now = this.#runtime.now();
      for (const record of this.#pending.values()) {
        for (const claim of record.claims)
          if (!claim.urgent && claim.options.idle && claim.forceAt === undefined)
            claim.eligibleAt = now + claim.options.delayMs;
        record.eligibleAt = record.owner.eligibleAt;
      }
    }
    this.#pump();
  }

  setEnvironmentAllowed(allowed: boolean): void {
    const becameAllowed = allowed && !this.#environmentAllowed;
    this.#environmentAllowed = allowed;
    this.#emit({
      type: "environment_changed",
      at: this.#runtime.now(),
      allowed,
    });
    if (!allowed) this.#cancelIdle();
    if (becameAllowed) {
      const now = this.#runtime.now();
      for (const record of this.#pending.values()) {
        for (const claim of record.claims) {
          if (claim.urgent) continue;
          claim.eligibleAt = now + claim.options.delayMs;
          if (claim.options.maxDeferMs !== undefined)
            claim.forceAt = now + claim.options.maxDeferMs;
        }
        Object.assign(record, record.owner);
      }
    }
    this.#pump();
  }

  cancel(key: string, options?: { pendingOnly?: boolean }): void {
    const record = this.#pending.get(key);
    if (record) {
      this.#cancelPending(record, "cancelled_by_host");
      return;
    }
    this.#coordinator.cancel(key, options);
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#cancelWake();
    this.#cancelIdle();
    for (const record of [...this.#pending.values()]) {
      this.#cancelPending(record, "scheduler_disposed");
    }
    if (this.#ownsCoordinator) this.#coordinator.dispose();
  }

  subscribe(listener: PredictionSchedulerEventListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #choose(record: ScheduledRecord): void {
    let best: Claim | undefined;
    for (const c of record.claims) {
      if (!this.#promote && best && !c.urgent) continue;
      if (
        !best ||
        Number(c.urgent) > Number(best.urgent) ||
        (c.urgent === best.urgent &&
          ((c.candidate.priority ?? 0) > (best.candidate.priority ?? 0) ||
            ((c.candidate.priority ?? 0) === (best.candidate.priority ?? 0) &&
              c.eligibleAt < best.eligibleAt)))
      )
        best = c;
    }
    if (!best || (record.owner === best && record.urgent === best.urgent)) return;
    this.#cancelIdleFor(record);
    record.revision++;
    record.starting = false;
    record.owner = best;
    Object.assign(record, best);
    this.#pump();
  }

  #handle(record: ScheduledRecord, claim: Claim): ScheduledPrediction {
    return {
      get candidate() {
        return claim.candidate;
      },
      get status() {
        return record.claims.has(claim) ? record.status : "cancelled";
      },
      started: record.started,
      startNow: () => {
        if (record.status !== "pending" || !record.claims.has(claim)) return;
        claim.urgent = true;
        this.#emit({
          type: "schedule_escalated",
          at: this.#runtime.now(),
          candidate: claim.candidate,
        });
        this.#choose(record);
      },
      cancel: () => {
        if (!record.claims.delete(claim)) return;
        if (record.claims.size) {
          if (record.status === "pending") this.#choose(record);
          return;
        }
        if (record.status === "pending")
          this.#cancelPending(record, "cancelled_by_host");
        else record.prediction?.cancel();
      },
    };
  }

  #pump(): void {
    if (this.#disposed || !this.#environmentAllowed) {
      this.#cancelWake();
      return;
    }

    const now = this.#runtime.now();
    const records = [...this.#pending.values()].sort(compareRecords);
    let nextWakeAt = Number.POSITIVE_INFINITY;

    for (const record of records) {
      if (record.status !== "pending" || record.starting) {
        continue;
      }

      if (
        !record.urgent &&
        now < Math.min(record.eligibleAt, record.forceAt ?? Infinity)
      ) {
        nextWakeAt = Math.min(
          nextWakeAt,
          record.eligibleAt,
          record.forceAt ?? Infinity,
        );
        continue;
      }

      const forced = record.forceAt !== undefined && now >= record.forceAt;
      const blockedByForeground =
        this.#foregroundActivity > 0 &&
        !record.options.allowDuringForeground &&
        !record.urgent &&
        !forced;
      if (blockedByForeground) {
        if (record.forceAt !== undefined) {
          nextWakeAt = Math.min(nextWakeAt, record.forceAt);
        }
        continue;
      }

      if (record.options.idle && !record.urgent && !forced) {
        nextWakeAt = Math.min(nextWakeAt, record.forceAt ?? Infinity);
        if (this.#idleTask === null) this.#scheduleIdle(record);
        continue;
      }

      this.#start(
        record,
        record.urgent ? "direct" : forced ? "defer_limit" : "eligible",
      );
    }

    if (this.#wakeAt === nextWakeAt) return;
    this.#cancelWake();
    if (Number.isFinite(nextWakeAt)) {
      this.#wakeAt = nextWakeAt;
      this.#wakeTask = this.#runtime.schedule(Math.max(0, nextWakeAt - now), () => {
        this.#wakeAt = Infinity;
        this.#wakeTask = null;
        this.#pump();
      });
    }
  }

  #scheduleIdle(record: ScheduledRecord): void {
    this.#idleRecord = record;
    this.#idleTask = this.#runtime.scheduleIdle(
      Math.min(
        record.options.idleTimeoutMs,
        (record.forceAt ?? Infinity) - this.#runtime.now(),
      ),
      () => {
        this.#idleTask = null;
        this.#idleRecord = null;
        if (
          record.status === "pending" &&
          this.#environmentAllowed &&
          (this.#foregroundActivity === 0 || record.options.allowDuringForeground)
        ) {
          this.#start(record, "idle");
        }
        this.#pump();
      },
    );
  }

  #start(record: ScheduledRecord, mode: PredictionSchedulerStartMode): void {
    if (record.status !== "pending" || record.starting) return;
    this.#cancelIdleFor(record);
    if (!record.calibration) {
      this.#finishStart(record, mode, record.candidate);
      return;
    }
    record.starting = true;
    const revision = record.revision;
    const original = record.candidate;
    const finish = (candidate = original) => {
      timer.cancel();
      if (
        record.status !== "pending" ||
        revision !== record.revision ||
        !record.starting
      )
        return;
      record.starting = false;
      record.revision++;
      if (
        !this.#environmentAllowed ||
        (this.#foregroundActivity > 0 &&
          !record.options.allowDuringForeground &&
          !record.urgent &&
          (record.forceAt === undefined || this.#runtime.now() < record.forceAt))
      ) {
        this.#pump();
        return;
      }
      this.#finishStart(
        record,
        mode,
        candidate.key === original.key &&
          Number.isFinite(candidate.probability) &&
          candidate.probability >= 0 &&
          candidate.probability <= 1
          ? Object.freeze({
              ...original,
              probability: candidate.probability,
              ...(candidate.calibration ? { calibration: candidate.calibration } : {}),
            })
          : original,
      );
    };
    const timer = this.#runtime.schedule(this.#timeout, () => finish());
    try {
      void record.calibration.calibrate(original).then(finish, () => finish());
    } catch {
      finish();
    }
  }

  #finishStart(
    record: ScheduledRecord,
    mode: PredictionSchedulerStartMode,
    candidate: Readonly<PredictionCandidate>,
  ): void {
    record.starting = false;
    if (record.status !== "pending") return;
    record.candidate = candidate;
    this.#pending.delete(record.candidate.key);
    record.status = "started";
    this.#emit({
      type: "schedule_started",
      at: this.#runtime.now(),
      candidate: record.candidate,
      mode,
    });
    const prediction = this.#coordinator.predict(record.candidate, (execution) => {
      // Queueing can outlive a permission/environment or foreground change.
      if (
        this.#disposed ||
        !this.#environmentAllowed ||
        (this.#foregroundActivity > 0 &&
          !record.options.allowDuringForeground &&
          !record.urgent &&
          (record.forceAt === undefined || this.#runtime.now() < record.forceAt))
      )
        return Promise.resolve({ materialWork: false });
      return record.loader(execution);
    });
    record.prediction = prediction;
    record.resolveStarted(prediction);
    if (record.calibration && !prediction.deduplicated && prediction.accepted) {
      void prediction.completion
        .then((result) => record.calibration?.observe(result))
        .catch(() => undefined);
    }
  }

  #cancelPending(
    record: ScheduledRecord,
    reason: PredictionSchedulerCancellationReason,
  ): void {
    if (record.status !== "pending") return;
    record.starting = false;
    this.#cancelIdleFor(record);
    this.#pending.delete(record.candidate.key);
    record.status = "cancelled";
    this.#emit({
      type: "schedule_cancelled",
      at: this.#runtime.now(),
      candidate: record.candidate,
      reason,
    });
    record.resolveStarted(null);
    this.#pump();
  }

  #cancelIdleFor(record: ScheduledRecord): void {
    if (this.#idleRecord === record) this.#cancelIdle();
  }

  #cancelIdle(): void {
    this.#idleTask?.cancel();
    this.#idleTask = null;
    this.#idleRecord = null;
  }

  #cancelWake(): void {
    this.#wakeAt = Infinity;
    this.#wakeTask?.cancel();
    this.#wakeTask = null;
  }

  #emit(event: PredictionSchedulerEvent): void {
    emitSafely(this.#onEvent, event);
    for (const listener of this.#listeners) emitSafely(listener, event);
  }
}

function emitSafely(
  listener: PredictionSchedulerEventListener | undefined,
  event: PredictionSchedulerEvent,
): void {
  try {
    listener?.(event);
  } catch {
    // Development tooling and telemetry must never interfere with scheduling.
  }
}

function compareRecords(left: ScheduledRecord, right: ScheduledRecord): number {
  return (
    Number(right.urgent) - Number(left.urgent) ||
    (right.candidate.priority ?? 0) - (left.candidate.priority ?? 0) ||
    right.candidate.probability - left.candidate.probability ||
    left.sequence - right.sequence
  );
}

function normalizeScheduleOptions(
  options: PredictionScheduleOptions,
): RequiredScheduleOptions {
  return {
    delayMs: nonNegativeFinite(options.delayMs ?? 0, "delayMs"),
    idle: options.idle ?? true,
    idleTimeoutMs: nonNegativeFinite(
      options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
      "idleTimeoutMs",
    ),
    maxDeferMs:
      options.maxDeferMs === undefined
        ? undefined
        : nonNegativeFinite(options.maxDeferMs, "maxDeferMs"),
    allowDuringForeground: options.allowDuringForeground ?? false,
  };
}

function cancelledSchedule(candidate: PredictionCandidate): ScheduledPrediction {
  return {
    candidate: Object.freeze({ ...candidate }),
    status: "cancelled",
    started: Promise.resolve(null),
    startNow: () => undefined,
    cancel: () => undefined,
  };
}

function nonNegativeFinite(value: number, name: string): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new TypeError(`${name} must be a non-negative finite number`);
  }
  return value;
}

function nonNegativeInteger(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError(`${name} must be a non-negative integer`);
  }
  return value;
}
