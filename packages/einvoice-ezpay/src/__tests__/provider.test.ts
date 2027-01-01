import { http, HttpResponse } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { isInvoiceError, type IssueInvoiceInput } from "@paid-tw/einvoice";
import { EZPAY_ENDPOINTS, ezpayErrorHint } from "../index.js";
import { decryptPostData } from "../crypto.js";
import {
  BASE,
  ezError,
  ezSuccess,
  IV,
  KEY,
  MERCHANT,
  parsePostData,
  server,
  testProvider,
  withCheckCode,
} from "./server.js";

/** Decrypt the PostData_ field of a built form into a params object. */
function decodeForm(form: { MerchantID_: string; PostData_: string }) {
  return Object.fromEntries(new URLSearchParams(decryptPostData(form.PostData_, KEY, IV)));
}

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const url = (p: { path: string }) => `${BASE}${p.path}`;

function issueInput(overrides: Partial<IssueInvoiceInput> = {}): IssueInvoiceInput {
  return {
    orderId: "ORDER_1",
    buyer: {},
    items: [{ description: "商品一", quantity: 1, unitPrice: 105, amount: 105 }],
    amount: { salesAmount: 100, taxAmount: 5, totalAmount: 105 },
    taxType: "TAXABLE",
    priceMode: "TAX_INCLUSIVE",
    ...overrides,
  };
}

const ISSUE_OK = {
  MerchantID: MERCHANT,
  InvoiceTransNo: "15110317583641325",
  MerchantOrderNo: "ORDER_1",
  TotalAmt: 105,
  InvoiceNumber: "DS12223139",
  RandomNum: "4253",
  CreateTime: "2026-06-17 17:58:36",
  CheckCode: "ABC",
};

