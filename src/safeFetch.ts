// Guarded fetch for CALLER-SUPPLIED public URLs (listing pages, listing photos).
//  - https/http only, no credentials in the URL, no localhost / private / link-local / IP-literal hosts (SSRF guard);
//  - redirects are followed by hand so every hop is re-checked;
//  - no cookies, no browser impersonation: an honest User-Agent (the one exception, habitaclia.com, which refuses it, has its own
//    guarded fetcher in habitaclia.ts); 401 / 403 / 429 / captcha pages are final: we report
//    "blocked" and never retry, rotate headers or look for another way in;
//  - response size is capped, and every hop is charged to the request Budget.
import { Budget, BudgetExceededError } from "./http.js";

export const PUBLIC_UA = "bcn-building-mcp/0.3 (personal buyer research tool)";

export type BlockReason = "invalid-url" | "blocked" | "robots" | "not-found" | "too-large" | "error" | "budget";

export interface SafeResult {
  ok: boolean;
  status?: number;
  url: string;
  reason?: BlockReason;
  detail?: string;
  bytes?: Uint8Array;
  contentType?: string;
}

/** Why a URL may not be fetched, or undefined when it may. Pure. */
export function urlProblem(raw: string): string | undefined {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return "not a URL";
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return "only http(s) URLs";
  if (u.username || u.password) return "credentials in URL";
  if (u.port && u.port !== "80" && u.port !== "443") return "non-standard port";
  const h = u.hostname.toLowerCase().replace(/\.$/, "");
  if (h.startsWith("[") || /^[\d.]+$/.test(h)) return "IP-address hosts are not allowed";
  if (!h.includes(".") || /(^|\.)(localhost|local|internal|intranet|lan|home|arpa|invalid)$/.test(h)) return "private host";
  return undefined;
}

export async function readCapped(res: Response, max: number): Promise<Uint8Array | undefined> {
  if (Number(res.headers.get("content-length") ?? 0) > max) {
    await res.body?.cancel();
    return undefined;
  }
  if (!res.body) return new Uint8Array(await res.arrayBuffer());
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > max) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}

export async function safeFetch(url: string, opts: { budget?: Budget; maxBytes?: number; timeoutMs?: number; accept?: string } = {}): Promise<SafeResult> {
  const { budget, maxBytes = 2_000_000, timeoutMs = 10_000, accept } = opts;
  let current = url;
  for (let hop = 0; hop < 4; hop++) {
    const bad = urlProblem(current);
    if (bad) return { ok: false, url: current, reason: "invalid-url", detail: bad };
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      budget?.take();
      const res = await fetch(current, { redirect: "manual", signal: ctrl.signal, headers: { "User-Agent": PUBLIC_UA, ...(accept ? { Accept: accept } : {}) } });
      const loc = res.headers.get("location");
      if (res.status >= 300 && res.status < 400 && loc) {
        await res.body?.cancel();
        current = new URL(loc, current).toString();
        continue;
      }
      if (!res.ok) {
        await res.body?.cancel();
        const reason: BlockReason = [401, 403, 429, 451].includes(res.status) ? "blocked" : res.status === 404 || res.status === 410 ? "not-found" : "error";
        return { ok: false, url: current, status: res.status, reason, detail: `HTTP ${res.status}` };
      }
      const bytes = await readCapped(res, maxBytes);
      if (!bytes) return { ok: false, url: current, status: res.status, reason: "too-large", detail: `larger than ${maxBytes} bytes` };
      return { ok: true, url: current, status: res.status, bytes, contentType: res.headers.get("content-type") ?? undefined };
    } catch (e) {
      if (e instanceof BudgetExceededError) return { ok: false, url: current, reason: "budget", detail: e.message };
      return { ok: false, url: current, reason: "error", detail: (e as Error).message };
    } finally {
      clearTimeout(t);
    }
  }
  return { ok: false, url: current, reason: "error", detail: "too many redirects" };
}

/** Minimal robots.txt evaluation for the `*` group (longest matching rule wins; Allow wins ties). Pure. */
export function robotsAllows(robots: string, path: string): boolean {
  const rules: { allow: boolean; pat: string }[] = [];
  let applies = false;
  let inAgents = false;
  for (const line of robots.split(/\r?\n/)) {
    const m = /^\s*([A-Za-z-]+)\s*:\s*([^#]*)/.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const val = m[2].trim();
    if (key === "user-agent") {
      if (!inAgents) applies = false;
      inAgents = true;
      if (val === "*" || /bcn-building-mcp/i.test(val)) applies = true;
    } else {
      inAgents = false;
      if (applies && (key === "allow" || key === "disallow") && val) rules.push({ allow: key === "allow", pat: val });
    }
  }
  let best: { allow: boolean; len: number } = { allow: true, len: -1 };
  for (const r of rules) {
    const end = r.pat.endsWith("$");
    const src = (end ? r.pat.slice(0, -1) : r.pat).split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*");
    if (!new RegExp(`^${src}${end ? "$" : ""}`).test(path)) continue;
    if (r.pat.length > best.len || (r.pat.length === best.len && r.allow)) best = { allow: r.allow, len: r.pat.length };
  }
  return best.allow;
}
