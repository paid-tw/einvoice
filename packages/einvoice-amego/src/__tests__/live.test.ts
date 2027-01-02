import { beforeAll, describe, expect, it } from "vitest";
import { AMEGO_SANDBOX, isAmegoSandbox } from "../config.js";
import { createAmegoProvider } from "../provider.js";
import { summarizeAutoTrackRemaining } from "../track.js";

function taipeiTodayInfo() {
  const t = new Date(Date.now() + 8 * 3600_000);
  const year = t.getUTCFullYear();
  const month = t.getUTCMonth() + 1;
  const day = t.getUTCDate();
  const ymd = `${year}${String(month).padStart(2, "0")}${String(day).padStart(2, "0")}`;
  const period = Math.floor((month - 1) / 2) as 0 | 1 | 2 | 3 | 4 | 5;
  return { year, period, ymd };
}

/**
 * Live lifecycle test against the real Amego sandbox. Skipped unless AMEGO_LIVE=1
 * so the normal/CI suite stays offline and deterministic. Credentials default to
 * the public {@link AMEGO_SANDBOX}, so `AMEGO_LIVE=1` alone is enough; override
 * with AMEGO_SELLER / AMEGO_APP_KEY for your own account.
 *
 *   AMEGO_LIVE=1 pnpm exec vitest run packages/einvoice-amego/src/__tests__/live.test.ts
 */
const live = process.env.AMEGO_LIVE === "1";

// Retry live tests a couple of times: the shared sandbox occasionally throttles
// under load, which is transient. NOT applied to the booklet-consuming mutate
// suite (a retry there would waste invoice numbers). Offline suites never retry.
const LIVE_OPTS = { retry: 2 } as const;

