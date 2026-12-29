import type { PredictionCandidate } from "@inttegro/cogni-client";
import { PredictionScheduler } from "@inttegro/cogni-client";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
} from "@testing-library/react";
import { StrictMode, useEffect, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CogniProvider,
  type DelegatedRouteIntentActions,
  useCogniPrediction,
  useCogniScheduler,
  useDelegatedRouteIntent,
  useIntentPrefetch,
  useRouteIntent,
  useScheduledPrediction,
} from "../src/index";

const candidate: PredictionCandidate = {
  key: "route:/orders",
  policy: "test-route",
  trigger: "test",
  destination: "/orders",
  probability: 0.95,
  horizonMs: 10_000,
};

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("CogniProvider", () => {
  it("requires identity when it creates the default learning scheduler", () => {
    expect(() => render(<CogniProvider observeBrowserEnvironment={false} />)).toThrow(
      "opaqueUserKey is required",
    );
  });

  it("exposes a supplied scheduler and mirrors foreground activity", () => {
    const scheduler = new PredictionScheduler({ environmentAllowed: false });
    let observed: PredictionScheduler | null = null;

    function Probe() {
      const current = useCogniScheduler();
      useEffect(() => {
        observed = current;
      }, [current]);
      return null;
    }

    const view = render(
      <CogniProvider
        scheduler={scheduler}
        foregroundActivity={1}
        observeBrowserEnvironment={false}
      >
        <Probe />
      </CogniProvider>,
    );

    expect(observed).toBe(scheduler);
    expect(scheduler.foregroundActivity).toBe(1);

    view.rerender(
      <CogniProvider
        scheduler={scheduler}
        foregroundActivity={3}
        observeBrowserEnvironment={false}
      >
        <Probe />
      </CogniProvider>,
    );
    expect(scheduler.foregroundActivity).toBe(3);
  });

  it("does not dispose a supplied scheduler", async () => {
    const scheduler = new PredictionScheduler({ environmentAllowed: false });
    const view = render(
      <CogniProvider scheduler={scheduler} observeBrowserEnvironment={false} />,
    );

    view.unmount();
    await act(async () => {
      await Promise.resolve();
    });

    expect(scheduler.schedule(candidate, async () => undefined).status).toBe("pending");
    scheduler.dispose();
  });

  it("disposes an owned scheduler after unmount", async () => {
    const observed: { current: PredictionScheduler | null } = { current: null };

    function Probe() {
      observed.current = useCogniScheduler();
      return null;
    }

    const view = render(
      <CogniProvider opaqueUserKey="test-user" observeBrowserEnvironment={false}>
        <Probe />
      </CogniProvider>,
    );
    const scheduler = observed.current;
    expect(scheduler).not.toBeNull();

    view.unmount();
    await act(async () => {
      await Promise.resolve();
    });

    expect(scheduler?.schedule(candidate, async () => undefined).status).toBe(
      "cancelled",
    );
  });

  it("survives React Strict Mode's development effect replay", async () => {
    const observed: { current: PredictionScheduler | null } = { current: null };

    function Probe() {
      observed.current = useCogniScheduler();
      return null;
    }

    render(
      <StrictMode>
        <CogniProvider opaqueUserKey="test-user" observeBrowserEnvironment={false}>
          <Probe />
        </CogniProvider>
      </StrictMode>,
    );
    await act(async () => {
      await Promise.resolve();
    });

    const scheduled = observed.current?.schedule(candidate, async () => undefined, {
      idle: false,
    });
    expect((await scheduled?.started)?.accepted).toBe(true);
    expect(scheduled?.status).toBe("started");
  });
});

