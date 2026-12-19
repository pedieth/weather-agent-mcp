import { x402Client, wrapFetchWithPayment } from "@x402/fetch";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";
import { checkBeforePay } from "./vet402.js";

export const BASE = process.env.WEATHER_AGENT_URL ?? "https://x402-weather-agent.onrender.com";
export const NETWORK = "eip155:42220";
export const USDT = "0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e";
export const USDC = "0xcebA9300f2b948710d2653dD7B07f33A8B32118C";
export const CITIES = ["NYC","Chicago","Miami","Houston","LA","Boston","SF","Denver","Seattle","Atlanta","London","Toronto","Paris","Tokyo","Dubai","Istanbul"] as const;
export const MARKET_CITIES = ["NYC","Chicago","Miami","Houston","LA","SF","Denver","Seattle","Atlanta","London","Toronto","Paris","Tokyo","Istanbul"] as const;

export interface Resource { resource: string; description?: string; method?: string; accepts?: { amount: string; asset: string }[] }
export interface Discovery { resources: Resource[]; freeResources: Resource[]; cities?: string[]; marketCities?: string[] }

export const FALLBACK: Discovery = {
  resources: [
    { resource: `${BASE}/briefing`, description: "Two-day weather briefing, $0.01 x402.", accepts: [{ amount: "10000", asset: USDT }] },
    { resource: `${BASE}/market-brief`, description: "Polymarket temperature market brief, $0.03 x402. Informational only.", accepts: [{ amount: "30000", asset: USDT }] },
  ],
  freeResources: [
    { resource: `${BASE}/sample`, description: "Free sample London briefing." },
    { resource: `${BASE}/status`, description: "Agent status." },
    { resource: `${BASE}/scoreboard`, description: "Free scoreboard, when available." },
  ],
  cities: [...CITIES], marketCities: [...MARKET_CITIES],
};

