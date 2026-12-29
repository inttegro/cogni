import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PredictionCoordinator,
  PredictionScheduler,
  type PredictionEvent,
  type PredictionCandidate,
} from "../src";

const base: PredictionCandidate = {
  key: "orders",
  policy: "lists",
  destination: "/orders",
  trigger: "idle",
  probability: 0.94,
  horizonMs: 1000,
  estimatedBytes: 90,
};
const hover = { ...base, trigger: "hover", priority: 100 };
const direct = { idle: false };
describe("prediction generations", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  it("reports one terminal hit and isolates stale handles", async () => {
    const events: PredictionEvent[] = [];
    const coordinator = new PredictionCoordinator({
      onEvent: (event) => events.push(event),
    });
    const first = coordinator.predict(base, async () => ({ bytes: 50 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(first.markReused()).toBe(true);
    const second = coordinator.predict(base, async () => ({}));
    first.cancel();
    expect(first.markReused()).toBe(false);
    await vi.advanceTimersByTimeAsync(1001);
    expect((await second.completion).outcome).toBe("missed");
    const terminals = events.flatMap((e) => (e.terminal ? [e.terminal] : []));
    expect(events.filter((e) => e.type === "reused")).toHaveLength(1);
    expect(terminals).toHaveLength(2);
    expect(new Set(terminals.map((t) => t.attemptId)).size).toBe(2);
    expect(coordinator.quality()).toMatchObject({
      totalBytes: 50,
      reusedBytes: 50,
      estimatedBytes: 90,
    });
  });
  it("never credits a failed join or opaque route", async () => {
    const c = new PredictionCoordinator();
    const prediction = c.predict(base, async () => {
      throw Error("transport");
    });
    prediction.markReused();
    expect(await prediction.completion).toMatchObject({
      joined: true,
      outcome: "failed",
    });
    const route = c.predict(base, async () => ({ unobservable: true }));
    await route.completion;
    expect(route.markReused()).toBe(false);
    expect(c.quality()).toMatchObject({
      unobservable: 1,
      reused: 0,
      materialOutcomes: 1,
    });
  });
  it("bounds abandoned loaders even after demand", async () => {
    const c = new PredictionCoordinator({ maxConcurrent: 1 });
    const load = vi.fn(async () => new Promise<void>(() => {}));
    const first = c.predict(base, load);
    first.markReused();
    await vi.advanceTimersByTimeAsync(1001);
    expect((await first.completion).outcome).toBe("missed");
    c.predict(base, load);
    await vi.advanceTimersByTimeAsync(1001);
    c.predict(base, load);
    expect(load).toHaveBeenCalledTimes(2);
    c.dispose();
  });
  it("promotes a qualified claim, observes one physical load and keeps the original claim on leave", async () => {
    const observe = vi.fn();
    const s = new PredictionScheduler({
      maxPending: 1,
      calibration: { calibrate: async (c) => c, observe },
    });
    const load = vi.fn(async () => ({ bytes: 10 }));
    const original = s.schedule(base, load, { delayMs: 700 });
    s.schedule(hover, load, { ...direct, delayMs: 50 }).cancel();
    await vi.advanceTimersByTimeAsync(100);
    expect(original.status).toBe("pending");
    const promoted = s.schedule(hover, load, { ...direct, delayMs: 50 });
    await vi.advanceTimersByTimeAsync(49);
    expect(load).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    const handle = await promoted.started;
    expect(handle?.candidate.trigger).toBe("hover");
    expect(await original.started).toBe(handle);
    s.schedule(hover, load, direct);
    await vi.advanceTimersByTimeAsync(0);
    handle?.markReused();
    await vi.advanceTimersByTimeAsync(0);
    expect(load).toHaveBeenCalledOnce();
    expect(observe).toHaveBeenCalledOnce();
    s.dispose();
  });
  it("enforces the byte cap and reserves a slot for qualified work already queued", async () => {
    const s = new PredictionScheduler({
      coordinatorOptions: {
        reserveForIntent: true,
        maxConcurrent: 2,
        maxInFlightBytes: 180,
      },
    });
    const load = vi.fn(async () => new Promise<void>(() => {}));
    s.schedule({ ...base, key: "other" }, load, direct);
    s.schedule(base, load, direct);
    expect(load).toHaveBeenCalledOnce();
    s.schedule(hover, load, direct);
    expect(load).toHaveBeenCalledTimes(2);
    const big = await s.schedule(
      { ...base, key: "big", estimatedBytes: 181 },
      load,
      direct,
    ).started;
    expect(big?.accepted).toBe(false);
    s.dispose();
  });
  it("uses the base after bounded calibration and rechecks the environment", async () => {
    const loader = vi.fn(async () => ({}));
    const s = new PredictionScheduler({
      calibration: { calibrate: () => new Promise(() => {}), observe: async () => {} },
      calibrationTimeoutMs: 8,
    });
    s.schedule(base, loader, direct);
    s.setEnvironmentAllowed(false);
    await vi.advanceTimersByTimeAsync(20);
    expect(loader).not.toHaveBeenCalled();
    s.setEnvironmentAllowed(true);
    await vi.advanceTimersByTimeAsync(8);
    expect(loader).toHaveBeenCalledOnce();
    s.dispose();
  });
  it("retains a single wake-up and a bounded queue", () => {
    const s = new PredictionScheduler({ maxPending: 3 });
    const jobs = Array.from({ length: 100 }, (_, i) =>
      s.schedule({ ...base, key: String(i) }, async () => ({}), { delayMs: 500 }),
    );
    expect(jobs.filter((j) => j.status === "pending")).toHaveLength(3);
    expect(vi.getTimerCount()).toBe(1);
    s.dispose();
  });
});
