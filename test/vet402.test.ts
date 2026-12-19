import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
// A fake private key. It holds nothing and is used only to sign in tests.
const TEST_KEY = "0x" + "11".repeat(32);
import { AgentError, BASE, Vet402BlockError, callAgent, capsFromEnv } from "../src/agent.ts";
import { checkBeforePay, resetVet402Cache } from "../src/vet402.ts";

beforeEach(() => {
  resetVet402Cache();
});

const VET_BASE = "https://vet402.test/api/v1";
const VET_KEY = "test-key";

const challenge = { x402Version: 2, error: "Payment required",
  resource: { url: "https://x402-weather-agent.onrender.com/briefing", description: "briefing", mimeType: "application/json" },
  accepts: [{ scheme: "exact", network: "eip155:42220", amount: "10000",
    asset: "0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e",
    payTo: "0x604052C4C5E1b179B24F470aC9eBdFcC2E8ADc51", maxTimeoutSeconds: 300,
    extra: { name: "Tether USD", version: "1" } }] };

function urlOf(input: unknown): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return String((input as { url?: string } | null)?.url ?? input);
}

function payEnv(withKey: boolean): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { WEATHER_AGENT_PRIVATE_KEY: TEST_KEY };
  if (withKey) {
    env.VET402_API_KEY = VET_KEY;
    env.VET402_BASE_URL = VET_BASE;
  }
  return env;
}

function client(vet: (url: string, init?: RequestInit) => Promise<Response> | Response) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetchFn = async (input: unknown, init?: RequestInit) => {
    const url = urlOf(input);
    calls.push({ url, init });
    if (url.includes("vet402")) return await vet(url, init);
    const headers = new Headers(init?.headers ?? (input as { headers?: HeadersInit } | null)?.headers);
    if (!headers.has("payment-signature") && !headers.has("x-payment"))
      return new Response(JSON.stringify(challenge), { status: 402, headers: { "content-type": "application/json", "payment-required": Buffer.from(JSON.stringify(challenge)).toString("base64") } });
    return new Response(JSON.stringify({ city: "NYC" }), { status: 200 });
  };
  return { calls, fetchFn };
}