describe.skipIf(!live)("Amego live lifecycle", LIVE_OPTS, () => {
  const provider = createAmegoProvider({
    sellerUbn: process.env.AMEGO_SELLER ?? AMEGO_SANDBOX.sellerUbn,
    appKey: process.env.AMEGO_APP_KEY ?? AMEGO_SANDBOX.appKey,
  });

  let invoiceNumber: string;

  beforeAll(async () => {
    const res = await provider.issue({
      orderId: `IT${Date.now()}`,
      buyer: { ubn: "28080623", name: "光貿科技有限公司" },
      items: [{ description: "整合測試商品", quantity: 1, unitPrice: 105, amount: 105 }],
      amount: { salesAmount: 100, taxAmount: 5, totalAmount: 105 },
      taxType: "TAXABLE",
      priceMode: "TAX_INCLUSIVE",
    });
    invoiceNumber = res.invoiceNumber;
    expect(invoiceNumber).toMatch(/^[A-Z]{2}\d{8}$/);
  });

  it("queries the issued invoice (nested data, type discriminator)", async () => {
    const res = await provider.query({ invoiceNumber });
    expect(res.amount.totalAmount).toBe(105);
    expect(res.buyer.ubn).toBe("28080623");
    expect(res.items.length).toBeGreaterThan(0);
  });

  it("looks up a company name (array payload)", async () => {
    const res = await provider.banQuery("28080623");
    expect(res.code).toBe(0);
  });

  it("reads server time via a plain GET (no code envelope)", async () => {
    const res = await provider.time();
    expect(typeof res.timestamp).toBe("number");
    expect(res.year).toBeGreaterThan(2024);
    expect(res).not.toHaveProperty("code");
  });

  it("queries winning invoices (lottery.status — Year/Period)", async () => {
    const res = await provider.lottery.status(2025, 4);
    expect(res.code).toBe(0);
    expect(Array.isArray(res.data)).toBe(true); // empty for the sandbox merchant
  });

  it("reads prize-type definitions (lottery.type — empty data)", async () => {
    const res = await provider.lottery.type();
    expect(res.code).toBe(0);
    const rows = res.data as Array<Record<string, unknown>>;
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0]).toHaveProperty("type");
    expect(rows[0]).toHaveProperty("name");
  });

  it("returns type NOT_FOUND (code 0) for an unknown allowance status", async () => {
    const res = await provider.allowances.status(["ZZNONEXIST0001"]);
    expect(res.code).toBe(0);
    expect((res.data as Array<{ type: string }>)[0]?.type).toBe("NOT_FOUND");
  });

  it("lists allowances, then queries the first one (allowance.list → allowance.query)", async () => {
    const list = await provider.allowances.list({
      startDate: 20260601,
      endDate: 20260630,
      limit: 20,
    });
    expect(list.code).toBe(0);
    const rows = list.data as Array<{ allowance_number: string }>;
    if (rows.length === 0) return; // no allowances in range — nothing to query
    const res = await provider.allowances.query(rows[0]!.allowance_number);
    expect(res.code).toBe(0);
    const d = res.data as Record<string, unknown>;
    expect(d.allowance_number).toBe(rows[0]!.allowance_number);
    expect(Array.isArray(d.product_item)).toBe(true);
  });

  it("reads the full track tree (track_all, nested layers)", async () => {
    const res = await provider.track.all({ year: 2026, period: 2 });
    expect(res.code).toBe(0);
    const l1 = (res.data as Array<Record<string, unknown>>)[0];
    expect(l1?.layer).toBe(1);
    expect(Array.isArray(l1?.data)).toBe(true);
  });

  it("reads API-numbering track status (Year/Period)", async () => {
    const res = await provider.track.status({ year: 2026, period: 2 });
    expect(res.code).toBe(0);
    expect(Array.isArray(res.data)).toBe(true);
    const rows = res.data as Array<Record<string, unknown>>;
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0]).toHaveProperty("total_booklet");
    expect(rows[0]).toHaveProperty("status");
  });

  it("queries by orderId (type:'order')", async () => {
    const orderId = String((await provider.query({ invoiceNumber })).orderId);
    const res = await provider.query({ orderId });
    expect(res.invoiceNumber).toBe(invoiceNumber);
  });

  it("lists invoices with real date filters and returns data (regression: was silently empty)", async () => {
    const res = await provider.invoice.list({
      startDate: "2026-06-01",
      endDate: "2026-06-30",
      limit: 20,
    });
    expect(res.code).toBe(0);
    // The bug returned data_total:0 with wrong field names; correct fields return rows.
    expect(Number(res.data_total)).toBeGreaterThan(0);
    expect(Array.isArray(res.data)).toBe(true);
  });

  it("issues a foreign-currency (USD) invoice — amounts stay TWD", async () => {
    const res = await provider.issue({
      orderId: `IU${Date.now()}`,
      buyer: {},
      items: [{ description: "cross-border", quantity: 1, unitPrice: 105, amount: 105 }],
      amount: { salesAmount: 105, taxAmount: 0, totalAmount: 105 },
      taxType: "TAXABLE",
      priceMode: "TAX_INCLUSIVE",
      currency: "USD",
      exchangeRate: 31.5,
    });
    expect(res.invoiceNumber).toMatch(/^[A-Z]{2}\d{8}$/);
  });

  it("reads invoice status in batch (real + NOT_FOUND for unknown)", async () => {
    const res = await provider.invoice.status([invoiceNumber, "ZZ00000000"]);
    expect(res.code).toBe(0);
    const rows = res.data as Array<{ invoice_number: string; type: string }>;
    const real = rows.find((r) => r.invoice_number === invoiceNumber);
    expect(real?.type).toMatch(/^[A-Z]\d{4}$/); // e.g. C0401
    expect(rows.some((r) => r.type === "NOT_FOUND")).toBe(true);
  });

  it("downloads the invoice PDF link (invoice.file → data.file_url)", async () => {
    const res = await provider.invoice.file({ invoiceNumber, downloadStyle: 0 });
    expect(res.code).toBe(0);
    expect((res.data as { file_url?: string }).file_url).toMatch(/^https:\/\//);
  });

  it("prints the invoice (invoice.print → data.base64_data, ESC/POS for printer_type 2)", async () => {
    const res = await provider.invoice.print({
      invoiceNumber,
      printerType: 2,
      printInvoiceType: 1,
      printInvoiceDetail: 1,
    });
    expect(res.code).toBe(0);
    expect(typeof (res.data as { base64_data?: string }).base64_data).toBe("string");
    expect((res.data as { base64_data: string }).base64_data.length).toBeGreaterThan(0);
  });

  it("voids the invoice (array payload with CancelReason), query immediately reports VOIDED, repeat void is CONFLICT", async () => {
    const res = await provider.void({ invoiceNumber, reason: "整合測試作廢" });
    expect(res.status).toBe("VOIDED");
    const q = await provider.query({ invoiceNumber });
    expect(q.status).toBe("VOIDED");
    const repeatErr = await provider.void({ invoiceNumber, reason: "重複作廢" }).catch((e) => e);
    expect(repeatErr.code).toBe("CONFLICT");
    expect(["3050131", "3050122"]).toContain(repeatErr.rawCode);
    expect(repeatErr.reason).toBe(
      repeatErr.rawCode === "3050131" ? "retry_later" : "already_voided",
    );
  });

  it("supports read-only credential probe + track.all auto-track summary (#26)", async () => {
    expect(isAmegoSandbox(AMEGO_SANDBOX)).toBe(true);
    const probe = await provider.invoice.status(["AA00000000"]);
    expect(probe.code).toBe(0);
    const { year, period } = taipeiTodayInfo();
    const trackAll = await provider.track.all({ year, period });
    const summary = summarizeAutoTrackRemaining(trackAll);
    expect(summary.remaining).toBeGreaterThanOrEqual(0);
  });

  it("issues B2B invoice and opens allowance without providerOptions (auto-resolves buyer & Taipei date, #24)", async () => {
    const b2b = await provider.issue({
      orderId: `IB2B_${Date.now()}`,
      buyer: { ubn: "28080623", name: "光貿科技有限公司" },
      items: [{ description: "B2B折讓測試", quantity: 1, unitPrice: 105, amount: 105 }],
      amount: { salesAmount: 100, taxAmount: 5, totalAmount: 105 },
      taxType: "TAXABLE",
      priceMode: "TAX_INCLUSIVE",
    });
    const alw = await provider.allowance({
      invoiceNumber: b2b.invoiceNumber,
      allowanceId: `ALWB${Date.now()}`.slice(0, 16),
      items: [{ description: "B2B折讓測試", quantity: 1, unitPrice: 100, amount: 100 }],
      amount: { salesAmount: 100, taxAmount: 5, totalAmount: 105 },
    });
    expect(alw.invoiceNumber).toBe(b2b.invoiceNumber);
    expect(alw.totalAmount).toBe(105);
  });

  it("issues TAX_FREE invoice and opens allowance without providerOptions (auto-resolves taxType 3, #24)", async () => {
    const free = await provider.issue({
      orderId: `IFREE_${Date.now()}`,
      buyer: {},
      items: [
        {
          description: "免稅折讓測試",
          quantity: 1,
          unitPrice: 100,
          amount: 100,
          taxType: "TAX_FREE",
        },
      ],
      amount: { salesAmount: 100, taxAmount: 0, totalAmount: 100 },
      taxType: "TAX_FREE",
      priceMode: "TAX_INCLUSIVE",
    });
    const alw = await provider.allowance({
      invoiceNumber: free.invoiceNumber,
      allowanceId: `ALWF${Date.now()}`.slice(0, 16),
      items: [{ description: "免稅折讓測試", quantity: 1, unitPrice: 100, amount: 100 }],
      amount: { salesAmount: 100, taxAmount: 0, totalAmount: 100 },
    });
    expect(alw.invoiceNumber).toBe(free.invoiceNumber);
    expect(alw.totalAmount).toBe(100);
  });
});

