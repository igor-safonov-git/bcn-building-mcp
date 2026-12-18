// Small fetch helper with timeout, a polite User-Agent and an optional per-request subrequest budget.
const UA = "bcn-building-mcp/0.1 (personal buyer research tool)";

/** Cloudflare Workers allow 50 subrequests per invocation; stay safely below it. */
export const SUBREQUEST_CAP = 45;

export class BudgetExceededError extends Error {
  constructor(public readonly cap: number) {
    super(`subrequest budget (${cap}) reached`);
    this.name = "BudgetExceededError";
  }
}

/**
 * Central per-request counter of outbound fetches. Every `getText`/`getJson` call that is handed a
 * Budget takes one unit per HTTP attempt (retries included) and throws BudgetExceededError at the cap,
 * so the number of real subrequests can never exceed `cap`.
 */
export class Budget {
  used: number;
  /** Number of calls refused because the cap was reached. */
  refused = 0;
  /** Units set aside for a later step (see `hold`): invisible to `remaining` / `take` until released. */
  held = 0;
  /** `preSpent`: subrequests this invocation already made outside the budget (the Worker's static-asset loads). */
  constructor(public readonly cap: number = SUBREQUEST_CAP, preSpent = 0) {
    this.used = Math.min(cap, Math.max(0, preSpent));
  }
  get remaining() {
    return Math.max(0, this.cap - this.used - this.held);
  }
  get exhausted() {
    return this.remaining <= 0;
  }
  /** Reserve up to `n` units so that earlier steps (and their retries) cannot spend them. */
  hold(n: number) {
    this.held += Math.min(n, this.remaining);
  }
  release() {
    this.held = 0;
  }
  /** Give back `n` held units, leaving other holds in place. */
  unhold(n: number) {
    this.held = Math.max(0, this.held - n);
  }
  take(n = 1) {
    if (this.used + n > this.cap - this.held) {
      this.refused++;
      throw new BudgetExceededError(this.cap);
    }
    this.used += n;
  }
}

/** Cloudflare's own refusal once an invocation has made too many subrequests: never retry it. */
const TOO_MANY = /too many subrequests/i;

/** 5xx (500, 502–504, Cloudflare's 520–527, ...), network failures and timeouts. 4xx is final. */
function isTransient(e: Error, retryTimeouts: boolean): boolean {
  const status = /^HTTP (\d{3}) from/.exec(e.message)?.[1];
  if (status) return status.startsWith("5");
  if (e.name === "AbortError" || e.name === "TimeoutError") return retryTimeouts;
  return true; // fetch() itself failed: DNS, reset connection, "Network connection lost"
}

/**
 * Record / replay of outbound responses (benchmark runs: see replayCache.ts). The budget is charged for a replayed response
 * exactly as for a live one, so a run behaves the same from the cache as from the network. Never set in the Worker.
 */
export interface ResponseStore {
  /** Recorded body or HTTP error status, undefined = not recorded. May throw ReplayMissError (offline mode). */
  get(url: string): { body: string } | { status: number } | undefined;
  put(url: string, hit: { body: string } | { status: number }): void;
  /** Called before every live request (retries included): counting and pacing. */
  beforeLive?(url: string): Promise<void>;
}
/** A URL that was never recorded may not be fetched live (offline mode, or a host mixed mode does not allow): final, never retried. */
export class ReplayMissError extends Error {
  constructor(url: string) {
    super(`not in the replay cache: ${url}`);
    this.name = "ReplayMissError";
  }
}
let responseStore: ResponseStore | undefined;
export const setResponseStore = (s: ResponseStore | undefined) => { responseStore = s; };
/** Errors that are answers (the same next time), so they are recorded; 429, 5xx, timeouts and network failures are not. */
const RECORDED_STATUS = new Set([400, 404]);

async function getTextStored(url: string, timeoutMs: number): Promise<string> {
  const hit = responseStore?.get(url);
  if (hit) {
    if ("body" in hit) return hit.body;
    throw new Error(`HTTP ${hit.status} from ${new URL(url).host}`);
  }
  await responseStore?.beforeLive?.(url); // outside the request timeout
  try {
    const body = await getTextOnce(url, timeoutMs);
    responseStore?.put(url, { body });
    return body;
  } catch (e) {
    const status = Number(/^HTTP (\d{3}) from/.exec((e as Error).message)?.[1]);
    if (RECORDED_STATUS.has(status)) responseStore?.put(url, { status });
    throw e;
  }
}

/**
 * Fetch text. Transient failures (HTTP 5xx including 520–527, network errors, timeouts) are retried up to `maxRetries`
 * times (default 2) with exponential back-off plus up to 50 % jitter (`backoffMs`, doubling: 250 ms, 500 ms).
 * Each retry is a new subrequest and is charged to the budget. Retries cannot fix a sustained outage: the last error is thrown.
 */
export async function getText(url: string, timeoutMs = 15000, budget?: Budget, opts: { maxRetries?: number; backoffMs?: number; retryTimeouts?: boolean } = {}): Promise<string> {
  const { maxRetries = 2, backoffMs = 250, retryTimeouts = true } = opts;
  for (let attempt = 0; ; attempt++) {
    try {
      budget?.take();
      return await getTextStored(url, timeoutMs);
    } catch (e) {
      if (e instanceof BudgetExceededError || e instanceof ReplayMissError) throw e;
      if (TOO_MANY.test((e as Error).message)) {
        if (budget) { budget.used = budget.cap; budget.refused++; }
        throw new BudgetExceededError(budget?.cap ?? SUBREQUEST_CAP);
      }
      if (!isTransient(e as Error, retryTimeouts) || attempt >= maxRetries || (budget && budget.exhausted)) throw e;
      await new Promise((r) => setTimeout(r, backoffMs * 2 ** attempt * (1 + Math.random() * 0.5)));
    }
  }
}

async function getTextOnce(url: string, timeoutMs: number): Promise<string> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers: { "User-Agent": UA }, signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
    return await res.text();
  } finally {
    clearTimeout(t);
  }
}

export async function getJson<T = unknown>(url: string, timeoutMs = 15000, budget?: Budget): Promise<T> {
  return JSON.parse(await getText(url, timeoutMs, budget)) as T;
}

/** Default parallelism for Cadastre calls: well below the Worker's 6 simultaneous open connections. */
export const CADASTRE_CONCURRENCY = 4;

/**
 * Map with bounded concurrency (order preserved). Each `fn` still charges the shared Budget per HTTP attempt
 * (`Budget.take` is synchronous), so parallelism can never push the number of real subrequests past the cap.
 */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}
