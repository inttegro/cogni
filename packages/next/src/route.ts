import type {
  PredictionCandidate,
  PredictionCost,
  PredictionWorkResult,
} from "@inttegro/cogni-client";
import { createPredictionCandidate } from "@inttegro/cogni-client";

export interface NextRoutePrefetchContext {
  readonly signal: AbortSignal;
  readonly onInvalidate: () => void;
}

/**
 * Host-injectable route loading seam. Applications can use the public Next
 * router or inject a version-specific full-route prefetch implementation.
 */
export type NextRoutePrefetch = (
  href: string,
  context: NextRoutePrefetchContext,
) => PredictionWorkResult | void | Promise<PredictionWorkResult | void>;

export interface NextRouteCandidateOptions {
  readonly key?: string;
  readonly policy?: string;
  readonly destination?: string;
  readonly probability?: number;
  readonly horizonMs?: number;
  readonly cost?: PredictionCost;
  readonly priority?: number;
  readonly estimatedBytes?: number;
}

interface PublicNextRouter {
  prefetch(href: string, options?: { onInvalidate?: () => void }): void;
}

export function prefetchWithNextRouter(
  router: unknown,
  href: string,
  onInvalidate: () => void,
  signal: AbortSignal,
): Promise<PredictionWorkResult> {
  // AUTO has no completion or consumption callback. Hold admission for a
  // bounded interval rather than claiming that synchronous dispatch is warm.
  return new Promise((resolve, reject) => {
    const done = () => {
      doneCleanup();
      resolve({ unobservable: true });
    };
    const timer = setTimeout(done, 5000);
    signal.addEventListener("abort", done, { once: true });
    try {
      (router as PublicNextRouter).prefetch(href, {
        onInvalidate: () => {
          done();
          onInvalidate();
        },
      });
    } catch (error) {
      doneCleanup();
      reject(error);
    }
    function doneCleanup() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
    }
  });
}

export function createNextRouteCandidate(
  href: string,
  trigger: string,
  options: NextRouteCandidateOptions,
): PredictionCandidate {
  return createPredictionCandidate({
    key: options.key ?? `next-route:${href}`,
    policy: options.policy ?? "next-route",
    trigger,
    destination: options.destination ?? href,
    ...(options.probability === undefined ? {} : { probability: options.probability }),
    ...(options.horizonMs === undefined ? {} : { horizonMs: options.horizonMs }),
    ...(options.cost === undefined ? {} : { cost: options.cost }),
    ...(options.priority === undefined ? {} : { priority: options.priority }),
    ...(options.estimatedBytes === undefined
      ? {}
      : { estimatedBytes: options.estimatedBytes }),
  });
}