/**
 * Mutating flow: allocate a number booklet (track_get) then issue a self-numbered
 * invoice. Gated behind AMEGO_LIVE_MUTATE because each run irreversibly consumes
 * 50 invoice numbers from the merchant's track.
 */
const mutate = process.env.AMEGO_LIVE === "1" && process.env.AMEGO_LIVE_MUTATE === "1";
describe.skipIf(!mutate)("Amego live — custom numbering (consumes a booklet)", () => {
  const provider = createAmegoProvider({
    sellerUbn: process.env.AMEGO_SELLER ?? AMEGO_SANDBOX.sellerUbn,
    appKey: process.env.AMEGO_APP_KEY ?? AMEGO_SANDBOX.appKey,
  });

  it("track_get → issueCustom returns the allocated number in data[]", async () => {
    const alloc = await provider.track.get({ year: 2026, period: 2, book: 1 });
    const range = alloc.data as { code: string; start: string };
    const invoiceNumber = `${range.code}${range.start}`;
    const res = await provider.invoice.issueCustom(invoiceNumber, {
      order_id: `LCUST${Date.now()}`,
      InvoiceDate: "20260617",
      InvoiceTime: "16:40:42",
      RandomNumber: "4321",
      PrintMark: "Y",
      BuyerIdentifier: "0000000000",
      BuyerName: "消費者",
      ProductItem: [
        { Description: "自訂配號測試", Quantity: 1, UnitPrice: 105, Amount: 105, TaxType: 1 },
      ],
      SalesAmount: 105,
      FreeTaxSalesAmount: 0,
      ZeroTaxSalesAmount: 0,
      TaxType: 1,
      TaxRate: "0.05",
      TaxAmount: 0,
      TotalAmount: 105,
    });
    const out = (res.data as Array<{ invoice_number: string }>)[0];
    expect(out?.invoice_number).toBe(invoiceNumber);
  });
});