describe("issue (invoice_issue)", () => {
  it("encrypts PostData_, maps the unified input, and parses the JSON Result", async () => {
    let captured: ReturnType<typeof parsePostData> | undefined;
    server.use(
      http.post(url(EZPAY_ENDPOINTS.issue), async ({ request }) => {
        captured = parsePostData(await request.text());
        return HttpResponse.json(ezSuccess(withCheckCode(ISSUE_OK)));
      }),
    );

    const res = await testProvider().issue(issueInput({ buyer: { email: "b@x.com" } }));

    // response mapping
    expect(res.invoiceNumber).toBe("DS12223139");
    expect(res.randomCode).toBe("4253");
    expect(res.invoiceDate.getFullYear()).toBe(2026);
    expect(res.status).toBe("ISSUED");

    // request: MerchantID_ + decrypted params
    expect(captured?.merchantId).toBe(MERCHANT);
    expect(captured?.params).toMatchObject({
      RespondType: "JSON",
      Version: "1.5",
      MerchantOrderNo: "ORDER_1",
      Status: "1",
      Category: "B2C",
      TaxType: "1",
      TaxRate: "5",
      Amt: "100",
      TaxAmt: "5",
      TotalAmt: "105",
      ItemName: "商品一",
      PrintFlag: "Y",
    });
  });

  it("maps the tax type onto the wire TaxType (TAXABLE→1 / ZERO_RATED→2 / TAX_FREE→3)", async () => {
    let captured: ReturnType<typeof parsePostData> | undefined;
    server.use(
      http.post(url(EZPAY_ENDPOINTS.issue), async ({ request }) => {
        captured = parsePostData(await request.text());
        return HttpResponse.json(ezSuccess(withCheckCode(ISSUE_OK)));
      }),
    );
    const cases: Array<[IssueInvoiceInput["taxType"], string]> = [
      ["TAXABLE", "1"],
      ["ZERO_RATED", "2"],
      ["TAX_FREE", "3"],
    ];
    for (const [taxType, code] of cases) {
      const taxAmount = taxType === "TAXABLE" ? 5 : 0;
      await testProvider().issue(
        issueInput({
          taxType,
          items: [
            { description: "品", quantity: 1, unitPrice: 100 + taxAmount, amount: 100 + taxAmount },
          ],
          amount: { salesAmount: 100, taxAmount, totalAmount: 100 + taxAmount },
          // ezPay requires a customs-clearance mark for zero-rated invoices.
          ...(taxType === "ZERO_RATED" ? { providerOptions: { CustomsClearance: "1" } } : {}),
        }),
      );
      expect(captured?.params.TaxType).toBe(code);
    }
  });

  it("rejects invalid input as a normalized InvoiceError (parseInput, not a raw ZodError)", async () => {
    await expect(
      testProvider().issue(
        issueInput({ amount: { salesAmount: 100, taxAmount: 5, totalAmount: 999 } }),
      ),
    ).rejects.toMatchObject({ code: "VALIDATION", provider: "ezpay" });
  });

  it("emits debug trace events end-to-end when a logger is configured", async () => {
    const events: Array<{ phase: string; provider: string; status?: number }> = [];
    server.use(
      http.post(url(EZPAY_ENDPOINTS.issue), () =>
        HttpResponse.json(ezSuccess(withCheckCode(ISSUE_OK))),
      ),
    );
    await testProvider({
      debug: (e: { phase: string; provider: string; status?: number }) => events.push(e),
    }).issue(issueInput());
    expect(events.map((e) => e.phase)).toEqual(["request", "response"]);
    expect(events[1]).toMatchObject({ provider: "ezpay", status: 200 });
  });

  it("sends B2B fields (Category, BuyerUBN) for a 統編 buyer", async () => {
    let p: Record<string, string> | undefined;
    server.use(
      http.post(url(EZPAY_ENDPOINTS.issue), async ({ request }) => {
        p = parsePostData(await request.text()).params;
        return HttpResponse.json(ezSuccess(withCheckCode(ISSUE_OK)));
      }),
    );
    await testProvider().issue(
      issueInput({ buyer: { ubn: "28080623", name: "光貿科技股份有限公司" } }),
    );
    expect(p?.Category).toBe("B2B");
    expect(p?.BuyerUBN).toBe("28080623");
    expect(p?.PrintFlag).toBe("Y");
  });

  it("joins multiple items with | and maps a mobile-barcode carrier", async () => {
    let p: Record<string, string> | undefined;
    server.use(
      http.post(url(EZPAY_ENDPOINTS.issue), async ({ request }) => {
        p = parsePostData(await request.text()).params;
        return HttpResponse.json(ezSuccess(withCheckCode(ISSUE_OK)));
      }),
    );
    await testProvider().issue(
      issueInput({
        items: [
          { description: "商品一", quantity: 1, unitPrice: 100, amount: 100 },
          { description: "商品二", quantity: 2, unitPrice: 50, amount: 100 },
        ],
        amount: { salesAmount: 190, taxAmount: 10, totalAmount: 200 },
        carrier: { type: "MOBILE_BARCODE", code: "/ABC1234" },
      }),
    );
    expect(p?.ItemName).toBe("商品一|商品二");
    expect(p?.ItemCount).toBe("1|2");
    expect(p?.ItemAmt).toBe("100|100");
    expect(p?.CarrierType).toBe("0");
    expect(p?.CarrierNum).toBe("/ABC1234");
    expect(p?.PrintFlag).toBe("N"); // carrier present → no paper
  });

  it("rejects an ezPay error response (Status != SUCCESS) with the mapped code", async () => {
    server.use(
      http.post(url(EZPAY_ENDPOINTS.issue), () =>
        HttpResponse.json(ezError("INV10013", "發票欄位資料不齊全或格式錯誤")),
      ),
    );
    const err = await testProvider()
      .issue(issueInput())
      .catch((e) => e);
    expect(err.code).toBe("VALIDATION");
    expect(err.rawCode).toBe("INV10013");
    expect(err.rawMessage).toBe("發票欄位資料不齊全或格式錯誤");
    expect(err.provider).toBe("ezpay");
  });

  it("rejects an ezPay-invalid built payload locally (MerchantOrderNo format)", async () => {
    // core accepts this orderId, but ezPay's MerchantOrderNo allows only [A-Za-z0-9_].
    await expect(testProvider().issue(issueInput({ orderId: "bad order!" }))).rejects.toMatchObject(
      { code: "VALIDATION", provider: "ezpay" },
    );
  });

  it("forwards ItemPrice/ItemAmt verbatim across issue/issuePending, B2B/B2C, priceMode, and tax types", async () => {
    const captured: Array<Record<string, string>> = [];
    server.use(
      http.post(url(EZPAY_ENDPOINTS.issue), async ({ request }) => {
        captured.push(parsePostData(await request.text()).params);
        return HttpResponse.json(ezSuccess(withCheckCode(ISSUE_OK)));
      }),
    );

    const b2bBuyer = { ubn: "28080623", name: "光貿科技股份有限公司" };
    const p = testProvider();

    // 1. issue() B2B + TAX_EXCLUSIVE (canonical)
    await p.issue(
      issueInput({
        buyer: b2bBuyer,
        items: [{ description: "服務費", quantity: 1, unitPrice: 1000, amount: 1000 }],
        amount: { salesAmount: 1000, taxAmount: 50, totalAmount: 1050 },
        priceMode: "TAX_EXCLUSIVE",
      }),
    );
    // 2. issue() B2B + TAX_INCLUSIVE (verbatim, not converted)
    await p.issue(
      issueInput({
        buyer: b2bBuyer,
        items: [{ description: "服務費", quantity: 1, unitPrice: 1000, amount: 1000 }],
        amount: { salesAmount: 1000, taxAmount: 50, totalAmount: 1050 },
        priceMode: "TAX_INCLUSIVE",
      }),
    );
    // 3. issue() B2C + TAX_INCLUSIVE (canonical)
    await p.issue(
      issueInput({
        items: [{ description: "商品", quantity: 1, unitPrice: 105, amount: 105 }],
        amount: { salesAmount: 100, taxAmount: 5, totalAmount: 105 },
        priceMode: "TAX_INCLUSIVE",
      }),
    );
    // 4. issue() B2C + TAX_EXCLUSIVE (verbatim, not converted)
    await p.issue(
      issueInput({
        items: [{ description: "商品", quantity: 1, unitPrice: 105, amount: 105 }],
        amount: { salesAmount: 100, taxAmount: 5, totalAmount: 105 },
        priceMode: "TAX_EXCLUSIVE",
      }),
    );
    // 5. issuePending() (Status=0) B2B + TAX_INCLUSIVE (verbatim, not converted)
    await p.issuePending(
      issueInput({
        buyer: b2bBuyer,
        items: [{ description: "保留服務", quantity: 1, unitPrice: 1000, amount: 1000 }],
        amount: { salesAmount: 1000, taxAmount: 50, totalAmount: 1050 },
        priceMode: "TAX_INCLUSIVE",
      }),
    );
    // 6. Multi-item B2B
    await p.issue(
      issueInput({
        buyer: b2bBuyer,
        items: [
          { description: "品項A", quantity: 1, unitPrice: 400, amount: 400 },
          { description: "品項B", quantity: 1, unitPrice: 600, amount: 600 },
        ],
        amount: { salesAmount: 1000, taxAmount: 50, totalAmount: 1050 },
        priceMode: "TAX_INCLUSIVE",
      }),
    );
    // 7. Zero-rated B2B (tax is 0)
    await p.issue(
      issueInput({
        buyer: b2bBuyer,
        taxType: "ZERO_RATED",
        items: [{ description: "外銷", quantity: 1, unitPrice: 1000, amount: 1000 }],
        amount: { salesAmount: 1000, taxAmount: 0, totalAmount: 1000 },
        priceMode: "TAX_INCLUSIVE",
        providerOptions: { CustomsClearance: "1" },
      }),
    );
    // 8. Tax-free B2B (tax is 0)
    await p.issue(
      issueInput({
        buyer: b2bBuyer,
        taxType: "TAX_FREE",
        items: [{ description: "免稅品", quantity: 1, unitPrice: 1000, amount: 1000 }],
        amount: { salesAmount: 1000, taxAmount: 0, totalAmount: 1000 },
        priceMode: "TAX_EXCLUSIVE",
      }),
    );

    expect(captured[0]).toMatchObject({
      Status: "1",
      Category: "B2B",
      ItemPrice: "1000",
      ItemAmt: "1000",
    });
    expect(captured[1]).toMatchObject({
      Status: "1",
      Category: "B2B",
      ItemPrice: "1000",
      ItemAmt: "1000",
    });
    expect(captured[2]).toMatchObject({
      Status: "1",
      Category: "B2C",
      ItemPrice: "105",
      ItemAmt: "105",
    });
    expect(captured[3]).toMatchObject({
      Status: "1",
      Category: "B2C",
      ItemPrice: "105",
      ItemAmt: "105",
    });
    expect(captured[4]).toMatchObject({
      Status: "0",
      Category: "B2B",
      ItemPrice: "1000",
      ItemAmt: "1000",
    });
    expect(captured[5]).toMatchObject({
      Status: "1",
      Category: "B2B",
      ItemPrice: "400|600",
      ItemAmt: "400|600",
      Amt: "1000",
      TaxAmt: "50",
      TotalAmt: "1050",
    });
    expect(captured[6]).toMatchObject({
      Category: "B2B",
      TaxType: "2",
      TaxAmt: "0",
      ItemPrice: "1000",
      ItemAmt: "1000",
    });
    expect(captured[7]).toMatchObject({
      Category: "B2B",
      TaxType: "3",
      TaxAmt: "0",
      ItemPrice: "1000",
      ItemAmt: "1000",
    });
  });
});