describe("React hooks", () => {
  it("applies Cogni's defaults to explicitly registered local work", async () => {
    const scheduler = new PredictionScheduler();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <CogniProvider scheduler={scheduler} observeBrowserEnvironment={false}>
        {children}
      </CogniProvider>
    );

    const hook = renderHook(
      () =>
        useCogniPrediction({
          key: "query:recent-orders",
          load: async () => undefined,
          schedule: { idle: false },
        }),
      { wrapper },
    );

    const handle = await hook.result.current.scheduled?.started;
    expect(handle?.candidate).toMatchObject({
      key: "query:recent-orders",
      destination: "query:recent-orders",
      policy: "cogni-default",
      trigger: "context",
      probability: 0.8,
      horizonMs: 30_000,
    });
  });

  it("lets advanced users schedule local work with explicit overrides", async () => {
    const scheduler = new PredictionScheduler();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <CogniProvider scheduler={scheduler} observeBrowserEnvironment={false}>
        {children}
      </CogniProvider>
    );

    const hook = renderHook(
      () =>
        useCogniPrediction({
          key: "media:hero",
          destination: "hero-media",
          policy: "landing-media",
          trigger: "viewport",
          probability: 0.96,
          horizonMs: 5_000,
          cost: "high",
          load: async () => undefined,
          schedule: { idle: false, allowDuringForeground: true },
        }),
      { wrapper },
    );

    const handle = await hook.result.current.scheduled?.started;
    expect(handle?.candidate).toMatchObject({
      destination: "hero-media",
      policy: "landing-media",
      trigger: "viewport",
      probability: 0.96,
      horizonMs: 5_000,
      cost: "high",
    });
  });

  it("schedules and cancels a prediction with component lifecycle", () => {
    vi.useFakeTimers();
    const scheduler = new PredictionScheduler();
    const loader = vi.fn(async () => undefined);
    const wrapper = ({ children }: { children: ReactNode }) => (
      <CogniProvider scheduler={scheduler} observeBrowserEnvironment={false}>
        {children}
      </CogniProvider>
    );

    const hook = renderHook(
      () =>
        useScheduledPrediction(candidate, loader, {
          delayMs: 50,
          idle: false,
        }),
      { wrapper },
    );

    expect(hook.result.current?.status).toBe("pending");
    act(() => vi.advanceTimersByTime(49));
    expect(loader).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(loader).toHaveBeenCalledOnce();

    hook.unmount();
  });

  it("delays hover intent and escalates committed intent", () => {
    vi.useFakeTimers();
    const run = vi.fn();
    const hook = renderHook(() =>
      useIntentPrefetch(run, {
        delayMs: 120,
      }),
    );

    act(() => hook.result.current.schedule("hover"));
    act(() => vi.advanceTimersByTime(119));
    expect(run).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(run).toHaveBeenLastCalledWith("hover");

    act(() => hook.result.current.schedule("stale"));
    act(() => hook.result.current.runNow("click"));
    expect(run).toHaveBeenLastCalledWith("click");
    act(() => vi.runAllTimers());
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("runs router work through the scheduler and records confirmed reuse", async () => {
    vi.useFakeTimers();
    const events: string[] = [];
    const scheduler = new PredictionScheduler({
      coordinatorOptions: {
        onEvent: (event) => events.push(event.type),
      },
    });
    const prefetchRoute = vi.fn(async () => ({ bytes: 512 }));
    const wrapper = ({ children }: { children: ReactNode }) => (
      <CogniProvider scheduler={scheduler} observeBrowserEnvironment={false}>
        {children}
      </CogniProvider>
    );

    const hook = renderHook(
      () =>
        useRouteIntent({
          href: "/products",
          probability: 0.92,
          horizonMs: 10_000,
          hoverDelayMs: 80,
          prefetchRoute,
        }),
      { wrapper },
    );

    act(() => hook.result.current.scheduleHover());
    act(() => vi.advanceTimersByTime(79));
    expect(prefetchRoute).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(prefetchRoute).toHaveBeenCalledWith("/products", {
      signal: expect.any(AbortSignal),
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
      expect(events).toContain("loaded");
      hook.result.current.commit();
      await Promise.resolve();
    });

    expect(events).toContain("loaded");
    expect(events).toContain("reused");
    expect(scheduler.coordinator.quality()).toMatchObject({
      materialOutcomes: 1,
      reused: 1,
      reuseRate: 1,
    });
  });
});