/**
 * Deliberately send invalid field values straight to the real API (via raw(),
 * bypassing local validation) and assert the exact error code Amego returns.
 * These are the source-of-truth for the offline error fixtures.
 */
describe.skipIf(!live)("Amego live — server rejects invalid values", LIVE_OPTS, () => {
  const provider = createAmegoProvider({
    sellerUbn: process.env.AMEGO_SELLER ?? AMEGO_SANDBOX.sellerUbn,
    appKey: process.env.AMEGO_APP_KEY ?? AMEGO_SANDBOX.appKey,
  });
  const item = { Description: "x", Quantity: "1", UnitPrice: "105", Amount: "105", TaxType: "1" };
  const base = (extra: Record<string, unknown>) => ({
    OrderId: `BAD${Date.now()}${Math.floor(performance.now())}`,
    BuyerIdentifier: "0000000000",
    BuyerName: "消費者",
    ProductItem: [item],
    SalesAmount: "105",
    FreeTaxSalesAmount: "0",
    ZeroTaxSalesAmount: "0",
    TaxType: "1",
    TaxRate: "0.05",
    TaxAmount: "0",
    TotalAmount: "105",
    ...extra,
  });

  it.each([
    ["empty BuyerName", { BuyerName: "" }, "3040123"],
    ["bad 統編 length", { BuyerIdentifier: "123" }, "3040121"],
    ["bad 統編 format", { BuyerIdentifier: "1234567x" }, "3040122"],
    ["item TaxType 5", { ProductItem: [{ ...item, TaxType: "5" }] }, "3040144"],
    ["DetailVat 0 no 統編", { DetailVat: 0 }, "3040162"],
  ])("rejects %s with code %s", async (_label, extra, code) => {
    const err = await provider.raw("/json/f0401", base(extra)).catch((e) => e);
    expect(err.rawCode).toBe(code);
    expect(err.code).toBe("VALIDATION");
  });

  it("print endpoints: PascalCase is a field error, snake_case reaches print logic", async () => {
    // invoice_print: old PascalCase → 31 (type 查詢類型不存在); corrected → not a field error
    const invOld = await provider
      .raw("/json/invoice_print", { InvoiceNumber: "AA26513024", PrinterType: 2 })
      .catch((e) => e);
    expect(invOld.rawCode).toBe("31");
    const invNew = await provider
      .raw("/json/invoice_print", {
        type: "invoice",
        invoice_number: "AA26513024",
        printer_type: 2,
      })
      .catch((e) => e);
    expect(invNew.rawCode).not.toBe("31");
    // allowance_print: old PascalCase → 33 (allowance_number 不可為空); corrected → not that
    const alwOld = await provider
      .raw("/json/allowance_print", { AllowanceNumber: "ALW1781650040", PrinterType: 2 })
      .catch((e) => e);
    expect(alwOld.rawCode).toBe("33");
    const alwNew = await provider
      .raw("/json/allowance_print", { allowance_number: "ALW1781650040", printer_type: 2 })
      .catch((e) => e);
    expect(alwNew.rawCode).not.toBe("33");
  });

  it("f0501 (void invoice): object → 3050112, nonexistent → 3050125 NOT_FOUND, empty → 3050111", async () => {
    const wrong = await provider
      .raw("/json/f0501", { CancelInvoiceNumber: "ZZ00000000" })
      .catch((e) => e);
    expect(wrong.rawCode).toBe("3050112");
    expect(wrong.code).toBe("VALIDATION");
    const missing = await provider
      .raw("/json/f0501", [{ CancelInvoiceNumber: "ZZ00000000" }])
      .catch((e) => e);
    expect(missing.rawCode).toBe("3050125");
    expect(missing.code).toBe("NOT_FOUND");
    const empty = await provider.raw("/json/f0501", [{ CancelInvoiceNumber: "" }]).catch((e) => e);
    expect(empty.rawCode).toBe("3050111");
    expect(empty.code).toBe("VALIDATION");
    const longReason = await provider
      .raw("/json/f0501", [
        {
          CancelInvoiceNumber: "ZZ00000000",
          CancelReason: "一二三四五六七八九十一二三四五六七八九十一",
        },
      ])
      .catch((e) => e);
    expect(longReason.rawCode).toBe("3050113");
    expect(longReason.code).toBe("VALIDATION");
  });

  it("g0401 (open allowance) rejects bad fields with 4040xxx (string codes)", async () => {
    const { ymd } = taipeiTodayInfo();
    const item = {
      OriginalInvoiceNumber: "AA26513024",
      OriginalInvoiceDate: ymd,
      OriginalDescription: "商品",
      Quantity: 1,
      UnitPrice: "100",
      Amount: "100",
      Tax: 5,
      TaxType: 1,
    };
    const rec = (o: Record<string, unknown> = {}) => ({
      AllowanceNumber: `GA${Date.now()}`,
      AllowanceDate: ymd,
      AllowanceType: "2",
      BuyerIdentifier: "0000000000",
      BuyerName: "消費者",
      ProductItem: [item],
      TaxAmount: "5",
      TotalAmount: "100",
      ...o,
    });
    // object instead of array
    const arr = await provider.raw("/json/g0401", rec()).catch((e) => e);
    expect(arr.rawCode).toBe("4040112");
    // AllowanceType 3
    const at = await provider.raw("/json/g0401", [rec({ AllowanceType: "3" })]).catch((e) => e);
    expect(at.rawCode).toBe("4040123");
    expect(at.code).toBe("VALIDATION");
    // Tax not an integer
    const tax = await provider
      .raw("/json/g0401", [rec({ ProductItem: [{ ...item, Tax: 5.5 }] })])
      .catch((e) => e);
    expect(tax.rawCode).toBe("4040139");
  });

  it("g0501 (void allowance) returns string codes: object → 4050112, nonexistent → 4050134 NOT_FOUND", async () => {
    const wrong = await provider
      .raw("/json/g0501", { CancelAllowanceNumber: "ZZNONEXIST0001" })
      .catch((e) => e);
    expect(wrong.rawCode).toBe("4050112");
    expect(wrong.code).toBe("VALIDATION");
    const missing = await provider
      .raw("/json/g0501", [{ CancelAllowanceNumber: "ZZNONEXIST0001" }])
      .catch((e) => e);
    expect(missing.rawCode).toBe("4050134");
    expect(missing.code).toBe("NOT_FOUND");
  });

  it("rejects a bad 統編 checksum in ban_query (99)", async () => {
    const err = await provider.raw("/json/ban_query", [{ ban: "28080624" }]).catch((e) => e);
    expect(err.rawCode).toBe("99");
  });

  it("barcode: malformed → 9000112, well-formed-but-unregistered → 9000113 (NOT_FOUND)", async () => {
    const fmt = await provider.raw("/json/barcode", { barCode: "ABC" }).catch((e) => e);
    expect(fmt.rawCode).toBe("9000112");
    const missing = await provider.raw("/json/barcode", { barCode: "/AAAAAAA" }).catch((e) => e);
    expect(missing.rawCode).toBe("9000113");
    expect(missing.code).toBe("NOT_FOUND");
  });

  it("returns an empty name for a valid-format 統編 with no company (not an error)", async () => {
    const res = await provider.banQuery("10458575");
    expect(res.code).toBe(0);
    expect((res.data as Array<{ name: string }>)[0]?.name).toBe("");
  });

  it("validateMobileBarcode → false for a well-formed but unregistered barcode", async () => {
    expect(await provider.validateMobileBarcode("/AAAAAAA")).toBe(false);
  });

  it("validateBan → false for a valid 統編 with no registered company", async () => {
    expect(await provider.validateBan("10458575")).toBe(false);
  });

  it("validateBan → true for a real registered company (28080623)", async () => {
    expect(await provider.validateBan("28080623")).toBe(true);
  });

  it("rejects a zero-rated invoice missing the customs mark (3040179)", async () => {
    const err = await provider
      .raw(
        "/json/f0401",
        base({
          ProductItem: [{ ...item, UnitPrice: "100", Amount: "100", TaxType: "2" }],
          SalesAmount: "0",
          ZeroTaxSalesAmount: "100",
          TaxType: "2",
          TotalAmount: "100",
        }),
      )
      .catch((e) => e);
    expect(err.rawCode).toBe("3040179");
  });
});