describe("issue response CheckCode verification", () => {
  it("accepts a response whose CheckCode matches the 5 result fields", async () => {
    server.use(
      http.post(url(EZPAY_ENDPOINTS.issue), () =>
        HttpResponse.json(ezSuccess(withCheckCode(ISSUE_OK))),
      ),
    );
    const res = await testProvider().issue(issueInput());
    expect(res.invoiceNumber).toBe("DS12223139");
  });

  it("rejects a tampered CheckCode as a PROVIDER error", async () => {
    server.use(
      http.post(url(EZPAY_ENDPOINTS.issue), () =>
        HttpResponse.json(ezSuccess({ ...ISSUE_OK, CheckCode: "DEADBEEF" })),
      ),
    );
    const err = await testProvider()
      .issue(issueInput())
      .catch((e) => e);
    expect(err.code).toBe("PROVIDER");
    expect(err.rawCode).toBe("CHECKCODE_MISMATCH");
  });

  it("reports the TotalAmt ezPay issued (CheckCode-verified), not the one sent", async () => {
    server.use(
      http.post(url(EZPAY_ENDPOINTS.issue), () =>
        HttpResponse.json(ezSuccess(withCheckCode({ ...ISSUE_OK, TotalAmt: "106" }))),
      ),
    );
    const res = await testProvider().issue(issueInput());
    expect(res.totalAmount).toBe(106);
  });

  it("falls back to the sent total when the response has no TotalAmt", async () => {
    const { TotalAmt: _omit, ...noTotal } = ISSUE_OK;
    server.use(
      http.post(url(EZPAY_ENDPOINTS.issue), () =>
        HttpResponse.json(ezSuccess({ ...noTotal, CheckCode: undefined })),
      ),
    );
    const res = await testProvider().issue(issueInput());
    expect(res.totalAmount).toBe(105);
  });

  it.each([
    ["106", 106],
    [106, 106],
    ["0", 0],
    [0, 0],
  ] as const)(
    "issue() parses CheckCode-verified TotalAmt %j → %i",
    async (wireTotalAmt, expected) => {
      server.use(
        http.post(url(EZPAY_ENDPOINTS.issue), () =>
          HttpResponse.json(ezSuccess(withCheckCode({ ...ISSUE_OK, TotalAmt: wireTotalAmt }))),
        ),
      );
      const res = await testProvider().issue(issueInput());
      expect(res.totalAmount).toBe(expected);
    },
  );

  it.each([null, "", "   ", "not-a-number"] as const)(
    "issue() falls back to sent total when TotalAmt is %j",
    async (wireTotalAmt) => {
      server.use(
        http.post(url(EZPAY_ENDPOINTS.issue), () =>
          HttpResponse.json(
            ezSuccess({ ...ISSUE_OK, TotalAmt: wireTotalAmt, CheckCode: undefined }),
          ),
        ),
      );
      const res = await testProvider().issue(issueInput());
      expect(res.totalAmount).toBe(105);
    },
  );

  it("detects payload tampering (mutated TotalAmt invalidates the CheckCode)", async () => {
    // valid CheckCode for the original, but a swapped TotalAmt → mismatch.
    server.use(
      http.post(url(EZPAY_ENDPOINTS.issue), () =>
        HttpResponse.json(ezSuccess({ ...withCheckCode(ISSUE_OK), TotalAmt: 999 })),
      ),
    );
    await expect(testProvider().issue(issueInput())).rejects.toMatchObject({
      rawCode: "CHECKCODE_MISMATCH",
    });
  });

  // Issue #15: an exhausted 字軌 answers with the generic LIB10001; the message
  // (verbatim from cinv, 2026-11-24) is what makes it NUMBER_EXHAUSTED.
  it("issue rejects with NUMBER_EXHAUSTED when the store has no 字軌 left", async () => {
    const message = "已無任何本期(6)字軌資料可使用，請確認。";
    server.use(
      http.post(url(EZPAY_ENDPOINTS.issue), () => HttpResponse.json(ezError("LIB10001", message))),
    );
    await expect(testProvider().issue(issueInput())).rejects.toMatchObject({
      code: "NUMBER_EXHAUSTED",
      provider: "ezpay",
      rawCode: "LIB10001",
      rawMessage: message,
    });
  });

  it("issue keeps any other LIB10001 as VALIDATION", async () => {
    server.use(
      http.post(url(EZPAY_ENDPOINTS.issue), () =>
        HttpResponse.json(ezError("LIB10001", "資料格式錯誤")),
      ),
    );
    await expect(testProvider().issue(issueInput())).rejects.toMatchObject({
      code: "VALIDATION",
      rawCode: "LIB10001",
    });
  });

  it("verifyCheckCode:false skips verification", async () => {
    server.use(
      http.post(url(EZPAY_ENDPOINTS.issue), () =>
        HttpResponse.json(ezSuccess({ ...ISSUE_OK, CheckCode: "WRONG" })),
      ),
    );
    const res = await testProvider({ verifyCheckCode: false }).issue(issueInput());
    expect(res.invoiceNumber).toBe("DS12223139");
  });
});

