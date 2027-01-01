# @paid-tw/einvoice-ecpay

## 0.6.1

### Patch Changes

- 5af68b8: `query` reports `uploadStatus: "UPLOADED"` only when `IIS_Turnkey_Status` is `C`. An empty or undocumented value with `IIS_Upload_Status: "1"` now leaves `uploadStatus` out instead of counting as a confirmed upload.
- 2892c8f: Require `zod` 4.6.6 or later, which fixes memory exhaustion when validating a very large array of invalid items ([GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5)).
- Updated dependencies [0f2568d]
- Updated dependencies [2892c8f]
  - @paid-tw/einvoice@0.8.0

## 0.6.0

### Minor Changes

- 864f671: Add opt-in `providerOptions.taxAmount` to forward `TaxAmount` on ECPay `Issue`, and document live-verified `vat=0` item-amount and `allowance()` tax-split behavior.
- ecf93ef: Add optional `uploadStatus` (`InvoiceUploadStatus`: `PENDING` | `UPLOADING` | `UPLOADED` | `FAILED`) to `QueryInvoiceResult` and populate it in ECPay, ezPay, and ezPay Cross-Border query responses.

### Patch Changes

- f553705: Map ECPay `5070350` (查無可使用字軌或發票號碼) and `5070364` (該商品/服務別查無可使用字軌或發票號碼) to `NUMBER_EXHAUSTED`, and `1200129` (查無字軌分類管理資料 / invalid `productServiceId`) to `VALIDATION` instead of `NOT_FOUND`.
- Updated dependencies [ecf93ef]
  - @paid-tw/einvoice@0.7.0

## 0.5.4

### Patch Changes

- 51de229: HTTP 403 now carries `reason: "rate_limited"`. ECPay answers 403 when the API is called too fast and asks callers to wait 30 minutes; before this it surfaced as a bare "non-JSON response" `PROVIDER` error, so callers could not tell back-pressure from an outage. `code` stays `PROVIDER`.

## 0.5.3

### Patch Changes

- Updated dependencies [e99ff7d]
- Updated dependencies [811397c]
- Updated dependencies [d3f48e9]
  - @paid-tw/einvoice@0.6.0

## 0.5.2

### Patch Changes

- b800f38: Classify ECPay transport-layer (`TransCode`) errors instead of lumping every
  `TransCode ≠ 1` into `PROVIDER`. A wrong HashKey/HashIV never reaches the
  business layer — the envelope returns `TransCode 110` ("The parameter [Data]
  decrypt fail.", HTTP 500, live-verified on stage 2026-08-15) — so a credentials
  mistake used to surface as a provider outage. Now:

  - `110` decrypt fail → `AUTH` / `credentials_invalid`
  - `115` B2C/B2B 功能尚未開通 (unknown or un-enrolled merchant) → `AUTH` / `not_enrolled`
  - `104` timestamp over 10 minutes → `AUTH` / `stale_timestamp`
  - any other `TransCode ≠ 1` → `PROVIDER` (unchanged)

  Adds `mapEcpayTransportError` to the public exports, cross-language
  `fixtures/ecpay/transport-errors.json`, live regressions, and errors.json cases
  for the live 重覆-variant wordings (5070357 / 5070453). Also documents that
  `RqHeader.Revision` is live-verified optional (the SDK omits it, per current
  behaviour).

## 0.5.1

### Patch Changes

- 8c2de44: Fix ECPay error mapping for three live-verified codes and add a named `productServiceId` option (issue #3).

  - `5070450` (該發票已被折讓過，無法直接作廢) now maps to `reason: void_blocked_by_allowance` instead of the wrong `already_voided`. The real `RtnMsg` contains both 折讓 and 作廢, and the old keyword match read the trailing 作廢 — a data-integrity bug that could mark a still-valid, allowance-bearing invoice as voided and skip the refund allowance.
  - `5070357` (自訂編號重覆 — note 覆, not 複) now maps to `CONFLICT` / `duplicate_order` instead of a terminal `VALIDATION`, so an ambiguous-timeout resend can be reclaimed by `RelateNumber` (aligns with Amego/ezPay).
  - `5070453` (該發票已被作廢過) now maps to `CONFLICT` / `already_voided` instead of `VALIDATION`.

  These stable codes are pinned in a `RtnCode` table (code-first, keyword fallback), and the keyword fallback is hardened: void-blocked is matched before already-voided, and 覆/複 variants are handled. Also adds `providerOptions.productServiceId` (ECPay `ProductServiceID`) — required by the public sandbox, otherwise every issue returns `5070350`.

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

- d8d2bd0: New adapter: ECPay 綠界 (B2C 電子發票 2.0). Implements the unified
  `InvoiceProvider` (issue/void/allowance/voidAllowance/query) over ECPay's
  AES-128-CBC JSON API — a third provider with yet another wire format
  (`JSON → PHP urlencode → AES-128 → Base64` Data field inside a TransCode/RtnCode
  envelope, Items as a JSON array, no CheckMacValue). Adds the 延遲/觸發開立
  two-phase (DelayIssue → TriggerIssue) and 手機條碼/愛心碼 carrier validation
  (CARRIER_VALIDATION capability), per-field issue validation with the business
  rules confirmed live (amount sum, paper vs carrier, donation), keyword-based
  RtnCode error mapping, the public `ECPAY_SANDBOX` credentials, MSW tests covering
  success and error paths, and an env-gated live suite verified end-to-end on the
  ECPay stage environment. 100% statement/function/line coverage.

### Patch Changes

- Updated dependencies [9adf03f]
- Updated dependencies [aa2b551]
- Updated dependencies [3eb6b07]
- Updated dependencies [4fa0a22]
  - @paid-tw/einvoice@0.2.0
