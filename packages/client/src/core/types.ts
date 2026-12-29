export type PredictionCost = "low" | "standard" | "high";

/** Inspectable metadata describing how a candidate probability was calibrated. */
export interface PredictionCalibration {
  /** Stable identifier for the calibration strategy. */
  model: string;
  /** Host probability before learned evidence was applied. */
  baseProbability: number;
  /** Posterior probability estimated from learned evidence and the host prior. */
  personalizedProbability: number;
  /** Time-decayed observations used by the model. */
  evidence: number;
  /** Strength of the learned evidence, from 0 through 1. */
  confidence: number;
  /** Signed difference between the final and base probabilities. */
  adjustment: number;
}

export interface PredictionCandidate {
  /** Stable identity for deduplication and later reuse attribution. */
  key: string;
  /** Policy that produced the candidate. */
  policy: string;
  /** Signal that produced the candidate, such as idle, hover, or focus. */
  trigger: string;
  /** Human-readable destination or resource name for telemetry. */
  destination: string;
  /** Calibrated probability of reuse, from 0 through 1. */
  probability: number;
  /** Optional calibration explanation. It must never contain subject identity. */
  calibration?: Readonly<PredictionCalibration>;
  /** Maximum time from acceptance to reuse. */
  horizonMs: number;
  /** Relative cost used to select the minimum confidence gate. */
  cost?: PredictionCost;
  /** Higher values start first when work is queued. */
  priority?: number;
  /** Expected transfer size, used until actual work reports its size. */
  estimatedBytes?: number;
}

export interface PredictionWorkResult {
  /** The transport cannot prove consumption (for example an opaque router cache). */
  unobservable?: boolean;
  /** Actual bytes transferred by predictive work when known. */
  bytes?: number;
  /** False when the host cache was already warm and no material work occurred. */
  materialWork?: boolean;
}

export interface PredictionExecution {
  /** Scoped to the loader generation, safe to retain across invalidation. */
  readonly attemptId?: number;
  readonly markReused?: () => boolean;
  readonly cancel?: () => void;
  candidate: Readonly<RequiredPredictionCandidate>;
  signal: AbortSignal;
  startedAt: number;
}

export type PredictionLoader = (
  execution: PredictionExecution,
) => Promise<PredictionWorkResult | void>;

export type PredictionStatus = "queued" | "running" | "waiting_for_reuse" | "terminal";

export type PredictionOutcome =
  "reused" | "missed" | "failed" | "cancelled" | "expired" | "rejected";

export type PredictionRejectionReason =
  "below_quality_gate" | "disposed" | "queue_full" | "byte_budget";

export type PredictionCancellationReason =
  "cancelled_by_host" | "coordinator_disposed" | "superseded_by_committed_action";

export interface PredictionTerminalResult {
  /** Local to the owning coordinator. Never a URL or subject identifier. */
  attemptId?: number;
  bytesMeasured?: boolean;
  unobservable?: boolean;
  joined?: boolean;
  candidate: Readonly<RequiredPredictionCandidate>;
  outcome: PredictionOutcome;
  acceptedAt: number;
  completedAt: number;
  startedAt?: number;
  loadedAt?: number;
  reusedAt?: number;
  materialWork: boolean;
  bytes: number;
  reason?: PredictionRejectionReason | PredictionCancellationReason;
  error?: unknown;
}

export interface PredictionHandle {
  readonly candidate: Readonly<RequiredPredictionCandidate>;
  readonly accepted: boolean;
  readonly deduplicated: boolean;
  readonly status: PredictionStatus;
  readonly completion: Promise<PredictionTerminalResult>;
  markReused(): boolean;
  cancel(): void;
}

export type PredictionEvent =
  | PredictionLifecycleEvent<"accepted">
  | PredictionLifecycleEvent<"started">
  | PredictionLifecycleEvent<"loaded">
  | PredictionLifecycleEvent<"reused">
  | PredictionLifecycleEvent<"missed">
  | PredictionLifecycleEvent<"failed">
  | PredictionLifecycleEvent<"cancelled">
  | PredictionLifecycleEvent<"expired">
  | PredictionLifecycleEvent<"rejected">
  | PredictionLifecycleEvent<"deduplicated">;

export type PredictionEventListener = (event: PredictionEvent) => void;

export interface PredictionLifecycleEvent<
  Type extends
    | "accepted"
    | "started"
    | "loaded"
    | "reused"
    | "missed"
    | "failed"
    | "cancelled"
    | "expired"
    | "rejected"
    | "deduplicated",
> {
  type: Type;
  attemptId?: number;
  /** Present exactly once per generation, including rejection. */
  terminal?: Readonly<PredictionTerminalResult>;
  at: number;
  candidate: Readonly<RequiredPredictionCandidate>;
  materialWork?: boolean;
  bytes?: number;
  reason?: PredictionRejectionReason | PredictionCancellationReason;
  error?: unknown;
}

export interface PredictionQualityFilter {
  policy?: string;
  trigger?: string;
  destination?: string;
  cost?: PredictionCost;
}