describe("void (invoice_invalid)", () => {
  it("sends InvoiceNumber + InvalidReason and maps the result", async () => {
    let p: Record<string, string> | undefined;
    server.use(
      http.post(url(EZPAY_ENDPOINTS.void), async ({ request }) => {
        p = parsePostData(await request.text()).params;
        return HttpResponse.json(
          ezSuccess({
            MerchantID: MERCHANT,
            InvoiceNumber: "DS12223139",
            CreateTime: "2026-06-17 18:00:00",
            CheckCode: "X",
          }),
        );
      }),
    );
    const res = await testProvider().void({ invoiceNumber: "DS12223139", reason: "客戶取消" });
    expect(p).toMatchObject({
      Version: "1.0",
      InvoiceNumber: "DS12223139",
      InvalidReason: "客戶取消",
    });
    expect(res.status).toBe("VOIDED");
  });

  it("maps a void state-conflict error (LIB10005 已作廢過) to CONFLICT", async () => {
    server.use(
      http.post(url(EZPAY_ENDPOINTS.void), () =>
        HttpResponse.json(ezError("LIB10005", "發票已作廢過")),
      ),
    );
    const err = await testProvider()
      .void({ invoiceNumber: "DS1", reason: "x" })
      .catch((e) => e);
    expect(err.code).toBe("CONFLICT");
    expect(err.rawCode).toBe("LIB10005");
  });

  it("maps LIB10009 (issued, not yet uploaded to MOF) to CONFLICT / retry_later", async () => {
    server.use(
      http.post(url(EZPAY_ENDPOINTS.void), () =>
        HttpResponse.json(ezError("LIB10009", "發票已開立，但未上傳至財政部，無法作廢")),
      ),
    );
    await expect(testProvider().void({ invoiceNumber: "DS1", reason: "x" })).rejects.toMatchObject({
      code: "CONFLICT",
      reason: "retry_later",
      rawCode: "LIB10009",
      provider: "ezpay",
    });
  });

  it("maps INV70002 (upload failed) to bare CONFLICT without retry_later reason", async () => {
    server.use(
      http.post(url(EZPAY_ENDPOINTS.void), () =>
        HttpResponse.json(ezError("INV70002", "上傳失敗之發票不得作廢")),
      ),
    );
    let caught: unknown;
    try {
      await testProvider().void({ invoiceNumber: "DS1", reason: "x" });
    } catch (e) {
      caught = e;
    }
    expect(caught).toMatchObject({
      code: "CONFLICT",
      rawCode: "INV70002",
      provider: "ezpay",
    });
    expect((caught as { reason?: unknown }).reason).toBeUndefined();
    expect(isInvoiceError(caught)).toBe(true);
    if (isInvoiceError(caught)) {
      expect("reason" in caught.toJSON()).toBe(false);
    }
  });

  it.each([
    ["LIB10005", "發票已作廢過", "CONFLICT", "already_voided"],
    ["LIB10007", "無法作廢(已折讓)", "CONFLICT", "void_blocked_by_allowance"],
    ["LIB10008", "超過可作廢期限", "CONFLICT", "past_deadline"],
    ["LIB10009", "發票已開立，但未上傳至財政部，無法作廢", "CONFLICT", "retry_later"],
    ["LIB10014", "24小時內重複發送作廢請求", "PROVIDER", "rate_limited"],
  ] as const)(
    "void() normalizes state error %s → %s / %s",
    async (rawCode, msg, expectedCode, expectedReason) => {
      server.use(
        http.post(url(EZPAY_ENDPOINTS.void), () => HttpResponse.json(ezError(rawCode, msg))),
      );
      let caught: unknown;
      try {
        await testProvider().void({ invoiceNumber: "DS1", reason: "x" });
      } catch (e) {
        caught = e;
      }
      expect(isInvoiceError(caught)).toBe(true);
      if (isInvoiceError(caught)) {
        expect(caught.code).toBe(expectedCode);
        expect(caught.reason).toBe(expectedReason);
        expect(caught.rawCode).toBe(rawCode);
        expect(caught.toJSON().reason).toBe(expectedReason);
        if (rawCode === "LIB10009") {
          expect(ezpayErrorHint(caught)).toBeUndefined();
        }
      }
    },
  );
});

