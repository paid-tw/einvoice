import { http, HttpResponse } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { EZPAY_ENDPOINTS } from "../index.js";
import {
  BASE,
  MERCHANT,
  ezError,
  ezSearchSuccess,
  ezSuccess,
  parsePostData,
  server,
  testProvider,
} from "./server.js";

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const url = (path: string) => `${BASE}${path}`;

describe("provider.search.voidedInvoice (invoice_invalid_search)", () => {
  it("queries by InvoiceNumber + InvoiceDate (YYYY-MM-DD) and normalizes the response", async () => {
    let p: Record<string, string> | undefined;
    server.use(
      http.post(url(EZPAY_ENDPOINTS.invalidSearch.path), async ({ request }) => {
        p = parsePostData(await request.text()).params;
        return HttpResponse.json(
          ezSearchSuccess(
            p,
            {
              MerchantID: MERCHANT,
              InvoiceNumber: "FF00001171",
              MerchantOrderNo: "ORDER_1",
              SellerUBN: "83567500",
              BuyerUBN: "0000000000",
              BuyerName: "測試消費者",
              InvoiceDate: "2026-12-16",
              InvalidDate: "2026-12-16 02:53:17",
              InvalidReason: "探測作廢",
              TotalAmt: "105",
            },
            "查詢成功",
          ),
        );
      }),
    );

    const res = await testProvider().search.voidedInvoice({
      invoiceNumber: "FF00001171",
      invoiceDate: "2026-12-16",
      providerOptions: { ExtraField: "1" },
    });
    expect(p).toMatchObject({
      RespondType: "JSON",
      Version: "1.0",
      InvoiceNumber: "FF00001171",
      InvoiceDate: "2026-12-16",
      ExtraField: "1",
    });
    expect(res.invoiceNumber).toBe("FF00001171");
    expect(res.orderId).toBe("ORDER_1");
    expect(res.sellerUbn).toBe("83567500");
    expect(res.buyerUbn).toBeUndefined(); // 0000000000 placeholder omitted
    expect(res.buyerName).toBe("測試消費者");
    expect(res.invoiceDate).toBe("2026-12-16");
    expect(res.invalidDate).toEqual(new Date("2026-12-16T02:53:17+08:00"));
    expect(res.reason).toBe("探測作廢");
    expect(res.totalAmount).toBe(105);
  });

  it("formats Date inputs in Asia/Taipei, preserves B2B BuyerUBN, and handles omitted fields", async () => {
    let p: Record<string, string> | undefined;
    server.use(
      http.post(url(EZPAY_ENDPOINTS.invalidSearch.path), async ({ request }) => {
        p = parsePostData(await request.text()).params;
        return HttpResponse.json(
          ezSearchSuccess(p, {
            BuyerUBN: "53538851",
            InvalidDate: "not-a-date",
          }),
        );
      }),
    );

    // 2026-12-15T18:00:00Z === 2026-12-16 02:00:00 Asia/Taipei
    const res = await testProvider().search.voidedInvoice({
      invoiceNumber: "FF00001172",
      invoiceDate: new Date("2026-12-15T18:00:00Z"),
    });
    expect(p?.InvoiceDate).toBe("2026-12-16");
    expect(res.invoiceNumber).toBe("FF00001172");
    expect(res.invoiceDate).toBe("2026-12-16");
    expect(res.buyerUbn).toBe("53538851");
    expect(res.invalidDate).toBeUndefined();
    expect(res.reason).toBe("");
    expect(res.totalAmount).toBe(0);
  });

  it("validates payload before sending and supports validatePayload:false + INV20006 → NOT_FOUND", async () => {
    await expect(
      testProvider().search.voidedInvoice({ invoiceNumber: "", invoiceDate: "2026-12-16" }),
    ).rejects.toMatchObject({ code: "VALIDATION", provider: "ezpay" });
    await expect(
      testProvider().search.voidedInvoice({ invoiceNumber: "FF00001171", invoiceDate: "bad" }),
    ).rejects.toMatchObject({ code: "VALIDATION", provider: "ezpay" });
    await expect(
      testProvider().search.voidedInvoice({
        invoiceNumber: "FF00001171",
        invoiceDate: new Date("invalid"),
      }),
    ).rejects.toMatchObject({ code: "VALIDATION", provider: "ezpay" });

    server.use(
      http.post(url(EZPAY_ENDPOINTS.invalidSearch.path), () =>
        HttpResponse.json(ezError("INV20006", "查無資料-發票")),
      ),
    );
    await expect(
      testProvider({ validatePayload: false }).search.voidedInvoice({
        invoiceNumber: "ZZ00000000",
        invoiceDate: "bad",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", rawCode: "INV20006" });
  });
});

describe("provider.search.allowance (allowance_search)", () => {
  const ENTRY = {
    AllowanceNo: "A261216025319565",
    InvoiceNumber: "FF00001172",
    MerchantOrderNo: "ORDER_2",
    AllowanceDate: "2026-12-16 02:53:19",
    InvoiceDate: "2026-12-16",
    TaxType: "1",
    Amt: "100",
    TaxAmt: "5",
    TotalAmt: "105",
    Items: [
      {
        ItemName: "商品一",
        ItemCount: 1,
        ItemWord: "個",
        ItemPrice: 100,
        ItemRateAmt: 5,
        ItemAmt: 100,
        ItemAmount: 100,
      },
      {
        ItemName: "商品二",
        ItemCount: 2,
        ItemPrice: 50,
        ItemAmount: 100,
      },
    ],
  };

  it("queries by allowanceNumber (SearchType=0) and parses paginated AllowanceList", async () => {
    let p: Record<string, string> | undefined;
    server.use(
      http.post(url(EZPAY_ENDPOINTS.allowanceSearch.path), async ({ request }) => {
        p = parsePostData(await request.text()).params;
        return HttpResponse.json(
          ezSearchSuccess(p, {
            MerchantID: MERCHANT,
            Page: 1,
            PageSize: 50,
            AllowanceList: [ENTRY],
          }),
        );
      }),
    );

    const res = await testProvider().search.allowance({ allowanceNumber: "A261216025319565" });
    expect(p).toMatchObject({ Version: "1.0", SearchType: "0", AllowanceNo: "A261216025319565" });
    expect(p).not.toHaveProperty("InvoiceNumber");
    expect(res.page).toBe(1);
    expect(res.pageSize).toBe(50);
    expect(res.allowances).toHaveLength(1);
    expect(res.allowances[0]).toMatchObject({
      allowanceNumber: "A261216025319565",
      invoiceNumber: "FF00001172",
      orderId: "ORDER_2",
      invoiceDate: "2026-12-16",
      taxType: "1",
      amount: { salesAmount: 100, taxAmount: 5, totalAmount: 105 },
    });
    expect(res.allowances[0]?.allowanceDate).toEqual(new Date("2026-12-16T02:53:19+08:00"));
    expect(res.allowances[0]?.items).toEqual([
      {
        description: "商品一",
        quantity: 1,
        unit: "個",
        unitPrice: 100,
        taxAmount: 5,
        amount: 100,
      },
      {
        description: "商品二",
        quantity: 2,
        unit: undefined,
        unitPrice: 50,
        taxAmount: 0,
        amount: 100,
      },
    ]);
  });

  it("queries by invoiceNumber + date (SearchType=1 INVOICE default and SearchType=2 ALLOWANCE) with Page/PageSize", async () => {
    const captured: Array<Record<string, string>> = [];
    server.use(
      http.post(url(EZPAY_ENDPOINTS.allowanceSearch.path), async ({ request }) => {
        const { params } = parsePostData(await request.text());
        captured.push(params);
        return HttpResponse.json(ezSearchSuccess(params, {}));
      }),
    );

    const p = testProvider();
    const res1 = await p.search.allowance({
      invoiceNumber: "FF00001172",
      date: new Date("2026-12-15T18:00:00Z"),
      page: 2,
      pageSize: 10,
    });
    await p.search.allowance({
      invoiceNumber: "FF00001172",
      date: "2026-12-16",
      dateType: "ALLOWANCE",
    });

    expect(captured[0]).toMatchObject({
      SearchType: "1",
      InvoiceNumber: "FF00001172",
      Date: "2026-12-16",
      Page: "2",
      PageSize: "10",
    });
    expect(res1.page).toBe(2);
    expect(res1.pageSize).toBe(10);
    expect(res1.allowances).toEqual([]);

    expect(captured[1]).toMatchObject({
      SearchType: "2",
      InvoiceNumber: "FF00001172",
      Date: "2026-12-16",
    });

    const override = await p.search.allowance({
      allowanceNumber: "A1",
      providerOptions: { Page: 2, PageSize: 10 },
    });
    expect(override.page).toBe(2);
    expect(override.pageSize).toBe(10);
  });

  it("handles sparse AllowanceList entries and validates SearchType 0/1/2 + Page/PageSize locally", async () => {
    server.use(
      http.post(url(EZPAY_ENDPOINTS.allowanceSearch.path), async ({ request }) =>
        HttpResponse.json(
          ezSearchSuccess(parsePostData(await request.text()).params, {
            AllowanceList: [{ Items: [{}] }],
          }),
        ),
      ),
    );
    const sparse = await testProvider().search.allowance({ allowanceNumber: "A1" });
    expect(sparse.page).toBe(1);
    expect(sparse.pageSize).toBe(50);
    expect(sparse.allowances[0]).toMatchObject({
      allowanceNumber: "",
      invoiceNumber: "",
      invoiceDate: "",
      taxType: "",
      amount: { salesAmount: 0, taxAmount: 0, totalAmount: 0 },
      items: [{ description: "", quantity: 0, unitPrice: 0, taxAmount: 0, amount: 0 }],
    });

    const p = testProvider();
    await expect(p.search.allowance({ allowanceNumber: "" })).rejects.toMatchObject({
      code: "VALIDATION",
    });
    await expect(p.search.allowance({ allowanceNumber: "A".repeat(21) })).rejects.toMatchObject({
      code: "VALIDATION",
    });
    await expect(
      p.search.allowance({ invoiceNumber: "", date: "2026-12-16" }),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(
      p.search.allowance({
        invoiceNumber: "FF00001172",
        date: undefined as unknown as string,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(
      p.search.allowance({ invoiceNumber: "FF00001172", date: "bad-date" }),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(
      p.search.allowance({ invoiceNumber: "FF00001172", date: new Date("invalid") }),
    ).rejects.toMatchObject({ code: "VALIDATION", provider: "ezpay" });
    await expect(p.search.allowance({ allowanceNumber: "A1", page: 0 })).rejects.toMatchObject({
      code: "VALIDATION",
    });
    await expect(
      p.search.allowance({ allowanceNumber: "A1", pageSize: 1.5 }),
    ).rejects.toMatchObject({ code: "VALIDATION" });
  });

  it("supports validatePayload:false and maps INV20006 → NOT_FOUND", async () => {
    server.use(
      http.post(url(EZPAY_ENDPOINTS.allowanceSearch.path), () =>
        HttpResponse.json(ezError("INV20006", "查無資料-折讓單")),
      ),
    );
    await expect(
      testProvider({ validatePayload: false }).search.allowance({ allowanceNumber: "" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", rawCode: "INV20006" });
  });
});

describe("provider.search.voidedAllowance (allowance_invalid_search)", () => {
  it("queries by InvoiceNumber + AllowanceNo and normalizes the response", async () => {
    let p: Record<string, string> | undefined;
    server.use(
      http.post(url(EZPAY_ENDPOINTS.allowanceInvalidSearch.path), async ({ request }) => {
        p = parsePostData(await request.text()).params;
        return HttpResponse.json(
          ezSearchSuccess(
            p,
            {
              MerchantID: MERCHANT,
              AllowanceNo: "A261216025319565",
              InvoiceNumber: "FF00001172",
              MerchantOrderNo: "ORDER_2",
              SellerUBN: "83567500",
              BuyerUBN: "53538851",
              AllowanceDate: "2026-12-16 02:53:19",
              InvalidDate: "2026-12-16 02:53:20",
              InvalidReason: "探測作廢折讓",
              Amt: "100",
              TaxAmt: "5",
              TotalAmt: "105",
            },
            "查詢成功",
          ),
        );
      }),
    );

    const res = await testProvider().search.voidedAllowance({
      invoiceNumber: "FF00001172",
      allowanceNumber: "A261216025319565",
      providerOptions: { ExtraField: "1" },
    });
    expect(p).toMatchObject({
      Version: "1.0",
      InvoiceNumber: "FF00001172",
      AllowanceNo: "A261216025319565",
      ExtraField: "1",
    });
    expect(res.allowanceNumber).toBe("A261216025319565");
    expect(res.invoiceNumber).toBe("FF00001172");
    expect(res.orderId).toBe("ORDER_2");
    expect(res.sellerUbn).toBe("83567500");
    expect(res.buyerUbn).toBe("53538851");
    expect(res.allowanceDate).toEqual(new Date("2026-12-16T02:53:19+08:00"));
    expect(res.invalidDate).toEqual(new Date("2026-12-16T02:53:20+08:00"));
    expect(res.reason).toBe("探測作廢折讓");
    expect(res.amount).toEqual({ salesAmount: 100, taxAmount: 5, totalAmount: 105 });
  });

  it("handles B2C placeholder BuyerUBN, omitted fields, validation, and INV20006 → NOT_FOUND", async () => {
    server.use(
      http.post(url(EZPAY_ENDPOINTS.allowanceInvalidSearch.path), async ({ request }) =>
        HttpResponse.json(
          ezSearchSuccess(parsePostData(await request.text()).params, { BuyerUBN: "0000000000" }),
        ),
      ),
    );
    const empty = await testProvider().search.voidedAllowance({
      invoiceNumber: "FF00001172",
      allowanceNumber: "A1",
    });
    expect(empty.allowanceNumber).toBe("A1");
    expect(empty.invoiceNumber).toBe("FF00001172");
    expect(empty.buyerUbn).toBeUndefined();
    expect(empty.allowanceDate).toBeUndefined();
    expect(empty.invalidDate).toBeUndefined();
    expect(empty.reason).toBe("");
    expect(empty.amount).toEqual({ salesAmount: 0, taxAmount: 0, totalAmount: 0 });

    await expect(
      testProvider().search.voidedAllowance({ invoiceNumber: "", allowanceNumber: "A1" }),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(
      testProvider().search.voidedAllowance({ invoiceNumber: "FF00001172", allowanceNumber: "" }),
    ).rejects.toMatchObject({ code: "VALIDATION" });

    server.use(
      http.post(url(EZPAY_ENDPOINTS.allowanceInvalidSearch.path), () =>
        HttpResponse.json(ezError("INV20006", "查無資料-折讓單")),
      ),
    );
    await expect(
      testProvider({ validatePayload: false }).search.voidedAllowance({
        invoiceNumber: "",
        allowanceNumber: "",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", rawCode: "INV20006" });
  });
});

describe("provider.search CheckCode verification", () => {
  const ALLOWANCE_NO = "A270102065220525";
  const lookups = {
    voidedInvoice: {
      path: EZPAY_ENDPOINTS.invalidSearch.path,
      result: { InvoiceNumber: "TT10000007" },
      run: (p: ReturnType<typeof testProvider>) =>
        p.search.voidedInvoice({ invoiceNumber: "TT10000007", invoiceDate: "2027-01-02" }),
    },
    allowance: {
      path: EZPAY_ENDPOINTS.allowanceSearch.path,
      result: { AllowanceList: [{ AllowanceNo: ALLOWANCE_NO, InvoiceNumber: "TT10000007" }] },
      run: (p: ReturnType<typeof testProvider>) =>
        p.search.allowance({ allowanceNumber: ALLOWANCE_NO }),
    },
    voidedAllowance: {
      path: EZPAY_ENDPOINTS.allowanceInvalidSearch.path,
      result: { InvoiceNumber: "TT10000007", AllowanceNo: ALLOWANCE_NO },
      run: (p: ReturnType<typeof testProvider>) =>
        p.search.voidedAllowance({ invoiceNumber: "TT10000007", allowanceNumber: ALLOWANCE_NO }),
    },
  };
  const cases = Object.entries(lookups).flatMap(([name, lookup]) =>
    [undefined, "DEADBEEF"].map((checkCode) => ({ name, checkCode, ...lookup })),
  );

  it.each(cases)(
    "$name rejects CheckCode $checkCode unless verifyCheckCode is false",
    async ({ path, result, run, checkCode }) => {
      server.use(
        http.post(url(path), () =>
          HttpResponse.json(ezSuccess({ ...result, CheckCode: checkCode })),
        ),
      );
      await expect(run(testProvider())).rejects.toMatchObject({
        code: "PROVIDER",
        rawCode: "CHECKCODE_MISMATCH",
      });
      await expect(run(testProvider({ verifyCheckCode: false }))).resolves.toBeDefined();
    },
  );

  it("rejects a response signed for another request (TimeStamp) or another store", async () => {
    const { path, result, run } = lookups.allowance;
    server.use(
      http.post(url(path), async ({ request }) => {
        const { params } = parsePostData(await request.text());
        return HttpResponse.json(ezSearchSuccess({ ...params, TimeStamp: "1" }, result));
      }),
    );
    await expect(run(testProvider())).rejects.toMatchObject({ rawCode: "CHECKCODE_MISMATCH" });

    server.use(
      http.post(url(path), async ({ request }) =>
        HttpResponse.json(ezSearchSuccess(parsePostData(await request.text()).params, result)),
      ),
    );
    await expect(run(testProvider({ merchantId: "OTHER" }))).rejects.toMatchObject({
      rawCode: "CHECKCODE_MISMATCH",
    });
  });

  const byInvoice = {
    path: EZPAY_ENDPOINTS.allowanceSearch.path,
    result: lookups.allowance.result,
    run: (p: ReturnType<typeof testProvider>, invoiceNumber = "TT10000007") =>
      p.search.allowance({ invoiceNumber, date: "2027-01-02" }),
  };

  // `other` turns the signed request into another one sent in the same second.
  it.each<{
    name: string;
    lookup: { path: string; run: (p: ReturnType<typeof testProvider>) => Promise<unknown> };
    other?: Record<string, string>;
    result: Record<string, unknown>;
    message: string;
  }>([
    {
      name: "voidedInvoice: reply to another invoice's lookup",
      lookup: lookups.voidedInvoice,
      other: { InvoiceNumber: "TT10000008" },
      result: { InvoiceNumber: "TT10000008" },
      message: "CheckCode mismatch",
    },
    {
      name: "voidedInvoice: altered number",
      lookup: lookups.voidedInvoice,
      result: { InvoiceNumber: "TT10000008" },
      message: "is for another InvoiceNumber",
    },
    {
      name: "allowance: reply to another allowance's lookup",
      lookup: lookups.allowance,
      other: { AllowanceNo: "A270102065220526" },
      result: { AllowanceList: [{ AllowanceNo: "A270102065220526", InvoiceNumber: "TT10000007" }] },
      message: "is for another AllowanceNo",
    },
    {
      name: "allowance by invoice: altered later row",
      lookup: byInvoice,
      result: { AllowanceList: [{ InvoiceNumber: "TT10000007" }, { InvoiceNumber: "TT10000008" }] },
      message: "is for another InvoiceNumber",
    },
    {
      name: "voidedAllowance: reply about the same invoice's other allowance",
      lookup: lookups.voidedAllowance,
      other: { AllowanceNo: "A270102065220526" },
      result: { InvoiceNumber: "TT10000007", AllowanceNo: "A270102065220526" },
      message: "is for another AllowanceNo",
    },
  ])("rejects a reply that is not about what was asked ($name)", async (c) => {
    server.use(
      http.post(url(c.lookup.path), async ({ request }) => {
        const { params } = parsePostData(await request.text());
        return HttpResponse.json(ezSearchSuccess({ ...params, ...c.other }, c.result));
      }),
    );
    await expect(c.lookup.run(testProvider())).rejects.toMatchObject({
      code: "PROVIDER",
      rawCode: "CHECKCODE_MISMATCH",
      message: expect.stringContaining(c.message),
    });
    await expect(c.lookup.run(testProvider({ verifyCheckCode: false }))).resolves.toBeDefined();
  });

  // ezPay signs the number as sent but answers in upper case.
  it.each([
    {
      name: "voidedInvoice",
      lookup: lookups.voidedInvoice,
      run: (p: ReturnType<typeof testProvider>) =>
        p.search.voidedInvoice({ invoiceNumber: "tt10000007", invoiceDate: "2027-01-02" }),
    },
    {
      name: "allowance",
      lookup: lookups.allowance,
      run: (p: ReturnType<typeof testProvider>) =>
        p.search.allowance({ allowanceNumber: ALLOWANCE_NO.toLowerCase() }),
    },
    {
      name: "allowance by invoice",
      lookup: byInvoice,
      run: (p: ReturnType<typeof testProvider>) => byInvoice.run(p, "tt10000007"),
    },
    {
      name: "voidedAllowance",
      lookup: lookups.voidedAllowance,
      run: (p: ReturnType<typeof testProvider>) =>
        p.search.voidedAllowance({
          invoiceNumber: "tt10000007",
          allowanceNumber: ALLOWANCE_NO.toLowerCase(),
        }),
    },
  ])("accepts lower-case numbers ($name)", async ({ lookup, run }) => {
    server.use(
      http.post(url(lookup.path), async ({ request }) =>
        HttpResponse.json(
          ezSearchSuccess(parsePostData(await request.text()).params, lookup.result),
        ),
      ),
    );
    await expect(run(testProvider())).resolves.toBeDefined();
  });

  it("accepts a page past the end, which ezPay signs with the requested InvoiceNumber", async () => {
    server.use(
      http.post(url(EZPAY_ENDPOINTS.allowanceSearch.path), async ({ request }) => {
        const { params } = parsePostData(await request.text());
        return HttpResponse.json(
          ezSearchSuccess(params, { Page: 2, PageSize: 50, AllowanceList: [] }),
        );
      }),
    );
    const res = await testProvider().search.allowance({
      invoiceNumber: "TT10000007",
      date: "2027-01-02",
      page: 2,
    });
    expect(res).toMatchObject({ page: 2, allowances: [] });
  });
});