describe("delegated route intent", () => {
  it("discovers links added after mount and confirms reuse only after route commit", async () => {
    vi.useFakeTimers();
    const events: string[] = [];
    const scheduler = new PredictionScheduler({
      coordinatorOptions: {
        onEvent: (event) => events.push(event.type),
      },
    });
    const prefetchRoute = vi.fn(async () => ({ bytes: 768 }));
    const navigationIntent = vi.fn();
    const actions: { current: DelegatedRouteIntentActions | null } = { current: null };

    function Observer() {
      actions.current = useDelegatedRouteIntent({
        probability: 0.92,
        horizonMs: 10_000,
        hoverDelayMs: 80,
        prefetchRoute,
        onNavigationIntent: navigationIntent,
      });
      return null;
    }

    const view = render(
      <CogniProvider scheduler={scheduler} observeBrowserEnvironment={false}>
        <Observer />
      </CogniProvider>,
    );
    view.rerender(
      <CogniProvider scheduler={scheduler} observeBrowserEnvironment={false}>
        <Observer />
        <a href="/orders">
          <span>Orders</span>
        </a>
      </CogniProvider>,
    );

    const nestedLabel = screen.getByText("Orders");
    fireEvent.pointerOver(nestedLabel);
    act(() => vi.advanceTimersByTime(79));
    expect(prefetchRoute).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(prefetchRoute).toHaveBeenCalledWith("/orders", {
      signal: expect.any(AbortSignal),
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(events).toContain("loaded");
    fireEvent.click(nestedLabel);
    expect(navigationIntent).toHaveBeenCalledWith(
      expect.objectContaining({ href: "/orders", trigger: "click" }),
    );
    expect(events).not.toContain("reused");

    await act(async () => {
      expect(await actions.current?.markReused("/orders")).toBe(true);
      await Promise.resolve();
    });
    expect(events).toContain("reused");
  });

  it("supports host-defined link-like rows without an explicit destination list", () => {
    const scheduler = new PredictionScheduler();
    const prefetchRoute = vi.fn(async () => undefined);

    function Observer() {
      useDelegatedRouteIntent({
        selector: "a[href], [data-resource-href]",
        probability: 0.95,
        horizonMs: 10_000,
        prefetchRoute,
        resolveHref: (source) => source.getAttribute("data-resource-href"),
      });
      return null;
    }

    render(
      <CogniProvider scheduler={scheduler} observeBrowserEnvironment={false}>
        <Observer />
        <div data-resource-href="/customers/cus_123" tabIndex={0}>
          <span>Ada Lovelace</span>
        </div>
      </CogniProvider>,
    );

    fireEvent.focusIn(screen.getByText("Ada Lovelace"));
    expect(prefetchRoute).toHaveBeenCalledWith("/customers/cus_123", {
      signal: expect.any(AbortSignal),
    });
  });

  it("cancels departed hover and lets host policy reject discovered routes", () => {
    vi.useFakeTimers();
    const scheduler = new PredictionScheduler();
    const prefetchRoute = vi.fn(async () => undefined);

    function Observer() {
      useDelegatedRouteIntent({
        probability: 0.95,
        horizonMs: 10_000,
        hoverDelayMs: 80,
        prefetchRoute,
        resolveCandidate: ({ href }) => (href === "/blocked" ? false : undefined),
      });
      return null;
    }

    render(
      <CogniProvider scheduler={scheduler} observeBrowserEnvironment={false}>
        <Observer />
        <a href="/orders">Orders</a>
        <a href="/blocked">Blocked</a>
      </CogniProvider>,
    );

    const orders = screen.getByRole("link", { name: "Orders" });
    fireEvent.pointerOver(orders);
    fireEvent.pointerOut(orders);
    act(() => vi.runAllTimers());
    fireEvent.focusIn(screen.getByRole("link", { name: "Blocked" }));
    expect(prefetchRoute).not.toHaveBeenCalled();
  });

  it("rejects cross-origin and non-route anchors by default", () => {
    const scheduler = new PredictionScheduler();
    const prefetchRoute = vi.fn(async () => undefined);

    function Observer() {
      useDelegatedRouteIntent({
        probability: 0.95,
        horizonMs: 10_000,
        prefetchRoute,
      });
      return null;
    }

    render(
      <CogniProvider scheduler={scheduler} observeBrowserEnvironment={false}>
        <Observer />
        <a href="https://example.com/orders">External</a>
        <a href="#details">Details</a>
        <a href="/report.csv" download>
          Download
        </a>
      </CogniProvider>,
    );

    fireEvent.focusIn(screen.getByRole("link", { name: "External" }));
    fireEvent.focusIn(screen.getByRole("link", { name: "Details" }));
    fireEvent.focusIn(screen.getByRole("link", { name: "Download" }));
    expect(prefetchRoute).not.toHaveBeenCalled();
  });
});