describe("觸發開立 (issuePending → triggerIssue)", () => {
  it("issuePending posts Status=0 and returns the InvoiceTransNo", async () => {
    let p: Record<string, string> | undefined;
    server.use(
      http.post(url(EZPAY_ENDPOINTS.issue), async ({ request }) => {
        p = parsePostData(await request.text()).params;
        return HttpResponse.json(
          ezSuccess(
            withCheckCode({
              MerchantID: MERCHANT,
              InvoiceTransNo: "26061710261482406",
              MerchantOrderNo: "ORDER_1",
              InvoiceNumber: "", // held: not issued yet
              TotalAmt: 105,
              RandomNum: "8117",
              CreateTime: "",
            }),
          ),
        );
      }),
    );
    const res = await testProvider().issuePending(issueInput());
    expect(p).toMatchObject({ Version: "1.5", Status: "0", MerchantOrderNo: "ORDER_1" });
    expect(res.invoiceTransNo).toBe("26061710261482406");
    expect(res.orderId).toBe("ORDER_1");
    expect(res.totalAmount).toBe(105);
  });

  it("triggerIssue posts InvoiceTransNo to invoice_touch_issue and returns the InvoiceNumber", async () => {
    let p: Record<string, string> | undefined;
    server.use(
      http.post(url(EZPAY_ENDPOINTS.touchIssue), async ({ request }) => {
        p = parsePostData(await request.text()).params;
        return HttpResponse.json(
          ezSuccess(
            withCheckCode({
              MerchantID: MERCHANT,
              InvoiceTransNo: "26061710261482406",
              MerchantOrderNo: "ORDER_1",
              TotalAmt: 105,
              InvoiceNumber: "BB00000057",
              RandomNum: "8117",
              CreateTime: "2026-06-17 10:26:14",
            }),
          ),
        );
      }),
    );
    const res = await testProvider().triggerIssue({
      invoiceTransNo: "26061710261482406",
      orderId: "ORDER_1",
      totalAmount: 105,
    });
    expect(p).toMatchObject({
      Version: "1.0",
      InvoiceTransNo: "26061710261482406",
      MerchantOrderNo: "ORDER_1",
      TotalAmt: "105",
    });
    expect(res.invoiceNumber).toBe("BB00000057");
    expect(res.randomCode).toBe("8117");
    expect(res.status).toBe("ISSUED");
  });

  it("maps a touch-issue error to the normalized code", async () => {
    server.use(
      http.post(url(EZPAY_ENDPOINTS.touchIssue), () =>
        HttpResponse.json(ezError("INV20006", "查無發票資料")),
      ),
    );
    const err = await testProvider()
      .triggerIssue({ invoiceTransNo: "X", orderId: "ORDER_1", totalAmount: 105 })
      .catch((e) => e);
    expect(err.code).toBe("NOT_FOUND");
    expect(err.rawCode).toBe("INV20006");
  });

  it("issuePending() and triggerIssue() use verified TotalAmt and fall back on blank TotalAmt", async () => {
    server.use(
      http.post(url(EZPAY_ENDPOINTS.issue), () =>
        HttpResponse.json(
          ezSuccess(
            withCheckCode({
              MerchantID: MERCHANT,
              InvoiceTransNo: "26061710261482406",
              MerchantOrderNo: "ORDER_1",
              TotalAmt: "106",
              RandomNum: "8117",
            }),
          ),
        ),
      ),
      http.post(url(EZPAY_ENDPOINTS.touchIssue), () =>
        HttpResponse.json(
          ezSuccess(
            withCheckCode({
              MerchantID: MERCHANT,
              InvoiceTransNo: "26061710261482406",
              MerchantOrderNo: "ORDER_1",
              TotalAmt: "106",
              InvoiceNumber: "BB00000057",
              RandomNum: "8117",
              CreateTime: "2026-06-17 10:26:14",
            }),
          ),
        ),
      ),
    );
    expect((await testProvider().issuePending(issueInput())).totalAmount).toBe(106);
    expect(
      (
        await testProvider().triggerIssue({
          invoiceTransNo: "26061710261482406",
          orderId: "ORDER_1",
          totalAmount: 105,
        })
      ).totalAmount,
    ).toBe(106);

    server.use(
      http.post(url(EZPAY_ENDPOINTS.issue), () =>
        HttpResponse.json(
          ezSuccess({
            MerchantID: MERCHANT,
            InvoiceTransNo: "26061710261482406",
            MerchantOrderNo: "ORDER_1",
            TotalAmt: "",
            CheckCode: undefined,
          }),
        ),
      ),
      http.post(url(EZPAY_ENDPOINTS.touchIssue), () =>
        HttpResponse.json(
          ezSuccess({
            MerchantID: MERCHANT,
            InvoiceTransNo: "26061710261482406",
            MerchantOrderNo: "ORDER_1",
            TotalAmt: "",
            InvoiceNumber: "BB00000057",
            RandomNum: "8117",
            CreateTime: "2026-06-17 10:26:14",
            CheckCode: undefined,
          }),
        ),
      ),
    );
    expect((await testProvider().issuePending(issueInput())).totalAmount).toBe(105);
    expect(
      (
        await testProvider().triggerIssue({
          invoiceTransNo: "26061710261482406",
          orderId: "ORDER_1",
          totalAmount: 105,
        })
      ).totalAmount,
    ).toBe(105);
  });
});

