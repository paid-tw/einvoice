import { describe, expect, it } from "vitest";
import type { EzreceiptConfig } from "../config.js";
import { createEzreceiptProvider } from "../provider.js";

/**
 * Live test against the ezReceipt 易發票 (COIMOTION) TEST environment. Skipped
 * unless EZRECEIPT_LIVE=1 and the creds are present. Uses a DEDICATED API account
 * (not the web-backend account — a shared account would fight over the token).
 *
 *   EZRECEIPT_LIVE=1 EZRECEIPT_APPCODE=… EZRECEIPT_APPKEY=… EZRECEIPT_ACCNAME=… \
 *   EZRECEIPT_PASSWORD=… pnpm exec vitest run ezreceipt/src/__tests__/live
 *
 * Issuing needs an open 測試字軌 for the current 期別 (add one in the web backend),
 * else every issue fails with 1015. Right after a period rolls over, set
 * EZRECEIPT_LIVE_DATE=YYYY-MM-DD to issue into the previous period's track instead.
 * The backend submits the period by the BROWSER's time zone, not the one it shows:
 * west of Taipei around a rollover, pick the next period and check the result.
 */
const env = process.env;
const live =
  env.EZRECEIPT_LIVE === "1" &&
  Boolean(
    env.EZRECEIPT_APPCODE &&
    env.EZRECEIPT_APPKEY &&
    env.EZRECEIPT_ACCNAME &&
    env.EZRECEIPT_PASSWORD,
  );

const LIVE_OPTS = { retry: 2 } as const;

const issueDate = env.EZRECEIPT_LIVE_DATE
  ? new Date(`${env.EZRECEIPT_LIVE_DATE}T23:00:00+08:00`)
  : undefined;

const provider = (overrides: Partial<EzreceiptConfig> = {}) => {
  const p = createEzreceiptProvider({
    appCode: env.EZRECEIPT_APPCODE!,
    appKey: env.EZRECEIPT_APPKEY!,
    accName: env.EZRECEIPT_ACCNAME!,
    password: env.EZRECEIPT_PASSWORD!,
    mode: "TEST",
    ...overrides,
  });
  if (issueDate) {
    const issue = p.issue.bind(p);
    p.issue = (input) => issue({ date: issueDate, ...input });
  }
  return p;
};

/** Opts an account that defaults to v1.0 output into v1.1 (`x-deva-graph: 1`). */
const v11Fetch: typeof fetch = (input, init) =>
  fetch(input, { ...init, headers: { ...(init?.headers as object), "x-deva-graph": "1" } });

const member = () => `live_m_${Date.now()}${Math.floor(Math.random() * 1000)}`;
const order = () => `LO${Date.now()}${Math.floor(Math.random() * 1000)}`;

describe.skipIf(!live)("ezReceipt live (test env) — B2C lifecycle", LIVE_OPTS, () => {
  const p = provider();

  it("issues → queries → allowances → voids the allowance → voids the invoice", async () => {
    const m = member();
    const inv = await p.issue({
      orderId: order(),
      buyer: { name: "測試買受人", email: m },
      items: [{ description: "live商品", quantity: 2, unitPrice: 50, amount: 100, unit: "件" }],
      amount: { salesAmount: 100, taxAmount: 5, totalAmount: 105 },
      taxType: "TAXABLE",
      priceMode: "TAX_EXCLUSIVE",
      carrier: { type: "MEMBER", code: m },
    });
    expect(inv.invoiceNumber).toMatch(/^[A-Z]{2}\d{8}$/);

    // query by invoice number (resolves the internal invID via invoice/list)
    const q = await p.query({ invoiceNumber: inv.invoiceNumber });
    expect(q.invoiceNumber).toBe(inv.invoiceNumber);
    expect(q.amount).toEqual({ salesAmount: 100, taxAmount: 5, totalAmount: 105 });
    expect(q.status).toBe("ISSUED");
    expect(q.items.length).toBeGreaterThan(0);

    const al = await p.allowance({
      invoiceNumber: inv.invoiceNumber,
      allowanceId: order(),
      items: [{ description: "live商品", quantity: 2, unitPrice: 50, amount: 100 }],
      amount: { salesAmount: 100, taxAmount: 5, totalAmount: 105 },
    });
    expect(al.allowanceNumber).toMatch(/^S/);

    // No providerOptions.awID — the provider resolves it from awNo via allowance/list.
    const va = await p.voidAllowance({
      invoiceNumber: inv.invoiceNumber,
      allowanceNumber: al.allowanceNumber,
      reason: "live測試",
    });
    expect(va.allowanceNumber).toBe(al.allowanceNumber);

    const v = await p.void({ invoiceNumber: inv.invoiceNumber, reason: "live作廢" });
    expect(v.status).toBe("VOIDED");
    expect((await p.query({ invoiceNumber: inv.invoiceNumber })).status).toBe("VOIDED");
  });
});

