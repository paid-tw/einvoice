import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { InvoiceErrorCode, isInvoiceError } from "@paid-tw/einvoice";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { EZPAY_ENDPOINTS } from "../index.js";
import { createEzpayProvider } from "../provider.js";
import { BASE, ezSuccess, server, testProvider } from "./server.js";

/**
 * Replays responses recorded from ezPay's test host (cinv), so parsing is
 * checked against the fields ezPay really sends rather than our reading of the
 * manual. Needs the same EZPAY_* credentials as the live suite.
 *
 *   EZPAY_RECORD=1 …vitest run recorded   re-record recordings/cinv.json
 *   EZPAY_LIVE=1   …vitest run recorded   fail if cinv's fields drifted from it
 *
 * Without a 字軌 for the current period cinv only takes held invoices, so the
 * issued/voided interactions keep their previous recording (or are skipped).
 */
const FILE = new URL("./recordings/cinv.json", import.meta.url);
const { EZPAY_MERCHANT_ID, EZPAY_HASH_KEY, EZPAY_HASH_IV } = process.env;
const credentials = Boolean(EZPAY_MERCHANT_ID && EZPAY_HASH_KEY && EZPAY_HASH_IV);
const record = process.env.EZPAY_RECORD === "1" && credentials;
const live = process.env.EZPAY_LIVE === "1" && credentials;

type Name = "queryHeld" | "queryScheduled" | "issueNoTrack" | "queryIssued" | "queryVoided";
interface Interaction {
  recordedAt: string;
  endpoint: string;
  status: string;
  message: string;
  /** The parsed `Result`, sanitized. */
  result: Record<string, unknown>;
}
type Recording = Partial<Record<Name, Interaction>>;

/** Values that identify the account that made the recording. */
const REDACT: Record<string, string> = {
  MerchantID: "TEST1234567890",
  CheckCode: "0".repeat(64),
  CarrierNum: "test@example.com",
};

/** Run the scenario against cinv, capturing each named response off the wire. */
async function capture(): Promise<Recording> {
  const wire: Array<Promise<Omit<Interaction, "recordedAt">>> = [];
  const passthrough = setupServer();
  passthrough.events.on("response:bypass", ({ request, response }) => {
    wire.push(
      response
        .clone()
        .json()
        .then((json) => {
          const body = json as { Status: string; Message: string; Result?: unknown };
          const result = (
            typeof body.Result === "string" ? JSON.parse(body.Result || "{}") : (body.Result ?? {})
          ) as Record<string, unknown>;
          for (const key of Object.keys(REDACT)) if (result[key]) result[key] = REDACT[key];
          const endpoint = new URL(request.url).pathname;
          return { endpoint, status: body.Status, message: body.Message, result };
        }),
    );
  });
  passthrough.listen({ onUnhandledRequest: "bypass" });
  try {
    const p = createEzpayProvider({
      merchantId: EZPAY_MERCHANT_ID!,
      hashKey: EZPAY_HASH_KEY!,
      hashIV: EZPAY_HASH_IV!,
      mode: "TEST",
    });
    const out: Recording = {};
    const keep = async (name: Name) => {
      const last = await wire.at(-1)!;
      out[name] = { recordedAt: new Date().toISOString(), ...last };
    };
    const input = (suffix: string) => ({
      orderId: `RC${Date.now()}${suffix}`,
      buyer: { name: "測試", email: "test@example.com" },
      items: [{ description: "整合測試商品", quantity: 1, unitPrice: 105, amount: 105 }],
      amount: { salesAmount: 100, taxAmount: 5, totalAmount: 105 },
      taxType: "TAXABLE" as const,
      priceMode: "TAX_INCLUSIVE" as const,
      // Not printed: cinv cannot build the paper barcode of a held invoice (IMG20004).
      carrier: { type: "MEMBER" as const, code: "test@example.com" },
    });

    const held = input("H");
    await p.issuePending(held);
    await p.query({ orderId: held.orderId, providerOptions: { totalAmt: 105 } });
    await keep("queryHeld");

    // Auto-issues a week later, by when this recording is long done.
    const nextWeek = new Date(Date.now() + 7 * 86_400_000);
    const createStatusTime = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Taipei" }).format(
      nextWeek,
    );
    const scheduled = input("S");
    await p.issuePending({
      ...scheduled,
      providerOptions: { Status: "3", CreateStatusTime: createStatusTime },
    });
    await p.query({ orderId: scheduled.orderId, providerOptions: { totalAmt: 105 } });
    await keep("queryScheduled");

    try {
      const issued = await p.issue(input("A"));
      const lookup = {
        invoiceNumber: issued.invoiceNumber,
        providerOptions: { randomNum: issued.randomCode },
      };
      await p.query(lookup);
      await keep("queryIssued");
      await p.void({ invoiceNumber: issued.invoiceNumber, reason: "錄製作廢" });
      await p.query(lookup);
      await keep("queryVoided");
    } catch (e) {
      if (!isInvoiceError(e) || e.code !== InvoiceErrorCode.NUMBER_EXHAUSTED) throw e;
      await keep("issueNoTrack");
    }
    return out;
  } finally {
    passthrough.close();
  }
}

