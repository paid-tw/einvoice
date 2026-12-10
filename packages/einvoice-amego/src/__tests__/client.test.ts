import { http, HttpResponse } from "msw";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAmegoProvider } from "../provider.js";
import { clearTimeSyncCache } from "../client.js";
import { BASE, parseBody, server } from "./server.js";
import { ISSUE_OK, TIME_OK } from "./fixtures.js";

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());
beforeEach(() => clearTimeSyncCache());

const cfg = { sellerUbn: "12345678", appKey: "k", baseUrl: BASE };

describe("retry (network only, opt-in)", () => {
  it("retries transient network failures then succeeds", async () => {
    let attempts = 0;
    server.use(
      http.post(`${BASE}/json/f0401`, () => {
        attempts++;
        if (attempts < 3) return HttpResponse.error();
        return HttpResponse.json(ISSUE_OK);
      }),
    );
    const provider = createAmegoProvider({
      ...cfg,
      retry: { maxRetries: 3, baseDelayMs: 1 },
    });
    const res = await provider.issue({
      orderId: "o1",
      buyer: {},
      items: [{ description: "x", quantity: 1, unitPrice: 105, amount: 105 }],
      amount: { salesAmount: 105, taxAmount: 0, totalAmount: 105 },
      taxType: "TAXABLE",
      priceMode: "TAX_INCLUSIVE",
    });
    expect(res.invoiceNumber).toBe("AA26513024");
    expect(attempts).toBe(3);
  });

  it("does NOT retry business errors (code !== 0)", async () => {
    let attempts = 0;
    server.use(
      http.post(`${BASE}/json/f0501`, () => {
        attempts++;
        return HttpResponse.json({ code: 3050141, msg: "已存在折讓單" });
      }),
    );
    const provider = createAmegoProvider({ ...cfg, retry: { maxRetries: 3, baseDelayMs: 1 } });
    await provider.void({ invoiceNumber: "AA1", reason: "x" }).catch(() => {});
    expect(attempts).toBe(1);
  });
});

describe("transport errors", () => {
  it("wraps a non-JSON POST response as a PROVIDER error", async () => {
    server.use(http.post(`${BASE}/json/f0501`, () => new HttpResponse("<html/>", { status: 502 })));
    const err = await createAmegoProvider(cfg)
      .void({ invoiceNumber: "AA1", reason: "x" })
      .catch((e) => e);
    expect(err.code).toBe("PROVIDER");
    expect(err.rawCode).toBe("502");
  });

  it("wraps a time() GET network failure as a NETWORK error", async () => {
    server.use(http.get(`${BASE}/json/time`, () => HttpResponse.error()));
    const err = await createAmegoProvider(cfg)
      .time()
      .catch((e) => e);
    expect(err.code).toBe("NETWORK");
    expect(err.provider).toBe("amego");
  });

  it("falls back to local time when syncTime is on but the time GET fails", async () => {
    server.use(
      http.get(`${BASE}/json/time`, () => HttpResponse.error()),
      http.post(`${BASE}/json/f0501`, () => HttpResponse.json({ code: 0 })),
    );
    // Should still succeed (request proceeds with local time, no throw).
    await expect(
      createAmegoProvider({ ...cfg, syncTime: true }).void({ invoiceNumber: "AA1", reason: "x" }),
    ).resolves.toMatchObject({ status: "VOIDED" });
  });
});

describe("time sync (opt-in)", () => {
  it("applies the server clock offset to the signed timestamp", async () => {
    let sentTime: string | undefined;
    server.use(
      http.get(`${BASE}/json/time`, () => HttpResponse.json(TIME_OK)),
      http.post(`${BASE}/json/f0501`, async ({ request }) => {
        sentTime = parseBody(await request.text()).time ?? undefined;
        return HttpResponse.json({ code: 0 });
      }),
    );
    const provider = createAmegoProvider({ ...cfg, syncTime: true });
    await provider.void({ invoiceNumber: "AA1", reason: "x" });
    // Server time fixture is fixed; the request should use it (offset applied).
    expect(sentTime).toBe(String(TIME_OK.timestamp));
  });

  it("clears timeOffsetCache and retries once on code 15 when syncTime is enabled (without retry option)", async () => {
    let timeCalls = 0;
    let voidCalls = 0;
    const sentTimes: string[] = [];
    server.use(
      http.get(`${BASE}/json/time`, () => {
        timeCalls++;
        return HttpResponse.json({
          ...TIME_OK,
          timestamp: timeCalls === 1 ? 1000 : 2000,
        });
      }),
      http.post(`${BASE}/json/f0501`, async ({ request }) => {
        voidCalls++;
        sentTimes.push(parseBody(await request.text()).time ?? "");
        if (voidCalls === 1) return HttpResponse.json({ code: 15, msg: "Time 錯誤" });
        return HttpResponse.json({ code: 0 });
      }),
    );

    const provider = createAmegoProvider({ ...cfg, syncTime: true });
    await expect(provider.void({ invoiceNumber: "AA1", reason: "x" })).resolves.toMatchObject({
      status: "VOIDED",
    });
    expect(timeCalls).toBe(2);
    expect(voidCalls).toBe(2);
    expect(sentTimes[0]).not.toBe(sentTimes[1]);
  });

  it("stops after 1 resync attempt if code 15 persists", async () => {
    let timeCalls = 0;
    let voidCalls = 0;
    server.use(
      http.get(`${BASE}/json/time`, () => {
        timeCalls++;
        return HttpResponse.json(TIME_OK);
      }),
      http.post(`${BASE}/json/f0501`, () => {
        voidCalls++;
        return HttpResponse.json({ code: 15, msg: "Time 錯誤" });
      }),
    );

    const provider = createAmegoProvider({ ...cfg, syncTime: true });
    const err = await provider.void({ invoiceNumber: "AA1", reason: "x" }).catch((e) => e);
    expect(err.rawCode).toBe("15");
    expect(err.code).toBe("AUTH");
    expect(timeCalls).toBe(2);
    expect(voidCalls).toBe(2);
  });

  it("does not retry code 15 when syncTime is disabled", async () => {
    let voidCalls = 0;
    server.use(
      http.post(`${BASE}/json/f0501`, () => {
        voidCalls++;
        return HttpResponse.json({ code: 15, msg: "Time 錯誤" });
      }),
    );

    const provider = createAmegoProvider(cfg);
    const err = await provider.void({ invoiceNumber: "AA1", reason: "x" }).catch((e) => e);
    expect(err.rawCode).toBe("15");
    expect(voidCalls).toBe(1);
  });
});
