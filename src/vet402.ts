/**
 * An optional check against vet402 (https://vet402.com/docs/api) before a paid call is signed.
 * Off unless VET402_API_KEY is set. vet402 probes x402 seller URLs and returns a decision
 * about paying one URL.
 *
 * Only BLOCK stops the call. ALLOW, WARN, a URL vet402 does not list for this method, an
 * unknown recommendation, or any error: the call goes ahead as before. Resolve and the
 * decision share one budget, VET402_TIMEOUT_MS or 5 seconds.
 */

// Resource id keyed by API base, method, and URL. A miss is not stored, so a record vet402
// adds later is picked up on the next call. A stored id is dropped when the decision request
// fails. The map keeps at most 500 ids, dropping the oldest on insert.
const ids = new Map<string, string>();
const MAX_IDS = 500;

export type Vet402Check = { checked: boolean; recommendation?: string; resourceId?: string; note?: string };

type Resolved = {
  resource?: { resource_id?: string };
  endpoints?: { canonical_url?: string; method?: string }[];
  method_fallback?: { matched_method?: string };
} | null;

const KNOWN = new Set(["ALLOW", "WARN", "BLOCK"]);

function api(env: NodeJS.ProcessEnv): string {
  return (env.VET402_BASE_URL ?? "https://vet402.com/api/v1").replace(/\/+$/, "");
}

function idKey(base: string, method: string, url: string): string {
  return JSON.stringify([base, method, url]);
}

// Tests reset this so cases do not share a resolved id.
export function resetVet402Cache(): void {
  ids.clear();
}

function rememberId(key: string, id: string): void {
  if (ids.size >= MAX_IDS) {
    const oldest = ids.keys().next().value;
    if (oldest !== undefined) ids.delete(oldest);
  }
  ids.set(key, id);
}

async function getJson(url: string, fetchFn: typeof fetch, headers: Record<string, string>, signal: AbortSignal): Promise<unknown> {
  const res = await fetchFn(url, { headers, signal });
  if (!res.ok) throw new Error(`vet402 HTTP ${res.status}`);
  return res.json();
}

/**
 * Only a record for this method counts. A decision made from another method's record is not
 * used, so the URL is treated as not listed and only the method vet402 has is noted.
 */
function missNote(r: Resolved, url: string): string {
  const other = r?.method_fallback?.matched_method ?? r?.endpoints?.find((e) => e.canonical_url === url)?.method;
  return other ? `vet402: method mismatch (only ${other} on record)` : "vet402: url not listed";
}

// env defaults to process.env. callAgent passes its own env object when the caller set one,
// the same way the payer key is read, so a test env does not pick up an outside key.
export async function checkBeforePay(url: string, method: string, env: NodeJS.ProcessEnv = process.env, fetchFn: typeof fetch = fetch): Promise<Vet402Check> {
  const key = env.VET402_API_KEY?.trim();
  if (!key) return { checked: false };
  const base = api(env);
  const cacheKey = idKey(base, method, url);
  let cached = false;
  try {
    // One budget for both requests, so the total wait is at most this long.
    const raw = env.VET402_TIMEOUT_MS?.trim();
    const timeoutMs = raw ? Number(raw) : NaN;
    const signal = AbortSignal.timeout(Number.isFinite(timeoutMs) && timeoutMs > 0 && timeoutMs <= 5_000 ? timeoutMs : 5_000);
    const headers = { Authorization: `Bearer ${key}` };
    let id = ids.get(cacheKey);
    if (!id) {
      const r = (await getJson(`${base}/resolve?method=${encodeURIComponent(method)}&q=${encodeURIComponent(url)}`, fetchFn, headers, signal)) as Resolved;
      id = r?.resource?.resource_id;
      if (!id) return { checked: false, note: missNote(r, url) };
      rememberId(cacheKey, id);
    }
    cached = true;
    const d = (await getJson(`${base}/resources/${id}/decision?role=payer`, fetchFn, headers, signal)) as {
      recommendation?: string;
    } | null;
    const recommendation = String(d?.recommendation ?? "").trim().toUpperCase();
    if (!KNOWN.has(recommendation)) return { checked: false, note: "vet402: unknown recommendation" };
    return { checked: true, recommendation, resourceId: id };
  } catch (e) {
    if (cached) ids.delete(cacheKey);
    return { checked: false, note: `vet402: ${String((e as Error)?.message ?? e).slice(0, 80)}` };
  }
}
