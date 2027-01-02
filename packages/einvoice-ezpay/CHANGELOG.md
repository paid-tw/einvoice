# @paid-tw/einvoice-ezpay

## 0.9.0

### Minor Changes

- 98c2e73: `provider.search` (`voidedInvoice`, `allowance`, `voidedAllowance`) now verifies the response's `CheckCode`, as described in ezPay's 折讓與作廢查詢手冊 1.0.1, and rejects with `rawCode: "CHECKCODE_MISMATCH"` when it is wrong or missing, or when the response is about another invoice or allowance than the one asked for. `verifyCheckCode: false` turns this off; test doubles for these endpoints need a valid `CheckCode` and matching numbers, or that option. The formula is exported as `makeSearchCheckCode`.

  The two allowance lookups reject an `AllowanceNo` longer than 20 characters before sending, matching ezPay's limit (it was 25). `IAI10004` with a 查無資料 message maps to `NOT_FOUND` instead of `VALIDATION`.

## 0.8.0

### Minor Changes

- 0f2568d: Add `InvoiceUploadStatus.TIMED_OUT` and report ezPay's `UploadStatus: "4"` (上傳逾時) as it, instead of leaving `uploadStatus` out. An exhaustive `switch` over `InvoiceUploadStatus` needs the new case.

  `query` on an ezPay invoice that has not been issued yet (held or scheduled) no longer reports `uploadStatus: "UPLOADED"` or an invalid `invoiceDate`. `uploadStatus` is omitted and `invoiceDate` is the time of the query; `invoiceNumber` is empty until the invoice is issued. `parseTaipeiDate` likewise returns the current time for `0000-00-00 00:00:00`.

### Patch Changes

- 2892c8f: Require `zod` 4.6.6 or later, which fixes memory exhaustion when validating a very large array of invalid items ([GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5)).
- Updated dependencies [0f2568d]
- Updated dependencies [2892c8f]
  - @paid-tw/einvoice@0.8.0

## 0.7.0

### Minor Changes

- e1e41fa: Add `provider.search` (`voidedInvoice`, `allowance`, `voidedAllowance`) wrapping ezPay's `invoice_invalid_search`, `allowance_search`, and `allowance_invalid_search` endpoints.
- ecf93ef: Add optional `uploadStatus` (`InvoiceUploadStatus`: `PENDING` | `UPLOADING` | `UPLOADED` | `FAILED`) to `QueryInvoiceResult` and populate it in ECPay, ezPay, and ezPay Cross-Border query responses.

### Patch Changes

- Updated dependencies [ecf93ef]
  - @paid-tw/einvoice@0.7.0

## 0.6.2

### Patch Changes

- edeac64: `issue()` now returns the `TotalAmt` ezPay sends back (it is part of the verified `CheckCode`) instead of echoing the requested total, matching `issuePending()` and `triggerIssue()`. Falls back to the requested total when the response omits it.
- 5dd8c55: `LIB10009` (發票已開立，但未上傳至財政部，無法作廢) now carries
  `reason: "retry_later"`. It was a bare `CONFLICT` with no `reason`, so callers
  that branch on `reason` could not tell it from a conflict that needs a person,
  even though the same void succeeds once ezPay has uploaded the invoice. The
  `code` stays `CONFLICT`.

## 0.6.1

### Patch Changes

- 4c0a1a2: `allowance()` now sends a non-negative per-line `ItemTaxAmt` that adds up to the
  input's `amount.taxAmount`. Each line used to be rounded on its own
  (`Math.round(amount * taxRate)`), which drifts from the summary on small or
  split amounts: a 10-TWD allowance (10 + 0) went out as `ItemAmt` 10 +
  `ItemTaxAmt` 1 against `TotalAmt` 10. It now uses largest-remainder (Hamilton)
  allocation weighted by taxable line amount so every line stays `>= 0` and sums
  to `amount.taxAmount`. A caller-supplied `providerOptions.extra.ItemTaxAmt` still
  overrides it.
- Updated dependencies [e99ff7d]
- Updated dependencies [811397c]
- Updated dependencies [d3f48e9]
  - @paid-tw/einvoice@0.6.0

## 0.6.0

### Minor Changes