function paid(path: string, withKey: boolean, vet: (url: string, init?: RequestInit) => Promise<Response> | Response) {
  const { calls, fetchFn } = client(vet);
  const caps = capsFromEnv({ MAX_PAYMENT_USD: "0.05", MAX_SESSION_USD: "1.00" } as NodeJS.ProcessEnv);
  const before = caps.spentUsd;
  const run = () => callAgent(path, { paid: true, priceUsd: 0.01, caps, env: payEnv(withKey), fetchFn: fetchFn as typeof fetch });
  return { calls, caps, before, run };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function assertBearer(init?: RequestInit) {
  assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${VET_KEY}`);
}

function decisionHandler(path: string, recommendation: string) {
  const id = `res_${recommendation.toLowerCase()}_0123456789`;
  const target = `${BASE}${path}`;
  return async (url: string, init?: RequestInit) => {
    assertBearer(init);
    if (url.includes("/resolve?")) {
      assert.equal(url, `${VET_BASE}/resolve?method=GET&q=${encodeURIComponent(target)}`);
      return json({ resource: { resource_id: id } });
    }
    assert.equal(url, `${VET_BASE}/resources/${id}/decision?role=payer`);
    return json({ recommendation });
  };
}

test("no vet402 key: the check is skipped and the call is paid", async () => {
  const { calls, caps, run } = paid("/briefing?city=NYC", false, async () => { throw new Error("vet402 was called"); });
  assert.deepEqual(await run(), { city: "NYC" });
  assert.equal(calls.some((c) => c.url.includes("vet402")), false);
  assert.equal(caps.spentUsd, 0.01);
});

test("ALLOW decision: payment goes ahead", async () => {
  const path = "/briefing?city=Chicago";
  const { calls, caps, run } = paid(path, true, decisionHandler(path, "ALLOW"));
  assert.deepEqual(await run(), { city: "NYC" });
  assert.equal(caps.spentUsd, 0.01);
  assert.ok(calls.some((c) => c.url.includes("onrender.com")));
});

test("WARN decision: payment goes ahead", async () => {
  const path = "/briefing?city=Miami";
  const { calls, caps, run } = paid(path, true, decisionHandler(path, "WARN"));
  assert.deepEqual(await run(), { city: "NYC" });
  assert.equal(caps.spentUsd, 0.01);
  assert.ok(calls.some((c) => c.url.includes("/decision")));
});

test("BLOCK decision: no payment, AgentError, spentUsd restored", async () => {
  const path = "/briefing?city=Houston";
  const { calls, caps, before, run } = paid(path, true, decisionHandler(path, "BLOCK"));
  await assert.rejects(run, (err: unknown) => {
    assert.ok(err instanceof AgentError);
    assert.ok(err instanceof Vet402BlockError);
    assert.equal((err as Vet402BlockError).url, `${BASE}${path}`);
    assert.match((err as Vet402BlockError).resourceId, /^res_block_/);
    assert.match((err as AgentError).message, /vet402 BLOCK/);
    return true;
  });
  assert.equal(caps.spentUsd, before);
  assert.equal(calls.some((c) => c.url.startsWith(BASE)), false);
  assert.equal(calls.some((c) => new Headers(c.init?.headers).has("payment-signature") || new Headers(c.init?.headers).has("x-payment")), false);
  assert.ok(calls.some((c) => c.url.includes("/decision")));
});

test("vet402 HTTP 500: payment goes ahead", async () => {
  const { calls, caps, run } = paid("/briefing?city=LA", true, async (url, init) => {
    assertBearer(init);
    assert.match(url, /\/resolve\?/);
    return new Response("down", { status: 500 });
  });
  assert.deepEqual(await run(), { city: "NYC" });
  assert.equal(caps.spentUsd, 0.01);
  assert.ok(calls.some((c) => c.url.includes("onrender.com")));
});

test("vet402 timeout: payment goes ahead", async () => {
  const { calls, caps, run } = paid("/briefing?city=Boston", true, async (_url, init) => {
    assertBearer(init);
    assert.ok(init?.signal);
    assert.equal(init.signal.aborted, false);
    throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
  });
  assert.deepEqual(await run(), { city: "NYC" });
  assert.equal(caps.spentUsd, 0.01);
  assert.ok(calls.some((c) => c.url.includes("onrender.com")));
});

test("vet402 has no resource: payment goes ahead", async () => {
  const path = "/briefing?city=SF";
  const { calls, caps, run } = paid(path, true, async (url, init) => {
    assertBearer(init);
    assert.equal(url, `${VET_BASE}/resolve?method=GET&q=${encodeURIComponent(`${BASE}${path}`)}`);
    return json({ endpoints: [] });
  });
  assert.deepEqual(await run(), { city: "NYC" });
  assert.equal(caps.spentUsd, 0.01);
  assert.equal(calls.filter((c) => c.url.includes("vet402")).length, 1);
});

test("free call does not ask vet402", async () => {
  const calls: string[] = [];
  const fetchFn = async (input: unknown) => {
    calls.push(urlOf(input));
    return new Response(JSON.stringify({ city: "London" }), { status: 200 });
  };
  assert.deepEqual(await callAgent("/sample", { env: payEnv(true), fetchFn: fetchFn as typeof fetch }), { city: "London" });
  assert.deepEqual(calls, [`${BASE}/sample`]);
});

test('lowercase " block " is treated as BLOCK', async () => {
  const path = "/briefing?city=Austin";
  const { calls, caps, before, run } = paid(path, true, decisionHandler(path, " block "));
  await assert.rejects(run, (err: unknown) => {
    assert.ok(err instanceof Vet402BlockError);
    assert.equal((err as Vet402BlockError).url, `${BASE}${path}`);
    assert.match((err as Vet402BlockError).message, /vet402 BLOCK/);
    return true;
  });
  assert.equal(caps.spentUsd, before);
  assert.equal(calls.some((c) => c.url.startsWith(BASE)), false);
  assert.equal(calls.some((c) => new Headers(c.init?.headers).has("payment-signature") || new Headers(c.init?.headers).has("x-payment")), false);
});

test('MAYBE gives checked:false with the unknown-recommendation note', async () => {
  const path = "/briefing?city=Maybe";
  const target = `${BASE}${path}`;
  const result = await checkBeforePay(target, "GET", payEnv(true), (async (input: unknown, init?: RequestInit) => {
    return decisionHandler(path, "MAYBE")(urlOf(input), init);
  }) as typeof fetch);
  assert.deepEqual(result, { checked: false, note: "vet402: unknown recommendation" });
  const { caps, run } = paid(path, true, decisionHandler(path, "MAYBE"));
  assert.deepEqual(await run(), { city: "NYC" });
  assert.equal(caps.spentUsd, 0.01);
});

test("decision HTTP 500 drops the cached id so the next call resolves again", async () => {
  const target = `${BASE}/briefing?city=Evict`;
  const seen: string[] = [];
  let resolveSignal: AbortSignal | undefined;
  let decisionSignal: AbortSignal | undefined;
  const fetchFn = async (input: unknown, init?: RequestInit) => {
    const url = urlOf(input);
    assertBearer(init);
    if (url.includes("/resolve?")) {
      seen.push("resolve");
      if (!resolveSignal) resolveSignal = init?.signal ?? undefined;
      return json({ resource: { resource_id: "res_err_0123456789" } });
    }
    seen.push("decision");
    if (!decisionSignal) decisionSignal = init?.signal ?? undefined;
    return new Response("down", { status: 500 });
  };
  const env = payEnv(true);
  const first = await checkBeforePay(target, "GET", env, fetchFn as typeof fetch);
  const second = await checkBeforePay(target, "GET", env, fetchFn as typeof fetch);
  assert.equal(first.checked, false);
  assert.equal(second.checked, false);
  assert.deepEqual(seen, ["resolve", "decision", "resolve", "decision"]);
  assert.ok(resolveSignal);
  assert.equal(resolveSignal, decisionSignal);
});

test("a fetch that ends only when aborted returns checked:false within the short budget", { timeout: 3000 }, async () => {
  const target = `${BASE}/briefing?city=Hang`;
  let aborted = false;
  const fetchFn = (_input: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal;
    if (!signal) {
      reject(new Error("missing signal"));
      return;
    }
    const onAbort = () => {
      aborted = true;
      const reason = signal.reason;
      reject(reason instanceof Error ? reason : new DOMException("The operation was aborted", "AbortError"));
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  const env = payEnv(true);
  env.VET402_TIMEOUT_MS = "80";
  const started = Date.now();
  const result = await checkBeforePay(target, "GET", env, fetchFn as typeof fetch);
  const elapsed = Date.now() - started;
  assert.equal(aborted, true);
  assert.equal(result.checked, false);
  assert.ok(elapsed < 2000, `elapsed ${elapsed}ms`);
});

test("resolve query encodes the method", async () => {
  const target = `${BASE}/briefing?city=Encode`;
  const method = "FOO/BAR?";
  let seen = "";
  const fetchFn = async (input: unknown, init?: RequestInit) => {
    seen = urlOf(input);
    assertBearer(init);
    return json({ endpoints: [] });
  };
  const result = await checkBeforePay(target, method, payEnv(true), fetchFn as typeof fetch);
  assert.equal(result.checked, false);
  assert.equal(seen, `${VET_BASE}/resolve?method=${encodeURIComponent(method)}&q=${encodeURIComponent(target)}`);
});

function countingVet() {
  const calls: string[] = [];
  const fetchFn = (async (input: unknown) => {
    const url = urlOf(input);
    calls.push(url);
    if (url.includes("/resolve?")) return new Response(JSON.stringify({ resource: { resource_id: "res_" + calls.length } }), { status: 200 });
    return new Response(JSON.stringify({ recommendation: "ALLOW" }), { status: 200 });
  }) as typeof fetch;
  return { calls, fetchFn, resolves: () => calls.filter((c) => c.includes("/resolve?")).length };
}

test("the id cache holds at most 500 entries and drops the oldest first", async () => {
  const v = countingVet();
  const env = { VET402_API_KEY: VET_KEY, VET402_BASE_URL: VET_BASE };
  for (let i = 0; i <= 500; i++) await checkBeforePay(`https://seller.example/p${i}`, "GET", env, v.fetchFn);
  assert.equal(v.resolves(), 501);
  await checkBeforePay("https://seller.example/p500", "GET", env, v.fetchFn);
  assert.equal(v.resolves(), 501);
  await checkBeforePay("https://seller.example/p0", "GET", env, v.fetchFn);
  assert.equal(v.resolves(), 502);
});

test("a different VET402_BASE_URL resolves again", async () => {
  const v = countingVet();
  const seller = "https://seller.example/base";
  await checkBeforePay(seller, "GET", { VET402_API_KEY: VET_KEY, VET402_BASE_URL: VET_BASE }, v.fetchFn);
  await checkBeforePay(seller, "GET", { VET402_API_KEY: VET_KEY, VET402_BASE_URL: VET_BASE }, v.fetchFn);
  assert.equal(v.resolves(), 1);
  await checkBeforePay(seller, "GET", { VET402_API_KEY: VET_KEY, VET402_BASE_URL: "https://other.test/api/v1" }, v.fetchFn);
  assert.equal(v.resolves(), 2);
});

test("an empty, zero or out-of-range VET402_TIMEOUT_MS falls back to 5 seconds", async () => {
  for (const value of ["", "0", "1e20"]) {
    resetVet402Cache();
    const v = countingVet();
    const r = await checkBeforePay("https://seller.example/t", "GET", { VET402_API_KEY: VET_KEY, VET402_BASE_URL: VET_BASE, VET402_TIMEOUT_MS: value }, v.fetchFn);
    assert.deepEqual([r.checked, r.recommendation], [true, "ALLOW"]);
  }
});