describe("觸發折讓 (triggerAllowance)", () => {
  it("CONFIRM posts AllowanceStatus=C to allowance_touch_issue", async () => {
    let p: Record<string, string> | undefined;
    server.use(
      http.post(url(EZPAY_ENDPOINTS.allowanceTouch), async ({ request }) => {
        p = parsePostData(await request.text()).params;
        return HttpResponse.json(
          ezSuccess({ MerchantID: MERCHANT, AllowanceNo: "A26061710261630" }),
        );
      }),
    );
    const res = await testProvider().triggerAllowance({
      allowanceNumber: "A26061710261630",
      orderId: "ORDER_1",
      totalAmount: 105,
      action: "CONFIRM",
      invoiceNumber: "BB00000058",
    });
    expect(p).toMatchObject({
      Version: "1.0",
      AllowanceStatus: "C",
      AllowanceNo: "A26061710261630",
      MerchantOrderNo: "ORDER_1",
      TotalAmt: "105",
    });
    expect(res.allowanceNumber).toBe("A26061710261630");
    expect(res.invoiceNumber).toBe("BB00000058");
  });

  it("CANCEL posts AllowanceStatus=D", async () => {
    let p: Record<string, string> | undefined;
    server.use(
      http.post(url(EZPAY_ENDPOINTS.allowanceTouch), async ({ request }) => {
        p = parsePostData(await request.text()).params;
        return HttpResponse.json(ezSuccess({ MerchantID: MERCHANT, AllowanceNo: "A1" }));
      }),
    );
    await testProvider().triggerAllowance({
      allowanceNumber: "A1",
      orderId: "ORDER_1",
      totalAmount: 105,
      action: "CANCEL",
    });
    expect(p?.AllowanceStatus).toBe("D");
  });
});

describe("local payload validation (wired per endpoint)", () => {
  it("void rejects an over-long InvalidReason before any network call", async () => {
    // core accepts the reason (min 1); ezPay caps it at 20 bytes.
    await expect(
      testProvider().void({ invoiceNumber: "BB00000001", reason: "x".repeat(21) }),
    ).rejects.toMatchObject({ code: "VALIDATION", provider: "ezpay" });
  });

  it("query rejects a SearchType-0 lookup with no RandomNum", async () => {
    await expect(testProvider().query({ invoiceNumber: "BB00000001" })).rejects.toMatchObject({
      code: "VALIDATION",
      provider: "ezpay",
    });
  });

  it("validatePayload:false bypasses local validation (reaches the network)", async () => {
    let hit = false;
    server.use(
      http.post(url(EZPAY_ENDPOINTS.void), () => {
        hit = true;
        return HttpResponse.json(ezSuccess({ MerchantID: MERCHANT, InvoiceNumber: "BB00000001" }));
      }),
    );
    await testProvider({ validatePayload: false }).void({
      invoiceNumber: "BB00000001",
      reason: "x".repeat(21), // would fail validation if it were on
    });
    expect(hit).toBe(true);
  });
});

