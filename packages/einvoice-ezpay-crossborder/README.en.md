# @paid-tw/einvoice-ezpay-crossborder

[![npm version](https://img.shields.io/npm/v/@paid-tw/einvoice-ezpay-crossborder.svg)](https://www.npmjs.com/package/@paid-tw/einvoice-ezpay-crossborder)
[![npm downloads](https://img.shields.io/npm/dm/@paid-tw/einvoice-ezpay-crossborder.svg)](https://www.npmjs.com/package/@paid-tw/einvoice-ezpay-crossborder)
[![types: TypeScript](https://img.shields.io/npm/types/@paid-tw/einvoice-ezpay-crossborder.svg)](https://www.typescriptlang.org/)
[![license: MIT](https://img.shields.io/npm/l/@paid-tw/einvoice-ezpay-crossborder.svg)](https://github.com/paid-tw/einvoice/blob/main/LICENSE)

**English** ｜ [繁體中文](./README.md)

[ezPay cross-border (境外電商)](https://www.ezpay.com.tw/) (cross-border e-commerce supplier)
adapter for [`@paid-tw/einvoice`](https://www.npmjs.com/package/@paid-tw/einvoice).
This is a **separate ezPay service** from the standard one — a distinct API for
foreign sellers issuing B2C e-invoices to Taiwan consumers, with native
foreign-currency support.

```bash
pnpm add @paid-tw/einvoice @paid-tw/einvoice-ezpay-crossborder
```

```ts
import { createEzpayCrossBorderProvider } from "@paid-tw/einvoice-ezpay-crossborder";

const invoices = createEzpayCrossBorderProvider({
  merchantId: process.env.EZPAY_MERCHANT_ID!, // a cross-border (境外電商) type merchant
  hashKey: process.env.EZPAY_HASH_KEY!, // 32 chars
  hashIV: process.env.EZPAY_HASH_IV!, // 16 chars
  mode: "TEST", // cinv host; "PRODUCTION" → inv host
});
```

> Needs a **cross-border (境外電商) merchant**. A standard ezPay merchant returns
> `INV10023 企業類型不符` (merchant-type mismatch). For the standard service use
> [`@paid-tw/einvoice-ezpay`](https://www.npmjs.com/package/@paid-tw/einvoice-ezpay).

> ⚠️ **Known issue (tested 2027-01-02): allowances cannot be issued on the test
> environment.** `allowance()` always fails with `VALIDATION` (`rawCode: "LIB10006"`,
> `折讓金額格式錯誤`, "invalid allowance amount format"). Your amounts are not the cause:
> changing the amount, decimals, tax or currency makes no difference, and the same fields
> worked on 2026-06-17. It looks like a fault on ezPay's side, which ezPay has not
> confirmed yet, and there is no known workaround. Production is untested, so check it
> before relying on allowances. Issue, query, void and two-phase issue are not affected.

## Foreign currency

Set `currency` (ISO 4217) + `exchangeRate`; the amounts then carry 2 decimals.
With `currency: "TWD"` (the default) the amounts stay integer.

```ts
// USD invoice — decimal amounts
await invoices.issue({
  orderId: "ORDER_1",
  buyer: { name: "Buyer", email: "buyer@example.com" }, // e-mail carrier
  items: [{ description: "Service", quantity: 1, unitPrice: 21.30, amount: 21.30 }],
  amount: { salesAmount: 20.30, taxAmount: 1.00, totalAmount: 21.30 },
  taxType: "TAXABLE",
  priceMode: "TAX_INCLUSIVE",
  currency: "USD",
  exchangeRate: 31.5,
});
```

`EZPAY_CB_CURRENCIES` exports the 20 currency codes the API accepts (appendix 3).
Verified live: every currency in the list issues successfully (including the
zero-decimal currencies JPY/KRW/VND/IDR, which are still sent with 2 decimals);
currencies outside the list are rejected by ezPay with
`INV10002 欄位資料格式錯誤-Currency` (mapped to `VALIDATION`).

## How it works (verified live on the test env)

| Aspect | Detail |
| --- | --- |
| Wire format | Same as standard ezPay: form `MerchantID_` + AES-256-CBC `PostData_`, `Status`/`Result` envelope, SHA-256 `CheckCode` — reused from `@paid-tw/einvoice-ezpay`. |
| Endpoints | `crossBorderInvoiceIssue` / `crossBorderAllowanceIssue` / `crossBorderInvoiceSearch` are cross-border-specific; trigger / void / allowance-touch / allowance-invalid are shared. |
| Amounts | `currency = TWD` → integers; foreign → 2 decimals (the API returns up to 7 decimals on read). |
| Buyer | B2C, **e-mail carrier only** — `buyer.email` is required. |

## Operations

```ts
// Two-phase: stage (Status 0=trigger / 3=schedule) then issue.
const pend = await invoices.issuePending(input);                 // or { mode: "SCHEDULE", createStatusTime: "2026-12-25" }
await invoices.triggerIssue({ invoiceTransNo: pend.invoiceTransNo, orderId: pend.orderId, totalAmount: 105 });

// Void.
await invoices.void({ invoiceNumber: "CC00000014", reason: "Customer canceled" });

// Allowance — defaults to pending (Status=0); confirm/cancel later, or confirm now.
// (Currently fails on the test environment, see the known issue above.)
const al = await invoices.allowance({
  invoiceNumber: "CC00000014",
  allowanceId: "ORDER_1",
  items: [{ description: "Item", quantity: 1, unitPrice: 105, amount: 105 }],
  amount: { salesAmount: 100, taxAmount: 5, totalAmount: 105 },
  providerOptions: { currency: "TWD", buyerEmail: "buyer@example.com", merchantOrderNo: "ORDER_1", confirm: true },
});
await invoices.confirmAllowance({ allowanceNumber: al.allowanceNumber, orderId: "ORDER_1", totalAmount: 105 });
await invoices.cancelAllowance({ allowanceNumber: al.allowanceNumber, orderId: "ORDER_1", totalAmount: 105 });
await invoices.voidAllowance({ invoiceNumber: "CC00000014", allowanceNumber: al.allowanceNumber });

// Query: by invoiceNumber (+ randomCode) or by orderId (+ totalAmount).
await invoices.query({ invoiceNumber: "CC00000014", providerOptions: { randomCode: "0446" } });
await invoices.query({ orderId: "ORDER_1", providerOptions: { totalAmount: 105, currency: "TWD" } });
```

For an invoice that has not been issued yet (held or scheduled), `query()` returns an
empty `invoiceNumber` and no `uploadStatus`. The unified model has no pending status, so
`status` is still `ISSUED` and `invoiceDate` is the time of the query. Check for an empty
`invoiceNumber` to tell whether it has been issued.

## Capabilities

`ISSUE` · `VOID` · `ALLOWANCE` · `VOID_ALLOWANCE` · `QUERY` · `QUERY_BY_ORDER_ID`
· `SCHEDULED_ISSUE` · `FOREIGN_CURRENCY`.

Cross-border is B2C-only, so it does **not** declare `B2B`, `MIXED_TAX` or
`CARRIER_VALIDATION` — passing a `buyer.ubn`, `carrier`, `donation` or mixed
per-item tax types throws `UNSUPPORTED`.

## Config

| Option | Required | Description |
| --- | --- | --- |
| `merchantId` | ✅ | cross-border (境外電商) merchant id |
| `hashKey` | ✅ | 32-char AES HashKey (server-side only) |
| `hashIV` | ✅ | 16-char AES HashIV (server-side only) |
| `mode` | | `"TEST"` (default, cinv) or `"PRODUCTION"` (inv) |
| `validatePayload` | | validate the issue and allowance payloads locally (default `true`) |
| `debug` | | optional request-tracing logger (metadata only: method / url / status / duration / error; no bodies) (default `undefined`) |

`issue` / `allowance` use a custom validator (foreign-currency 2-decimal amounts),
while `void` / `voidAllowance` / `query` use the shared schema; failures throw
`InvoiceError` (code `VALIDATION`, or `UNSUPPORTED` for capability limits).

An allowance on a foreign-currency invoice needs `providerOptions.currency`. Without it
the amounts are read as TWD, and decimals throw `VALIDATION`.

Live tests run with `EZPAY_CB_LIVE=1` against a cross-border (境外電商) test merchant.

## License

MIT
