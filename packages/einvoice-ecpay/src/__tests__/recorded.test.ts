import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ECPAY_SANDBOX } from "../config.js";
import { decryptData } from "../crypto.js";
import { ECPAY_ENDPOINTS } from "../index.js";
import { BASE, ecSuccess, server, testProvider } from "./server.js";
import { stageProvider, trackOptions } from "./stage.js";

/**
 * Replays responses recorded from ECPay stage, so parsing is checked against the
 * fields ECPay really sends rather than our reading of the docs.
 *
 *   ECPAY_RECORD=1 …vitest run recorded   re-record recordings/stage.json
 *   ECPAY_LIVE=1   …vitest run recorded   fail if stage's fields drifted from it
 *
 * Both issue three throwaway invoices on the public sandbox merchant.
 */
const FILE = new URL("./recordings/stage.json", import.meta.url);
const record = process.env.ECPAY_RECORD === "1";
const live = process.env.ECPAY_LIVE === "1";

type Name = "issue" | "queryIssued" | "queryReissued" | "queryAllowance" | "queryVoided";
interface Interaction {
  recordedAt: string;
  endpoint: string;
  /** The decrypted `Data`, sanitized. */
  data: Record<string, unknown>;
}
type Recording = Record<Name, Interaction>;

/** Values that identify the machine or account that made the recording. */
const REDACT: Record<string, string> = { IIS_IP: "192.0.2.1", IIS_Carrier_Num: "0".repeat(32) };