describe("allowance / voidAllowance / query", () => {
  it("allowance posts InvoiceNo + per-line tax and returns the AllowanceNo", async () => {
    let p: Record<string, string> | undefined;
    server.use(
      http.post(url(EZPAY_ENDPOINTS.allowance), async ({ request }) => {
        p = parsePostData(await request.text()).params;
        return HttpResponse.json(
          ezSuccess({
            MerchantID: MERCHANT,
            AllowanceNo: "A151015111705007",
            InvoiceNumber: "DS12223139",
            AllowanceAmt: 105,
            RemainAmt: 0,
            CheckCode: "X",
          }),
        );
      }),
    );
    const res = await testProvider().allowance({
      invoiceNumber: "DS12223139",
      allowanceId: "ORDER_1",
      items: [{ description: "退款", quantity: 1, unitPrice: 100, amount: 100 }],
      amount: { salesAmount: 100, taxAmount: 5, totalAmount: 105 },
    });
    expect(p).toMatchObject({
      Version: "1.3",
      InvoiceNo: "DS12223139",
      ItemTaxAmt: "5",
      TotalAmt: "105",
      Status: "1",
    });
    expect(res.allowanceNumber).toBe("A151015111705007");
  });

  it.each([
    // [total, items, expected ItemTaxAmt] — summaries split with splitTaxInclusive
    [10, [10], "0"], // Math.round(10 * 0.05) alone would be 1
    [31, [30], "1"], // alone: 2
    [52, [50], "2"], // alone: 3
    [105, [60, 40], "3|2"], // already adds up: unchanged
    [63, [30, 30], "2|1"], // alone 2|2 = 4 against a summary tax of 3
    [42, [10, 10, 10, 10], "1|1|0|0"], // naive remainder on last line produced "1|1|1|-1"
    [52, [30, 10, 10], "1|1|0"], // naive remainder on last line produced "2|1|-1"
  ])("allowance ItemTaxAmt adds up to the summary tax (total %i)", async (total, amounts, want) => {
    let p: Record<string, string> | undefined;
    server.use(
      http.post(url(EZPAY_ENDPOINTS.allowance), async ({ request }) => {
        p = parsePostData(await request.text()).params;
        return HttpResponse.json(
          ezSuccess({
            MerchantID: MERCHANT,
            AllowanceNo: "A1",
            InvoiceNumber: "DS1",
            CheckCode: "X",
          }),
        );
      }),
    );
    const salesAmount = Math.round(total / 1.05);
    await testProvider().allowance({
      invoiceNumber: "DS12223139",
      allowanceId: "ORDER_1",
      items: amounts.map((a) => ({ description: "退款", quantity: 1, unitPrice: a, amount: a })),
      amount: { salesAmount, taxAmount: total - salesAmount, totalAmount: total },
      providerOptions: { merchantOrderNo: "ORDER_1" },
    });
    expect(p?.ItemTaxAmt).toBe(want);
    expect(Number(p?.TotalAmt)).toBe(total);
    const itemSum = String(p?.ItemAmt)
      .split("|")
      .map(Number)
      .reduce((a, b) => a + b, 0);
    const lineTaxes = String(p?.ItemTaxAmt).split("|").map(Number);
    for (const t of lineTaxes) expect(t).toBeGreaterThanOrEqual(0);
    const taxSum = lineTaxes.reduce((a, b) => a + b, 0);
    expect(itemSum + taxSum).toBe(total);
  });

  it("sends zero ItemTaxAmt across all lines for a zero-tax allowance without taxRate option", async () => {
    let p: Record<string, string> | undefined;
    server.use(
      http.post(url(EZPAY_ENDPOINTS.allowance), async ({ request }) => {
        p = parsePostData(await request.text()).params;
        return HttpResponse.json(
          ezSuccess({
            MerchantID: MERCHANT,
            AllowanceNo: "A1",
            InvoiceNumber: "DS1",
            CheckCode: "X",
          }),
        );
      }),
    );
    await testProvider().allowance({
      invoiceNumber: "DS12223139",
      allowanceId: "ORDER_1",
      items: [
        { description: "免稅商品 A", quantity: 1, unitPrice: 500, amount: 500 },
        { description: "免稅商品 B", quantity: 1, unitPrice: 500, amount: 500 },
      ],
      amount: { salesAmount: 1000, taxAmount: 0, totalAmount: 1000 },
      providerOptions: { merchantOrderNo: "ORDER_1" },
    });
    expect(p?.ItemTaxAmt).toBe("0|0");
  });

  it("allocates allowance ItemTaxAmt only to taxable lines in mixed-tax items", async () => {
    let p: Record<string, string> | undefined;
    server.use(
      http.post(url(EZPAY_ENDPOINTS.allowance), async ({ request }) => {
        p = parsePostData(await request.text()).params;
        return HttpResponse.json(
          ezSuccess({
            MerchantID: MERCHANT,
            AllowanceNo: "A1",
            InvoiceNumber: "DS1",
            CheckCode: "X",
          }),
        );
      }),
    );
    await testProvider().allowance({
      invoiceNumber: "DS12223139",
      allowanceId: "ORDER_1",
      items: [
        { description: "應稅品項", quantity: 1, unitPrice: 100, amount: 100, taxType: "TAXABLE" },
        { description: "免稅品項", quantity: 1, unitPrice: 100, amount: 100, taxType: "TAX_FREE" },
      ],
      amount: { salesAmount: 200, taxAmount: 5, totalAmount: 205 },
      providerOptions: { merchantOrderNo: "ORDER_1" },
    });
    expect(p?.ItemTaxAmt).toBe("5|0");
  });

  it("puts allowance taxAmount on the last line when taxable weight is zero", async () => {
    let p: Record<string, string> | undefined;
    server.use(
      http.post(url(EZPAY_ENDPOINTS.allowance), async ({ request }) => {
        p = parsePostData(await request.text()).params;
        return HttpResponse.json(
          ezSuccess({
            MerchantID: MERCHANT,
            AllowanceNo: "A1",
            InvoiceNumber: "DS1",
            CheckCode: "X",
          }),
        );
      }),
    );
    await testProvider().allowance({
      invoiceNumber: "DS12223139",
      allowanceId: "ORDER_1",
      items: [
        { description: "免稅 A", quantity: 1, unitPrice: 50, amount: 50, taxType: "TAX_FREE" },
        { description: "零稅 B", quantity: 1, unitPrice: 50, amount: 50, taxType: "ZERO_RATED" },
      ],
      amount: { salesAmount: 100, taxAmount: 5, totalAmount: 105 },
      providerOptions: { merchantOrderNo: "ORDER_1" },
    });
    expect(p?.ItemTaxAmt).toBe("0|5");
  });

  it("voidAllowance posts AllowanceNo + InvalidReason", async () => {
    let p: Record<string, string> | undefined;
    server.use(
      http.post(url(EZPAY_ENDPOINTS.voidAllowance), async ({ request }) => {
        p = parsePostData(await request.text()).params;
        return HttpResponse.json(
          ezSuccess({
            MerchantID: MERCHANT,
            AllowanceNo: "A1",
            CreateTime: "2026-06-17 18:00:00",
            CheckCode: "X",
          }),
        );
      }),
    );
    const res = await testProvider().voidAllowance({
      invoiceNumber: "DS1",
      allowanceNumber: "A180528095517632",
    });
    expect(p).toMatchObject({ AllowanceNo: "A180528095517632" });
    expect(res.allowanceNumber).toBe("A180528095517632");
  });

  it("query by invoiceNumber uses SearchType 0 and parses buyer/amount", async () => {
    let p: Record<string, string> | undefined;
    server.use(
      http.post(url(EZPAY_ENDPOINTS.search), async ({ request }) => {
        p = parsePostData(await request.text()).params;
        return HttpResponse.json(
          ezSuccess({
            MerchantID: MERCHANT,
            InvoiceNumber: "DS12223139",
            MerchantOrderNo: "ORDER_1",
            RandomNum: "4253",
            CreateTime: "2026-06-17 17:58:36",
            BuyerName: "光貿科技股份有限公司",
            BuyerUBN: "28080623",
            Amt: 100,
            TaxAmt: 5,
            TotalAmt: 105,
          }),
        );
      }),
    );
    const res = await testProvider().query({
      invoiceNumber: "DS12223139",
      providerOptions: { randomNum: "4253" },
    });
    expect(p).toMatchObject({ SearchType: "0", InvoiceNumber: "DS12223139", RandomNum: "4253" });
    expect(res.amount).toEqual({ salesAmount: 100, taxAmount: 5, totalAmount: 105 });
    expect(res.buyer.ubn).toBe("28080623");
  });

  it("query by orderId uses SearchType 1; INV20006 → NOT_FOUND", async () => {
    server.use(
      http.post(url(EZPAY_ENDPOINTS.search), () =>
        HttpResponse.json(ezError("INV20006", "查無發票資料")),
      ),
    );
    const err = await testProvider()
      .query({ orderId: "NOPE", providerOptions: { totalAmt: 105 } })
      .catch((e) => e);
    expect(err.code).toBe("NOT_FOUND");
    expect(err.rawCode).toBe("INV20006");
  });

  it("query treats a B2C placeholder BuyerUBN (0000000000) as no 統編", async () => {
    server.use(
      http.post(url(EZPAY_ENDPOINTS.search), () =>
        HttpResponse.json(
          ezSuccess({
            InvoiceNumber: "BB00000001",
            RandomNum: "1234",
            BuyerUBN: "0000000000",
            Amt: 100,
            TaxAmt: 5,
            TotalAmt: 105,
          }),
        ),
      ),
    );
    const res = await testProvider().query({
      invoiceNumber: "BB00000001",
      providerOptions: { randomNum: "1234" },
    });
    expect(res.buyer.ubn).toBeUndefined();
  });

  // Issue #13: invoice_search reports a voided invoice as InvoiceStatus "2"
  // ("1" = issued). "0" (待開立) and "3" (預約開立) are not voids.
  it.each([
    ["2", "VOIDED"],
    [2, "VOIDED"],
    ["1", "ISSUED"],
    [1, "ISSUED"],
    ["0", "ISSUED"],
    ["3", "ISSUED"],
    [undefined, "ISSUED"],
  ])("query maps InvoiceStatus %j → %s", async (wire, expected) => {
    server.use(
      http.post(url(EZPAY_ENDPOINTS.search), () =>
        HttpResponse.json(
          ezSuccess({
            InvoiceNumber: "BB00000001",
            RandomNum: "1234",
            InvoiceStatus: wire,
            Amt: 100,
            TaxAmt: 5,
            TotalAmt: 105,
          }),
        ),
      ),
    );
    const res = await testProvider().query({
      invoiceNumber: "BB00000001",
      providerOptions: { randomNum: "1234" },
    });
    expect(res.status).toBe(expected);
  });

  it.each([
    ["0", "PENDING"],
    ["1", "UPLOADED"],
    ["2", "UPLOADING"],
    ["3", "FAILED"],
    ["4", "TIMED_OUT"],
    ["9", undefined],
    [undefined, undefined],
  ])("query maps UploadStatus %j → uploadStatus %j", async (wire, expected) => {
    server.use(
      http.post(url(EZPAY_ENDPOINTS.search), () =>
        HttpResponse.json(
          ezSuccess({
            InvoiceNumber: "BB00000001",
            RandomNum: "1234",
            InvoiceStatus: "1",
            ...(wire === undefined ? {} : { UploadStatus: wire }),
            Amt: 100,
            TaxAmt: 5,
            TotalAmt: 105,
          }),
        ),
      ),
    );
    const res = await testProvider().query({
      invoiceNumber: "BB00000001",
      providerOptions: { randomNum: "1234" },
    });
    expect(res.uploadStatus).toBe(expected);
  });
});

