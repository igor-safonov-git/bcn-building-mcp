// Per-request settings. A Worker isolate serves several requests at once, so anything a request configures (which pre-index
// to read, which likelihood ratios and ranking to use) must not live in module globals another request can overwrite half-way.
// AsyncLocalStorage carries it along the request's own async chain (Workers: `nodejs_compat`; Node: built in). Outside any
// context (CLI, scripts, tests) the module-level defaults apply exactly as before.
import { AsyncLocalStorage } from "node:async_hooks";
import type { PreIndex } from "./preindex.js";

export interface RequestContext {
  /** The pre-index for this request; null = explicitly none (live services only). Absent = the process-wide one. */
  preIndex?: PreIndex | null;
  /** A complete likelihood-ratio table for this request (see bayes.lrTableWith). Absent = the process-wide table. */
  lr?: Record<string, number>;
  /** "logodds" orders candidates by the evidence. Absent = RANK_BY of the environment. */
  rankBy?: "score" | "logodds";
}

const store = new AsyncLocalStorage<RequestContext>();

/** Run `fn` with these settings; everything it awaits sees them, concurrent requests do not. */
export const withRequestContext = <T>(ctx: RequestContext, fn: () => T): T => store.run(ctx, fn);
export const requestContext = (): RequestContext | undefined => store.getStore();