/** Run the scenario against stage, capturing each named response off the wire. */
async function capture(): Promise<Recording> {
  const wire: Array<Promise<Omit<Interaction, "recordedAt">>> = [];
  const passthrough = setupServer();
  passthrough.events.on("response:bypass", ({ request, response }) => {
    wire.push(
      response
        .clone()
        .json()
        .then((body) => {
          const { Data } = body as { Data: string };
          const data = decryptData<Record<string, unknown>>(
            Data,
            ECPAY_SANDBOX.hashKey,
            ECPAY_SANDBOX.hashIV,
          );
          for (const key of Object.keys(REDACT)) if (data[key]) data[key] = REDACT[key];
          return { endpoint: new URL(request.url).pathname, data };
        }),
    );
  });
  passthrough.listen({ onUnhandledRequest: "bypass" });
  try {
    const p = stageProvider();
    const providerOptions = await trackOptions(p);
    const out = {} as Recording;
    const keep = async (name: Name) => {
      const last = await wire.at(-1)!;
      out[name] = { recordedAt: new Date().toISOString(), ...last };
    };
    const input = (suffix: string) => ({
      orderId: `RC${Date.now()}${suffix}`,
      buyer: { email: "test@example.com" },
      items: [{ description: "整合測試商品", quantity: 2, unitPrice: 50, amount: 100 }],
      amount: { salesAmount: 100, taxAmount: 0, totalAmount: 100 },
      taxType: "TAXABLE" as const,
      priceMode: "TAX_INCLUSIVE" as const,
      carrier: { type: "MEMBER" as const },
      providerOptions,
    });
    const at = (d: Date) =>
      new Intl.DateTimeFormat("sv-SE", {
        timeZone: "Asia/Taipei",
        dateStyle: "short",
        timeStyle: "medium",
      }).format(d);

    const a = input("A");
    const issued = await p.issue(a);
    await keep("issue");
    await p.query({ orderId: a.orderId });
    await keep("queryIssued");
    await p.void({
      invoiceNumber: issued.invoiceNumber,
      reason: "錄製作廢",
      providerOptions: { invoiceDate: at(issued.invoiceDate).slice(0, 10) },
    });
    await p.query({ orderId: a.orderId });
    await keep("queryVoided");

    const b = input("B");
    const credited = await p.issue(b);
    await p.allowance({
      invoiceNumber: credited.invoiceNumber,
      allowanceId: b.orderId,
      items: b.items,
      amount: b.amount,
      providerOptions: { invoiceDate: at(credited.invoiceDate).slice(0, 10) },
    });
    await p.query({ orderId: b.orderId });
    await keep("queryAllowance");

    // Stage uploads at issue time; only a 註銷重開 leaves an invoice 未上傳.
    const c = input("C");
    const original = await p.issue(c);
    await p.voidWithReissue({
      invoiceNumber: original.invoiceNumber,
      voidReason: "錄製註銷重開",
      invoiceDate: at(original.invoiceDate),
      reissue: c,
    });
    await p.query({ orderId: c.orderId });
    await keep("queryReissued");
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

const load = (): Recording => JSON.parse(readFileSync(FILE, "utf8"));

describe.runIf(live && !record)("ECPay stage vs recording", () => {
  it("still answers with the recorded fields and types", { timeout: 60_000 }, async () => {
    const fresh = await capture();
    const pick = (r: Recording) =>
      Object.fromEntries(Object.entries(r).map(([k, v]) => [k, shape(v.data)]));
    expect(pick(fresh)).toEqual(pick(load()));
  });
});

describe("ECPay recorded responses", () => {
  let rec: Recording;
  beforeAll(async () => {
    if (record) writeFileSync(FILE, `${JSON.stringify(await capture(), null, 2)}\n`);
    if (!existsSync(FILE)) throw new Error("No recording; run with ECPAY_RECORD=1");
    rec = load();
    server.listen({ onUnhandledRequest: "error" });
  }, 60_000);
  afterEach(() => server.resetHandlers());
  afterAll(() => server.close());

  const serve = ({ endpoint, data }: Interaction, override: Record<string, unknown> = {}) =>
    server.use(
      http.post(`${BASE}${endpoint}`, () => HttpResponse.json(ecSuccess({ ...data, ...override }))),
    );
  const query = async (name: Name, override?: Record<string, unknown>) => {
    serve(rec[name], override);
    return testProvider().query({ orderId: String(rec[name].data.IIS_Relate_Number) });
  };

  it("parses an issue response", async () => {
    expect(rec.issue.endpoint).toBe(ECPAY_ENDPOINTS.issue);
    serve(rec.issue);
    const res = await testProvider().issue({
      orderId: "ORDER_1",
      buyer: { email: "test@example.com" },
      items: [{ description: "整合測試商品", quantity: 2, unitPrice: 50, amount: 100 }],
      amount: { salesAmount: 100, taxAmount: 0, totalAmount: 100 },
      taxType: "TAXABLE",
      priceMode: "TAX_INCLUSIVE",
      carrier: { type: "MEMBER" },
    });
    expect(res.invoiceNumber).toBe(rec.issue.data.InvoiceNo);
    expect(res.randomCode).toMatch(/^\d{4}$/);
    expect(res.invoiceDate.getTime()).not.toBeNaN();
  });

  it("parses every unified field of a GetIssue response", async () => {
    expect(rec.queryIssued.endpoint).toBe(ECPAY_ENDPOINTS.getIssue);
    const res = await query("queryIssued");
    expect(res).toMatchObject({
      invoiceNumber: rec.queryIssued.data.IIS_Number,
      randomCode: rec.queryIssued.data.IIS_Random_Number,
      orderId: rec.queryIssued.data.IIS_Relate_Number,
      amount: { salesAmount: 100, taxAmount: 0, totalAmount: 100 },
      buyer: { email: "test@example.com" },
      items: [{ description: "整合測試商品", quantity: 2, unitPrice: 50, amount: 100, unit: "式" }],
    });
    expect(res.buyer.ubn).toBeUndefined();
    expect(res.invoiceDate.getTime()).not.toBeNaN();
  });

  it.each([
    ["queryIssued", "1", "C", "ISSUED", "UPLOADED"],
    ["queryReissued", "0", "", "ISSUED", "PENDING"],
    ["queryAllowance", "1", "C", "ALLOWANCE", "UPLOADED"],
    ["queryVoided", "1", "C", "VOIDED", "UPLOADED"],
  ] as const)("%s: wire %j/%j → %s, %s", async (name, upload, turnkey, status, uploadStatus) => {
    expect(rec[name].data).toMatchObject({
      IIS_Upload_Status: upload,
      IIS_Turnkey_Status: turnkey,
    });
    expect(await query(name)).toMatchObject({ status, uploadStatus });
  });

  // Documented (E/P/G) but never seen on stage: a recorded response with only
  // the Turnkey status swapped.
  it.each([
    ["E", "FAILED"],
    ["P", "UPLOADING"],
    ["G", "UPLOADING"],
  ])("Turnkey %j → %s", async (turnkey, uploadStatus) => {
    const res = await query("queryIssued", { IIS_Turnkey_Status: turnkey });
    expect(res.uploadStatus).toBe(uploadStatus);
  });

  // Undocumented with IIS_Upload_Status "1", so not a confirmed upload (issue #41).
  it.each(["", "X"])("omits uploadStatus for Turnkey %j", async (turnkey) => {
    const res = await query("queryIssued", { IIS_Turnkey_Status: turnkey });
    expect(res.uploadStatus).toBeUndefined();
  });
});