describe("buildPostData / buildQueryPostData (encrypt without sending)", () => {
  it("buildPostData pairs MerchantID_ with an encrypted PostData_", () => {
    const form = testProvider().buildPostData({ Foo: "bar", N: 1 });
    expect(form.MerchantID_).toBe(MERCHANT);
    expect(form.PostData_).toMatch(/^[0-9a-f]+$/); // lowercase hex
    expect(decodeForm(form)).toMatchObject({ Foo: "bar", N: "1" });
  });

  it("buildQueryPostData builds a SearchType-0 search form with DisplayFlag", () => {
    const form = testProvider().buildQueryPostData({
      invoiceNumber: "BB00000001",
      providerOptions: { randomNum: "4253", displayFlag: "1" },
    });
    const params = decodeForm(form);
    expect(params).toMatchObject({
      RespondType: "JSON",
      Version: "1.3",
      SearchType: "0",
      InvoiceNumber: "BB00000001",
      RandomNum: "4253",
      DisplayFlag: "1",
    });
  });

  it("buildQueryPostData still validates the lookup (SearchType-0 needs RandomNum)", () => {
    expect(() => testProvider().buildQueryPostData({ invoiceNumber: "BB00000001" })).toThrow();
  });
});

describe("raw() escape hatch", () => {
  it("posts arbitrary PostData_ to any endpoint and returns the parsed result", async () => {
    let captured: ReturnType<typeof parsePostData> | undefined;
    server.use(
      http.post(url(EZPAY_ENDPOINTS.issue), async ({ request }) => {
        captured = parsePostData(await request.text());
        return HttpResponse.json(ezSuccess({ InvoiceNumber: "BB00000099" }));
      }),
    );
    const res = await testProvider().raw(EZPAY_ENDPOINTS.issue.path, { Foo: "bar", N: 1 });
    expect(captured?.params).toMatchObject({ Foo: "bar", N: "1" });
    expect(res.result.InvoiceNumber).toBe("BB00000099");
  });
});