export interface PredictionQualitySnapshot {
  outcomes: number;
  materialOutcomes: number;
  reused: number;
  missed: number;
  failed: number;
  cancelledWithWork: number;
  cancelledWithoutWork: number;
  expiredWithoutWork: number;
  rejected: number;
  estimatedBytes?: number;
  unobservable?: number;
  joined?: number;
  totalBytes: number;
  reusedBytes: number;
  reuseRate: number | null;
  byteReuseRate: number | null;
}

export interface PredictionScheduledTask {
  cancel(): void;
}

export interface PredictionRuntime {
  now(): number;
  schedule(delayMs: number, task: () => void): PredictionScheduledTask;
}

export interface PredictionSchedulerRuntime extends PredictionRuntime {
  /**
   * Schedules work for an idle opportunity. The timeout is an upper bound for
   * the idle wait, not permission to bypass activity or environment gates.
   */
  scheduleIdle(timeoutMs: number, task: () => void): PredictionScheduledTask;
}

export interface PredictionScheduleOptions {
  /** Delay before this candidate may start. */
  delayMs?: number;
  /** Prefer an idle callback once all other gates allow the work to start. */
  idle?: boolean;
  /** Maximum time to wait for an idle callback. */
  idleTimeoutMs?: number;
  /**
   * Maximum total defer from scheduling before foreground activity is ignored.
   * Environment gates remain authoritative.
   */
  maxDeferMs?: number;
  /** Allows direct user intent to run while foreground requests are active. */
  allowDuringForeground?: boolean;
}

export interface NormalizedPredictionScheduleOptions {
  delayMs: number;
  idle: boolean;
  idleTimeoutMs: number;
  maxDeferMs: number | undefined;
  allowDuringForeground: boolean;
}

export type PredictionSchedulerStartMode =
  "direct" | "eligible" | "idle" | "defer_limit";

export type PredictionSchedulerCancellationReason =
  "cancelled_by_host" | "scheduler_disposed";

export type PredictionSchedulerEvent =
  | {
      type: "scheduled";
      at: number;
      candidate: Readonly<PredictionCandidate>;
      options: Readonly<NormalizedPredictionScheduleOptions>;
      eligibleAt: number;
      forceAt?: number;
    }
  | {
      type: "schedule_deduplicated";
      at: number;
      candidate: Readonly<PredictionCandidate>;
    }
  | {
      type: "schedule_escalated";
      at: number;
      candidate: Readonly<PredictionCandidate>;
    }
  | {
      type: "schedule_started";
      at: number;
      candidate: Readonly<PredictionCandidate>;
      mode: PredictionSchedulerStartMode;
    }
  | {
      type: "schedule_cancelled";
      at: number;
      candidate: Readonly<PredictionCandidate>;
      reason: PredictionSchedulerCancellationReason;
    }
  | {
      type: "environment_changed";
      at: number;
      allowed: boolean;
    }
  | {
      type: "foreground_activity_changed";
      at: number;
      count: number;
    };

export type PredictionSchedulerEventListener = (
  event: PredictionSchedulerEvent,
) => void;

export type ScheduledPredictionStatus = "pending" | "started" | "cancelled";

export interface ScheduledPrediction {
  readonly candidate: Readonly<PredictionCandidate>;
  readonly status: ScheduledPredictionStatus;
  /** Resolves to null when cancelled before the coordinator accepts the work. */
  readonly started: Promise<PredictionHandle | null>;
  /** Bypasses delay, idle, and foreground-activity waits, but not environment gates. */
  startNow(): void;
  cancel(): void;
}

export interface PredictionSchedulerOptions {
  /** Set false for an instrumented first-claim control group. */
  promoteIntent?: boolean;
  maxPending?: number;
  calibrationTimeoutMs?: number;
  coordinator?: import("./coordinator").PredictionCoordinator;
  coordinatorOptions?: PredictionCoordinatorOptions;
  /** Candidate calibration and outcome learning applied by the scheduler. */
  calibration?: PredictionCalibrationController;
  runtime?: PredictionSchedulerRuntime;
  environmentAllowed?: boolean;
  foregroundActivity?: number;
  onEvent?: PredictionSchedulerEventListener;
}

/** Runtime boundary for automatic probability calibration and outcome learning. */
export interface PredictionCalibrationController {
  /** Freeze source context at scheduling time, even across a later navigation. */
  capture?(candidate: Readonly<PredictionCandidate>): PredictionCalibrationController;
  calibrate(
    candidate: Readonly<PredictionCandidate>,
  ): Promise<Readonly<PredictionCandidate>>;
  observe(result: Readonly<PredictionTerminalResult>): void | Promise<void>;
}

export interface PredictionCoordinatorOptions {
  minimumProbability?: number;
  highCostMinimumProbability?: number;
  maxConcurrent?: number;
  maxQueued?: number;
  /** Keep capacity for priority intent when idle traffic is heavy. */
  reserveForIntent?: boolean;
  maxInFlightBytes?: number;
  maxHistory?: number;
  runtime?: PredictionRuntime;
  onEvent?: PredictionEventListener;
}

export interface RequiredPredictionCandidate extends Omit<
  PredictionCandidate,
  "cost" | "priority" | "estimatedBytes"
> {
  cost: PredictionCost;
  priority: number;
  estimatedBytes: number;
}