export async function loadDiscovery(fetchFn: typeof fetch = fetch, timeoutMs = 5000): Promise<Discovery> {
  try {
    // Bounded so a cold agent cannot hang startup before the stdio transport connects; falls back to FALLBACK.
    const r = await fetchFn(`${BASE}/.well-known/x402`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return FALLBACK;
    const d = (await r.json()) as Discovery;
    if (!Array.isArray(d.resources)) return FALLBACK;
    // Scoreboard may appear later; probe tool handles 404 gracefully.
    if (!d.freeResources?.some((x) => x.resource.endsWith("/scoreboard")))
      d.freeResources = [...(d.freeResources ?? []), { resource: `${BASE}/scoreboard`, description: "Free scoreboard, when available." }];
    return d;
  } catch { return FALLBACK; }
}

export class AgentError extends Error {}

// BLOCK is this error, not a match on the "vet402 BLOCK" message prefix. The text stays the same.
export class Vet402BlockError extends AgentError {
  url: string;
  resourceId: string;
  constructor(url: string, resourceId: string) {
    super(`vet402 BLOCK: ${url} refused before payment (resource ${resourceId.slice(0, 12)})`);
    this.url = url;
    this.resourceId = resourceId;
  }
}

export function mapError(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  if (/insufficient|balance/i.test(m)) return "Insufficient USDT/USDC balance on Celo in the payer wallet. Fund it and retry.";
  if (/spend|cap|exceed|max/i.test(m)) return `Payment cap exceeded: ${m}`;
  if (/fetch failed|ECONN|network|timeout/i.test(m)) return "Weather agent is unreachable (it may be waking up). Retry in a minute.";
  return m;
}

export interface Caps { maxPerCallUsd: number; sessionCapUsd: number; spentUsd: number }
export function capsFromEnv(env: NodeJS.ProcessEnv = process.env): Caps {
  return {
    maxPerCallUsd: Number(env.MAX_PAYMENT_USD ?? "0.05"),
    sessionCapUsd: Number(env.MAX_SESSION_USD ?? "1.00"),
    spentUsd: 0,
  };
}
export function checkCaps(caps: Caps, priceUsd: number): void {
  if (!(priceUsd > 0) || priceUsd > caps.maxPerCallUsd)
    throw new AgentError(`Price $${priceUsd} exceeds MAX_PAYMENT_USD cap $${caps.maxPerCallUsd}. Raise MAX_PAYMENT_USD to allow it.`);
  if (caps.spentUsd + priceUsd > caps.sessionCapUsd)
    throw new AgentError(`Session spend cap $${caps.sessionCapUsd} would be exceeded (spent $${caps.spentUsd.toFixed(2)}). Restart or raise MAX_SESSION_USD.`);
}

export function paidFetch(env: NodeJS.ProcessEnv = process.env, fetchFn: typeof fetch = fetch, maxUsd = 0.05) {
  const key = env.WEATHER_AGENT_PRIVATE_KEY;
  if (!key) throw new AgentError("No payer key: set WEATHER_AGENT_PRIVATE_KEY to a Celo wallet holding a little USDT or USDC. Free tools work without it.");
  const account = privateKeyToAccount((key.startsWith("0x") ? key : `0x${key}`) as `0x${string}`);
  const client = new x402Client((_v: number, accepts: any[]) =>
    accepts.find((a) => a.asset?.toLowerCase() === USDT.toLowerCase()) ?? accepts[0]);
  client.setSpendControls({
    allowedAssets: [
      { network: NETWORK, asset: USDT, maxAmountPerPayment: String(Math.round(maxUsd * 1e6)) },
      { network: NETWORK, asset: USDC, maxAmountPerPayment: String(Math.round(maxUsd * 1e6)) },
    ],
    maxAmountPerPayment: `$${maxUsd}` as `$${string}`,
  });
  client.register("eip155:*", new ExactEvmScheme(account as any, { rpcUrl: env.CELO_RPC_URL ?? "https://forno.celo.org" }));
  return wrapFetchWithPayment(fetchFn, client);
}

export async function callAgent(path: string, opts: { paid?: boolean; priceUsd?: number; caps?: Caps; env?: NodeJS.ProcessEnv; fetchFn?: typeof fetch } = {}): Promise<unknown> {
  const fetchFn = opts.fetchFn ?? fetch;
  try {
    let doFetch = fetchFn;
    if (opts.paid) {
      const caps = opts.caps ?? capsFromEnv(opts.env);
      const priceUsd = opts.priceUsd ?? 0;
      checkCaps(caps, priceUsd);
      // Reserve synchronously right after the cap check so parallel calls
      // see this spend and cannot jointly exceed the session cap.
      caps.spentUsd += priceUsd;
      let paymentSent = false;
      const trackingFetch: typeof fetch = async (input: any, init?: any) => {
        const headers = new Headers(init?.headers ?? input?.headers);
        if (headers.has("payment-signature") || headers.has("x-payment")) paymentSent = true;
        return fetchFn(input, init);
      };
      try {
        const payUrl = `${BASE}${path}`;
        const vet = await checkBeforePay(payUrl, "GET", opts.env, fetchFn);
        if (vet.checked && vet.recommendation === "BLOCK") throw new Vet402BlockError(payUrl, vet.resourceId ?? "");
        doFetch = paidFetch(opts.env, trackingFetch, caps.maxPerCallUsd);
        const r = await doFetch(`${BASE}${path}`, { signal: AbortSignal.timeout(60000) });
        if (r.status === 404) throw new AgentError(`Endpoint ${path} not available yet (404).`);
        if (!r.ok) throw new AgentError(mapError(new Error((await r.text()).slice(0, 300) || `HTTP ${r.status}`)));
        return await r.json();
      } catch (e) {
        // Refund the reservation only if no payment was sent. Once a signed
        // payment header went out, the payment may settle even if the
        // response failed, so the spend stays counted.
        if (!paymentSent) caps.spentUsd -= priceUsd;
        throw e;
      }
    }
    const r = await doFetch(`${BASE}${path}`, { signal: AbortSignal.timeout(60000) });
    if (r.status === 404) return { available: false, note: `${path} is not live yet (404). Try sample_briefing or agent_status.` };
    if (!r.ok) throw new AgentError(`Agent returned HTTP ${r.status}.`);
    return await r.json();
  } catch (e) {
    if (e instanceof AgentError) throw e;
    throw new AgentError(mapError(e));
  }
}