describe.skipIf(!live).each([
  ["v1.0", undefined],
  ["v1.1", v11Fetch],
] as const)("ezReceipt live (test env) — %s output", LIVE_OPTS, (_version, fetchOverride) => {
  it("issues on paper, reads it back, credits part of a line, and voids", async () => {
    const p = provider(fetchOverride ? { fetch: fetchOverride } : {});
    const inv = await p.issue({
      orderId: order(),
      buyer: {}, // no carrier, 統編 or donation → 紙本
      items: [
        { description: "A", quantity: 3, unitPrice: 100, amount: 300 },
        { description: "B", quantity: 1, unitPrice: 50, amount: 50 },
      ],
      amount: { salesAmount: 350, taxAmount: 18, totalAmount: 368 },
      taxType: "TAXABLE",
      priceMode: "TAX_EXCLUSIVE",
    });
    expect(inv.randomCode).toMatch(/^\d{4}$/);

    const q = await p.query({ invoiceNumber: inv.invoiceNumber });
    expect(q.randomCode).toBe(inv.randomCode);
    expect(q.invoiceDate).toEqual(inv.invoiceDate);
    expect(q.amount).toEqual({ salesAmount: 350, taxAmount: 18, totalAmount: 368 });
    expect(q.items).toMatchObject([
      { description: "A", quantity: 3, unitPrice: 100, amount: 300 },
      { description: "B", quantity: 1, unitPrice: 50, amount: 50 },
    ]);

    const al = await p.allowance({
      invoiceNumber: inv.invoiceNumber,
      allowanceId: order(),
      items: [{ description: "A", quantity: 1, unitPrice: 100, amount: 100 }],
      amount: { salesAmount: 100, taxAmount: 5, totalAmount: 105 },
    });
    // 300 + 15 tax, less the 100 + 5 credited.
    expect((await p.getAllowanceQuota(inv.invoiceNumber))[0]).toMatchObject({
      qty: 2,
      amount: 200,
      tax: 10,
    });

    await p.voidAllowance({
      invoiceNumber: inv.invoiceNumber,
      allowanceNumber: al.allowanceNumber,
      reason: "live測試",
    });
    await p.void({ invoiceNumber: inv.invoiceNumber, reason: "live作廢" });
    expect((await p.query({ invoiceNumber: inv.invoiceNumber })).status).toBe("VOIDED");
  }, 30_000);

  it("finds an invoice by number when it is not the newest one", async () => {
    const p = provider(fetchOverride ? { fetch: fetchOverride } : {});
    const paper = { buyer: {}, taxType: "TAXABLE", priceMode: "TAX_EXCLUSIVE" } as const;
    const older = await p.issue({
      ...paper,
      orderId: order(),
      items: [{ description: "older", quantity: 1, unitPrice: 100, amount: 100 }],
      amount: { salesAmount: 100, taxAmount: 5, totalAmount: 105 },
    });
    await p.issue({
      ...paper,
      orderId: order(),
      items: [{ description: "newer", quantity: 1, unitPrice: 200, amount: 200 }],
      amount: { salesAmount: 200, taxAmount: 10, totalAmount: 210 },
    });
    const q = await p.query({ invoiceNumber: older.invoiceNumber });
    expect(q.invoiceNumber).toBe(older.invoiceNumber);
    expect(q.items[0]!.description).toBe("older");
  }, 30_000);

  it("credits the line an item names, or the one picked by soiID", async () => {
    const p = provider(fetchOverride ? { fetch: fetchOverride } : {});
    const { invoiceNumber } = await p.issue({
      orderId: order(),
      buyer: {},
      items: [
        { description: "A", quantity: 1, unitPrice: 300, amount: 300 },
        { description: "B", quantity: 1, unitPrice: 100, amount: 100 },
      ],
      amount: { salesAmount: 400, taxAmount: 20, totalAmount: 420 },
      taxType: "TAXABLE",
      priceMode: "TAX_EXCLUSIVE",
    });
    const credit = (description: string, amount: number, providerOptions = {}) =>
      p.allowance({
        invoiceNumber,
        allowanceId: order(),
        items: [{ description, quantity: 1, unitPrice: amount, amount }],
        amount: {
          salesAmount: amount,
          taxAmount: amount * 0.05,
          totalAmount: amount * 1.05,
        },
        providerOptions,
      });
    const remaining = async () =>
      Object.fromEntries(
        (await p.getAllowanceQuota(invoiceNumber)).map((q) => [q.soiID, q.amount]),
      );

    const [a, b] = (await p.getAllowanceQuota(invoiceNumber)).map((q) => q.soiID);
    await credit("B", 40);
    expect(await remaining()).toEqual({ [a!]: 300, [b!]: 60 });
    await credit("退貨", 20, { soiIDs: [b] });
    expect(await remaining()).toEqual({ [a!]: 300, [b!]: 40 });
    await expect(credit("退貨", 20)).rejects.toMatchObject({ code: "VALIDATION" });
  }, 30_000);

  it("reads back tax-inclusive lines, the 統編 on a barcode invoice, and every line", async () => {
    const p = provider(fetchOverride ? { fetch: fetchOverride } : {});
    const inclusive = await p.issue({
      orderId: order(),
      buyer: { name: "歐付寶測試", ubn: "53538851" },
      carrier: { type: "MOBILE_BARCODE", code: "/ABC1234" },
      items: [{ description: "含稅", quantity: 3, unitPrice: 100, amount: 300 }],
      amount: { salesAmount: 286, taxAmount: 14, totalAmount: 300 },
      taxType: "TAXABLE",
      priceMode: "TAX_INCLUSIVE",
    });
    const q = await p.query({ invoiceNumber: inclusive.invoiceNumber });
    expect(q.buyer).toMatchObject({ ubn: "53538851", name: "歐付寶測試" });
    expect(q.amount).toEqual({ salesAmount: 286, taxAmount: 14, totalAmount: 300 });
    expect(q.items[0]!.unitPrice).toBe(95.2381); // untaxed: 100 / 1.05
    expect(q.items[0]!.amount).toBeCloseTo(285.7143, 3);

    // More lines than the API's default page size (20).
    const long = await p.issue({
      orderId: order(),
      buyer: {},
      items: Array.from({ length: 30 }, (_, i) => ({
        description: `L${i}`,
        quantity: 1,
        unitPrice: 100,
        amount: 100,
      })),
      amount: { salesAmount: 3000, taxAmount: 150, totalAmount: 3150 },
      taxType: "TAXABLE",
      priceMode: "TAX_EXCLUSIVE",
    });
    expect((await p.query({ invoiceNumber: long.invoiceNumber })).items).toHaveLength(30);
  }, 30_000);

  it("reports the amounts printed on the invoice when the order has a discount", async () => {
    const p = provider(fetchOverride ? { fetch: fetchOverride } : {});
    const inv = await p.issue({
      orderId: order(),
      buyer: {},
      items: [{ description: "A", quantity: 1, unitPrice: 400, amount: 400 }],
      amount: { salesAmount: 400, taxAmount: 20, totalAmount: 420 },
      taxType: "TAXABLE",
      priceMode: "TAX_EXCLUSIVE",
      providerOptions: { order: { discount: 10 } },
    });
    const printed = await p.getInvoicePrintInfo(inv.invoiceNumber);
    const { amount } = await p.query({ invoiceNumber: inv.invoiceNumber });
    expect(amount).toMatchObject({
      salesAmount: printed.salesAmount,
      taxAmount: printed.taxAmount,
    });
    expect(amount.totalAmount).toBe(420);
  }, 30_000);
});