- fb32854: Add the ezPay 字軌管理 API as `provider.track`: `create` (新增字軌), `setStatus` (暫停/啟用/停用), and `search` (字軌查詢). These endpoints are keyed by the platform member, so they need the new `companyId` config option (會員編號, `CompanyID_`), plus `companyHashKey`/`companyHashIV` when the member keys differ from the store's. Each returned range's CheckCode is verified (`HashIv` variant, per EZP_Track 附件二).

## 0.5.1

### Patch Changes

- c184346: Fix `query()` reporting a voided invoice as `ISSUED`. ezPay's `invoice_search`
  returns `InvoiceStatus: "2"` for a voided invoice (`"1"` = issued), but the
  adapter only treated `"0"` as voided, so `"2"` fell through to `ISSUED` (#13).
  `"2"` now maps to `VOIDED`; `"0"` (待開立 in the merchant backend, not a void) no
  longer does.
- a885812: Classify an exhausted 字軌 as `NUMBER_EXHAUSTED` instead of `VALIDATION` (#15).
  When a store has no invoice numbers left for the current period, ezPay answers
  with the generic data-error code `LIB10001` and the message
  `已無任何本期(N)字軌資料可使用，請確認。`; the adapter looked at the code alone
  and reported a recoverable condition as a permanent input error.

  - `mapEzpayError(code, message?)` takes the response message as an optional
    second argument and uses it to tell this case apart. Other `LIB10001`
    messages stay `VALIDATION`; calling it with the code alone behaves as before.
  - `ezpayErrorHint(error)` returns an "add 字軌 in the ezPay backend" hint for
    such an error. The raw-code form `ezpayErrorHint("LIB10001")` still returns
    `undefined`, since the code alone does not identify the case.

## 0.5.0

### Minor Changes

- d3cecf9: Add `InvoiceErrorReason` — a normalized, action-oriented semantic axis on
  `InvoiceError`, one level finer than `InvoiceErrorCode`. The codes are
  deliberately coarse (`CONFLICT` alone covers duplicate-order,
  void-blocked-by-allowance, already-voided and past-deadline — four situations
  a caller handles completely differently), which forced consumers to hand-roll
  per-provider raw-code tables. `reason` is that table, maintained once per
  adapter and `undefined` when unknown:

  - `@paid-tw/einvoice` — `InvoiceErrorReason` (13 values: `duplicate_order`,
    `void_blocked_by_allowance`, `already_voided`, `duplicate_allowance`,
    `past_deadline`, `carrier_not_registered`, `rate_limited`,
    `credentials_invalid`, `not_enrolled`, `contract_expired`, `ip_blocked`,
    `account_suspended`, `stale_timestamp`), the optional `reason` field on
    `InvoiceError` / `InvoiceErrorOptions`, and conditional `toJSON` inclusion.
  - `@paid-tw/einvoice-amego` — `amegoErrorReason(rawCode)`, wired into every
    thrown `InvoiceError`. Key mappings verified live (2026-07): `3040171`
    duplicate OrderId, `3050141` void blocked by allowance history (permanent,
    even after the allowance is voided), `3050131` repeat void, `3040132`
    unregistered carrier at issue time.
  - `@paid-tw/einvoice-ezpay` — `ezpayErrorReason(rawCode)` wired into both
    throw sites, plus `ezpayErrorHint()` (zh-TW merchant-actionable guidance,
    same convention as `amegoErrorHint`). Also reclassifies `LIB10014` (24-hour
    re-void rate limit, verified live on cinv) from the `VALIDATION`
    fallthrough to `PROVIDER` — it is transient, not a caller-input error.
    `@paid-tw/einvoice-ezpay-crossborder` inherits both via `ezpayRequest`.
  - `@paid-tw/einvoice-ecpay` — `ecpayErrorReason(rtnMsg)`, keyword-based like
    `mapEcpayError` (ECPay's `RtnCode` ranges are inconsistent; the message is
    the reliable signal).

### Patch Changes

- Updated dependencies [d3cecf9]
  - @paid-tw/einvoice@0.5.0

## 0.4.1

### Patch Changes

- Upgrade Zod from v3 to v4 (`^4.4.3`).

  Migrated all schemas to the v4 API: `z.record(key, value)` now takes explicit
  key/value schemas, `z.string().email()` → `z.email()`, `.passthrough()` →
  `z.looseObject(...)`, the `required_error` enum param → `error`, and the removed
  `SafeParseReturnType` type → `ZodSafeParseResult`. No behavioural or public-API
  changes — the unified model, validation messages, and error codes are unchanged.

- Updated dependencies
  - @paid-tw/einvoice@0.4.1

## 0.4.0

### Minor Changes

- Observability, error-guard robustness, and a higher-fidelity test double.

  - **Opt-in request tracing.** Set `debug` on any provider config to receive
    metadata-only trace events (`provider` / `method` / `url` / `status` /
    `durationMs` / `error`) for each HTTP call. Every adapter routes its fetch
    through the new core `tracedFetch`; it is a zero-overhead passthrough when
    `debug` is unset, and request/response bodies are never logged.
  - **`isInvoiceError` now checks a `Symbol.for` brand**, not `instanceof`, so it
    still narrows correctly when two copies of the package are loaded (dual
    ESM/CJS, transitive version skew).
  - **MockProvider fidelity.** Configurable `capabilities` (a non-TWD `currency` is
    rejected with `UNSUPPORTED` when `FOREIGN_CURRENCY` is omitted), a tighter state
    machine (`allowance` on a voided invoice → `CONFLICT`; `voidAllowance` checks
    the allowance exists → `NOT_FOUND`), validation via the shared `parseInput`, and
    `failNext(error)` to inject a one-shot failure for exercising error paths.

### Patch Changes

- Updated dependencies
  - @paid-tw/einvoice@0.4.0

## 0.3.2

### Patch Changes

- A wrong-length `HashKey` / `HashIV` now throws a clear error naming the field and the actual byte count, instead of an opaque Node `createCipheriv` error (ECPay AES-128 → 16/16 bytes, ezPay AES-256 → 32/16).
- Input validation now rejects with a normalized `InvoiceError` (code `VALIDATION`, with the provider name and the offending field/message) instead of leaking a raw `ZodError` — matching the contract that every operation rejects with an `InvoiceError`.
- Updated dependencies
  - @paid-tw/einvoice@0.3.2

## 0.3.1

### Patch Changes

- Fix CJS type resolution. Each package's `exports["."]` had a single `types`
  pointing at the ESM `index.d.ts`, so `require()` consumers resolved ESM-shaped
  declarations. Split the map into per-condition `import` / `require` blocks, each
  with its own `types` (`index.d.ts` for ESM, `index.d.cts` for CJS — both already
  emitted by tsup). No API or runtime change. Verified with publint + attw
  (node10 / node16 CJS / node16 ESM / bundler all green).
- Updated dependencies
  - @paid-tw/einvoice@0.3.1

## 0.3.0

### Minor Changes

- ee30cb1: Add a `FOREIGN_CURRENCY` capability for the `currency` + `exchangeRate`
  annotation. Amego declares it and maps the fields; ECPay and ezPay don't
  support a foreign-currency field, so they now reject a non-TWD `currency` with
  an `UNSUPPORTED` error instead of silently dropping it. The statutory amounts
  are still integer TWD. The top-level README gains a capability matrix.

### Patch Changes

- Updated dependencies [ee30cb1]
  - @paid-tw/einvoice@0.3.0

## 0.2.0

### Minor Changes

- 185e8b4: New adapter: ezPay (簡單行動支付 / 藍新). Implements the unified `InvoiceProvider`
  (issue/void/allowance/voidAllowance/query) over ezPay's AES-256-CBC-encrypted API
  — a second, structurally different provider (encryption + per-endpoint Version +
  plaintext-JSON responses) that validates the core abstraction holds. Includes the
  crypto core (PostData\_ encryption + CheckCode, asserted against the official
  vector), per-field validation, MSW tests covering success and error responses,
  and an env-gated live lifecycle test (verified end-to-end on the ezPay test env).

### Patch Changes

- Updated dependencies [9adf03f]
- Updated dependencies [aa2b551]
- Updated dependencies [3eb6b07]
- Updated dependencies [4fa0a22]
  - @paid-tw/einvoice@0.2.0