/** Key → type tree, so a live response can be compared with a recording by shape. */
function shape(value: unknown): unknown {
  if (Array.isArray(value)) return value.length ? [shape(value[0])] : [];
  if (value === null || typeof value !== "object") return value === null ? "null" : typeof value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => [k, shape(v)]),
  );
}

const load = (): Recording => (existsSync(FILE) ? JSON.parse(readFileSync(FILE, "utf8")) : {});

describe.runIf(live && !record)("ezPay cinv vs recording", () => {
  it("still answers with the recorded fields and types", { timeout: 60_000 }, async () => {
    const saved = load();
    for (const [name, { result }] of Object.entries(await capture())) {
      const recorded = saved[name as Name];
      expect(recorded, `${name} was never recorded; run with EZPAY_RECORD=1`).toBeDefined();
      expect(shape(result), name).toEqual(shape(recorded!.result));
    }
  });
});

if (record) {
  const text = `${JSON.stringify({ ...load(), ...(await capture()) }, null, 2)}\n`;
  for (const secret of [EZPAY_MERCHANT_ID!, EZPAY_HASH_KEY!, EZPAY_HASH_IV!]) {
    if (text.includes(secret)) throw new Error("Recording contains a credential; not written");
  }
  writeFileSync(FILE, text);
}
const rec = load();

describe("ezPay recorded responses", () => {
  beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
  afterEach(() => server.resetHandlers());
  afterAll(() => server.close());

  const query = (name: Name, override: Record<string, unknown> = {}) => {
    const { endpoint, result } = rec[name]!;
    server.use(
      http.post(`${BASE}${endpoint}`, () =>
        HttpResponse.json(ezSuccess({ ...result, ...override })),
      ),
    );
    return testProvider().query({
      orderId: String(result.MerchantOrderNo),
      providerOptions: { totalAmt: 105 },
    });
  };

  // cinv answers UploadStatus "1" and a zero CreateTime before anything is issued.
  it.each([
    ["queryHeld", "0"],
    ["queryScheduled", "3"],
  ] as const)("%s: a not-yet-issued invoice has no uploadStatus", async (name, invoiceStatus) => {
    const { endpoint, result } = rec[name]!;
    expect(endpoint).toBe(EZPAY_ENDPOINTS.search.path);
    expect(result).toMatchObject({
      InvoiceStatus: invoiceStatus,
      UploadStatus: "1",
      CreateTime: "0000-00-00 00:00:00",
    });
    const res = await query(name);
    expect(res).toMatchObject({
      invoiceNumber: "", // no number until issued
      orderId: result.MerchantOrderNo,
      randomCode: result.RandomNum,
      status: "ISSUED", // the unified model has no pending status
      amount: { salesAmount: 100, taxAmount: 5, totalAmount: 105 },
      buyer: { name: "測試", email: "test@example.com" },
    });
    expect(res).not.toHaveProperty("uploadStatus");
    expect(res.invoiceDate.getTime()).not.toBeNaN();
  });

  it("maps the recorded 無字軌 answer to NUMBER_EXHAUSTED", async () => {
    const { endpoint, status, message } = rec.issueNoTrack!;
    server.use(
      http.post(`${BASE}${endpoint}`, () =>
        HttpResponse.json({ Status: status, Message: message, Result: [] }),
      ),
    );
    const err = await testProvider()
      .issue({
        orderId: "ORDER_1",
        buyer: { name: "測試", email: "test@example.com" },
        items: [{ description: "整合測試商品", quantity: 1, unitPrice: 105, amount: 105 }],
        amount: { salesAmount: 100, taxAmount: 5, totalAmount: 105 },
        taxType: "TAXABLE",
        priceMode: "TAX_INCLUSIVE",
      })
      .catch((e) => e);
    expect(err).toMatchObject({ code: "NUMBER_EXHAUSTED", rawCode: "LIB10001" });
  });

  it.skipIf(!rec.queryIssued)("an issued invoice → ISSUED, UPLOADED", async () => {
    expect(rec.queryIssued!.result).toMatchObject({ InvoiceStatus: "1", UploadStatus: "1" });
    const res = await query("queryIssued");
    expect(res).toMatchObject({ status: "ISSUED", uploadStatus: "UPLOADED" });
    expect(res.invoiceDate.getTime()).not.toBeNaN();
  });

  it.skipIf(!rec.queryVoided)("a voided invoice → VOIDED", async () => {
    expect(rec.queryVoided!.result).toMatchObject({ InvoiceStatus: "2" });
    expect(await query("queryVoided")).toMatchObject({ status: "VOIDED" });
  });

  // Documented but never seen on cinv: a recorded response with the statuses swapped.
  it("reports UploadStatus 4 (上傳逾時) as TIMED_OUT", async () => {
    const res = await query("queryHeld", { InvoiceStatus: "1", UploadStatus: "4" });
    expect(res.uploadStatus).toBe("TIMED_OUT");
  });
});
