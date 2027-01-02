# @paid-tw/einvoice-ezpay-crossborder

## 0.4.0

### Minor Changes

- ece9e25: `allowance` now checks its input before sending, as `issue` already did, and rejects with `VALIDATION`. Each line must be quantity × unitPrice, the lines must sum to `totalAmount`, and `totalAmount` must equal `salesAmount` + `taxAmount`. Decimal amounts without `providerOptions.currency` are rejected too: they were read as TWD and rounded, so a USD 21.30 allowance was sent as 21. `validatePayload: false` turns the amount checks off.

  The README notes that ezPay's test environment currently rejects every cross-border allowance with `LIB10006`.

## 0.3.2

### Patch Changes

- Updated dependencies [98c2e73]
  - @paid-tw/einvoice-ezpay@0.9.0

## 0.3.1

### Patch Changes

- 0f2568d: Add `InvoiceUploadStatus.TIMED_OUT` and report ezPay's `UploadStatus: "4"` (上傳逾時) as it, instead of leaving `uploadStatus` out. An exhaustive `switch` over `InvoiceUploadStatus` needs the new case.

  `query` on an ezPay invoice that has not been issued yet (held or scheduled) no longer reports `uploadStatus: "UPLOADED"` or an invalid `invoiceDate`. `uploadStatus` is omitted and `invoiceDate` is the time of the query; `invoiceNumber` is empty until the invoice is issued. `parseTaipeiDate` likewise returns the current time for `0000-00-00 00:00:00`.

- 2892c8f: Require `zod` 4.6.6 or later, which fixes memory exhaustion when validating a very large array of invalid items ([GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5)).
- Updated dependencies [0f2568d]
- Updated dependencies [2892c8f]
  - @paid-tw/einvoice@0.8.0
  - @paid-tw/einvoice-ezpay@0.8.0

## 0.3.0

### Minor Changes

- ecf93ef: Add optional `uploadStatus` (`InvoiceUploadStatus`: `PENDING` | `UPLOADING` | `UPLOADED` | `FAILED`) to `QueryInvoiceResult` and populate it in ECPay, ezPay, and ezPay Cross-Border query responses.

### Patch Changes

- Updated dependencies [e1e41fa]
- Updated dependencies [ecf93ef]
  - @paid-tw/einvoice-ezpay@0.7.0
  - @paid-tw/einvoice@0.7.0

## 0.2.6

### Patch Changes

- Updated dependencies [edeac64]
- Updated dependencies [5dd8c55]
  - @paid-tw/einvoice-ezpay@0.6.2

## 0.2.5

### Patch Changes

- Updated dependencies [e99ff7d]
- Updated dependencies [811397c]
- Updated dependencies [4c0a1a2]
- Updated dependencies [d3f48e9]
  - @paid-tw/einvoice@0.6.0
  - @paid-tw/einvoice-ezpay@0.6.1

## 0.2.4

### Patch Changes

- Updated dependencies [fb32854]
  - @paid-tw/einvoice-ezpay@0.6.0

## 0.2.3

### Patch Changes

- Updated dependencies [c184346]
- Updated dependencies [a885812]
  - @paid-tw/einvoice-ezpay@0.5.1

## 0.2.2

### Patch Changes

- Updated dependencies [d3cecf9]
  - @paid-tw/einvoice@0.5.0
  - @paid-tw/einvoice-ezpay@0.5.0

## 0.2.1

### Patch Changes

- Upgrade Zod from v3 to v4 (`^4.4.3`).

  Migrated all schemas to the v4 API: `z.record(key, value)` now takes explicit
  key/value schemas, `z.string().email()` → `z.email()`, `.passthrough()` →
  `z.looseObject(...)`, the `required_error` enum param → `error`, and the removed
  `SafeParseReturnType` type → `ZodSafeParseResult`. No behavioural or public-API
  changes — the unified model, validation messages, and error codes are unchanged.

- Updated dependencies
  - @paid-tw/einvoice@0.4.1
  - @paid-tw/einvoice-ezpay@0.4.1

## 0.2.0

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
  - @paid-tw/einvoice-ezpay@0.4.0

## 0.1.4

### Patch Changes

- Adopt the shared input schemas where they fit, so validation errors are normalized to `InvoiceError` (code `VALIDATION`) like the other adapters. ezReceipt wires `void` / `allowance` / `voidAllowance` / `query`; ezPay cross-border wires `void` / `voidAllowance` / `query`. `issue` (both) and crossborder `allowance` keep their provider-specific validators (ezReceipt accepts a member id via `buyer.email`; cross-border carries 2-decimal foreign-currency amounts).

## 0.1.3

### Patch Changes

- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @paid-tw/einvoice@0.3.2
  - @paid-tw/einvoice-ezpay@0.3.2

## 0.1.2

### Patch Changes

- Fix CJS type resolution. Each package's `exports["."]` had a single `types`
  pointing at the ESM `index.d.ts`, so `require()` consumers resolved ESM-shaped
  declarations. Split the map into per-condition `import` / `require` blocks, each
  with its own `types` (`index.d.ts` for ESM, `index.d.cts` for CJS — both already
  emitted by tsup). No API or runtime change. Verified with publint + attw
  (node10 / node16 CJS / node16 ESM / bundler all green).
- Updated dependencies
  - @paid-tw/einvoice@0.3.1
  - @paid-tw/einvoice-ezpay@0.3.1

## 0.1.1

### Patch Changes

- 535a7b3: Verify the response `CheckCode` on issued invoices (附件二). `issue` and
  `triggerIssue` now recompute the SHA-256 CheckCode over MerchantID /
  MerchantOrderNo / InvoiceTransNo / TotalAmt / RandomNum (reusing
  `@paid-tw/einvoice-ezpay`'s `makeCheckCode`) and throw a `PROVIDER` error on a
  mismatch, detecting a tampered or mis-routed reply. Controlled by the
  `verifyCheckCode` config option (default on). Verified live: the CheckCode
  matches real responses for TWD and every foreign currency (raw `TotalAmt`
  format, e.g. `"21.0000000"`, included).

## 0.1.0

### Minor Changes

- 9635d1c: New adapter: ezPay 境外電商 (cross-border e-commerce supplier). Implements the
  unified `InvoiceProvider` over ezPay's CES API — a separate service from the
  standard ezPay one, for foreign sellers issuing B2C e-invoices to Taiwan
  consumers. Foreign-currency-native (`FOREIGN_CURRENCY` capability: set
  `currency` + `exchangeRate`, amounts carry 2 decimals; the 20 currencies of
  附件三 are accepted, others return INV10002). B2C e-mail-carrier only, so 統編 /
  載具 / 捐贈 / 混合稅率 are rejected as `UNSUPPORTED`. Reuses the standard ezPay
  wire layer (AES-256-CBC, CheckCode) via `@paid-tw/einvoice-ezpay`. Verified live
  end-to-end on the ezPay cross-border test environment.

### Patch Changes

- Updated dependencies [ee30cb1]
  - @paid-tw/einvoice@0.3.0
  - @paid-tw/einvoice-ezpay@0.3.0