describe.skipIf(!live)("ezReceipt live (test env) — variants", LIVE_OPTS, () => {
  const p = provider();
  const base = {
    items: [{ description: "商品", quantity: 1, unitPrice: 100, amount: 100 }],
    amount: { salesAmount: 100, taxAmount: 5, totalAmount: 105 },
    taxType: "TAXABLE" as const,
    priceMode: "TAX_EXCLUSIVE" as const,
  };

  it("issues a B2B invoice (issueTo 統編)", async () => {
    const res = await p.issue({
      ...base,
      orderId: order(),
      buyer: { ubn: "53538851", name: "歐付寶測試", address: "台北市" },
    });
    expect(res.invoiceNumber).toMatch(/^[A-Z]{2}\d{8}$/);
  });

  it("issues a mobile-barcode invoice", async () => {
    const res = await p.issue({
      ...base,
      orderId: order(),
      buyer: {},
      carrier: { type: "MOBILE_BARCODE", code: "/ABC1234" },
    });
    expect(res.invoiceNumber).toMatch(/^[A-Z]{2}\d{8}$/);
  });

  it("issues a mobile-barcode invoice annotated with a 統編 (carrier + issueTo)", async () => {
    const res = await p.issue({
      ...base,
      orderId: order(),
      buyer: { name: "歐付寶測試", ubn: "53538851" },
      carrier: { type: "MOBILE_BARCODE", code: "/ABC1234" },
    });
    expect(res.invoiceNumber).toMatch(/^[A-Z]{2}\d{8}$/);
    const q = await p.query({ invoiceNumber: res.invoiceNumber });
    expect(q.buyer.ubn).toBe("53538851");
  });

  it("issues a zero-rated invoice (zeroTaxReason + isCustom)", async () => {
    const m = member();
    const res = await p.issue({
      orderId: order(),
      buyer: { name: "零稅率", email: m },
      items: [{ description: "外銷商品", quantity: 1, unitPrice: 100, amount: 100 }],
      amount: { salesAmount: 100, taxAmount: 0, totalAmount: 100 },
      taxType: "ZERO_RATED",
      priceMode: "TAX_EXCLUSIVE",
      carrier: { type: "MEMBER", code: m },
      providerOptions: { zeroTaxReason: 71, clearanceMark: 1 },
    });
    expect(res.invoiceNumber).toMatch(/^[A-Z]{2}\d{8}$/);
  });

  it("reports each line's remaining allowance quota (extension)", async () => {
    const m = member();
    const inv = await p.issue({
      ...base,
      orderId: order(),
      buyer: { name: "x", email: m },
      items: [{ description: "商品", quantity: 3, unitPrice: 100, amount: 300 }],
      amount: { salesAmount: 300, taxAmount: 15, totalAmount: 315 },
      carrier: { type: "MEMBER", code: m },
    });
    const quota = await p.getAllowanceQuota(inv.invoiceNumber);
    expect(quota.length).toBeGreaterThan(0);
    expect(quota[0]!.amount).toBe(300);
    expect(quota[0]!.tax).toBe(15);
  });

  it("lists issued invoices by period, and filters by invNo via prop (extension)", async () => {
    const m = member();
    const inv = await p.issue({
      ...base,
      orderId: order(),
      buyer: { name: "x", email: m },
      carrier: { type: "MEMBER", code: m },
    });
    // 期別 = bimonthly code (odd start month): June → 202605, not 202606.
    const [y, mo] = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Taipei",
      year: "numeric",
      month: "2-digit",
    })
      .format(inv.invoiceDate)
      .split("-");
    const period = `${y}${String(Number(mo) % 2 === 0 ? Number(mo) - 1 : Number(mo)).padStart(2, "0")}`;
    const all = await p.listInvoices({ period });
    expect(all.entries).toBeGreaterThan(0);
    const one = await p.listInvoices({ prop: "invNo", propValue: inv.invoiceNumber });
    expect(one.list.some((r) => r.invNo === inv.invoiceNumber)).toBe(true);
    // Accepted as a filter (the API rejects the former "extID" spelling with 135).
    const none = await p.listInvoices({ prop: "buyerExtID", propValue: "no-such-buyer" });
    expect(none.entries).toBe(0);
  });

  it("returns the print info (barcode + QR codes) for an invoice (extension)", async () => {
    const m = member();
    const inv = await p.issue({
      ...base,
      orderId: order(),
      buyer: { name: "x", email: m },
      carrier: { type: "MEMBER", code: m },
    });
    const info = await p.getInvoicePrintInfo(inv.invoiceNumber);
    expect(info.invNo).toBe(inv.invoiceNumber);
    expect(info.barCode).toBeTruthy();
    expect(info.qrCodeL).toBeTruthy();
    expect(info.qrCodeR).toBeTruthy();
    expect(info.prodList.length).toBeGreaterThan(0);
  });

  it("downloads an invoice print PDF (binary proof endpoint, extension)", async () => {
    const m = member();
    const inv = await p.issue({
      ...base,
      orderId: order(),
      buyer: { name: "x", email: m },
      carrier: { type: "MEMBER", code: m },
    });
    const pdf = await p.printInvoice([inv.invoiceNumber], { format: 25 });
    expect(pdf.contentType.toLowerCase()).toContain("pdf");
    expect(Array.from(pdf.data.slice(0, 4))).toEqual([0x25, 0x50, 0x44, 0x46]); // %PDF
  }, 30_000);

  it("downloads an allowance print PDF (binary proof endpoint, extension)", async () => {
    const m = member();
    const inv = await p.issue({
      ...base,
      orderId: order(),
      buyer: { name: "x", email: m },
      carrier: { type: "MEMBER", code: m },
    });
    const al = await p.allowance({
      invoiceNumber: inv.invoiceNumber,
      allowanceId: order(),
      items: [{ description: "商品", quantity: 1, unitPrice: 100, amount: 100 }],
      amount: { salesAmount: 100, taxAmount: 5, totalAmount: 105 },
    });
    const pdf = await p.printAllowance([(al.raw as { awID: number }).awID], { format: 2 });
    expect(pdf.contentType.toLowerCase()).toContain("pdf");
    expect(Array.from(pdf.data.slice(0, 4))).toEqual([0x25, 0x50, 0x44, 0x46]); // %PDF
  }, 30_000);

  it("validates carriers and looks up a 統編 against 財政部 (extension)", async () => {
    expect(await p.lookupBusiness("53538851")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ nid: "53538851", name: expect.stringContaining("歐付寶") }),
      ]),
    );
    expect(typeof (await p.checkMobileCode("/ABC1234"))).toBe("boolean");
    expect(typeof (await p.checkCharity("25885"))).toBe("boolean");
  }, 15_000);

  it("lists the store's logo ids (extension)", async () => {
    const logos = await p.listLogos();
    expect(Array.isArray(logos)).toBe(true);
  });

  it("lists the merchant's 字軌 tracks (extension)", async () => {
    const tracks = await p.listInvoiceTracks();
    expect(Array.isArray(tracks)).toBe(true);
    if (tracks.length) {
      expect(tracks[0]!.lead).toMatch(/^[A-Z]{2}$/);
      expect(String(tracks[0]!.startNo)).toMatch(/^\d{8}$/);
    }
  });

  it("issues an invoice with a discount line (negative price → mcType 100)", async () => {
    const m = member();
    const res = await p.issue({
      orderId: order(),
      buyer: { name: "折扣", email: m },
      items: [
        { description: "商品", quantity: 1, unitPrice: 100, amount: 100 },
        { description: "折扣", quantity: 1, unitPrice: -20, amount: -20 },
      ],
      amount: { salesAmount: 80, taxAmount: 4, totalAmount: 84 },
      taxType: "TAXABLE",
      priceMode: "TAX_EXCLUSIVE",
      carrier: { type: "MEMBER", code: m },
    });
    expect(res.totalAmount).toBe(84);
  });

  it("issues a mixed-tax invoice (應稅 + 免稅)", async () => {
    const m = member();
    const res = await p.issue({
      orderId: order(),
      buyer: { name: "x", email: m },
      items: [
        { description: "應稅", quantity: 1, unitPrice: 100, amount: 100, taxType: "TAXABLE" },
        { description: "免稅", quantity: 1, unitPrice: 50, amount: 50, taxType: "TAX_FREE" },
      ],
      amount: { salesAmount: 150, taxAmount: 5, totalAmount: 155 },
      taxType: "TAXABLE",
      priceMode: "TAX_EXCLUSIVE",
      carrier: { type: "MEMBER", code: m },
    });
    expect(res.invoiceNumber).toMatch(/^[A-Z]{2}\d{8}$/);
  });
});
