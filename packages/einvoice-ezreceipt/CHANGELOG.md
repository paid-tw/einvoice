# @paid-tw/einvoice-ezreceipt

## 0.4.0

### Minor Changes

- bc6a5a8: `issue` now checks its input with the shared schema before sending, like the other operations, and rejects with `VALIDATION`. This catches an invalid 統編, a `totalAmount` that is not `salesAmount` + `taxAmount`, and a donation combined with a carrier or a 統編, which used to be dropped without an error. `buyer.email` may still hold a member id, and `currency` is still passed through without an `exchangeRate`.

## 0.3.1

### Patch Changes

- 2892c8f: Require `zod` 4.6.6 or later, which fixes memory exhaustion when validating a very large array of invalid items ([GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5)).
- Updated dependencies [0f2568d]
- Updated dependencies [2892c8f]
  - @paid-tw/einvoice@0.8.0

## 0.3.0

### Minor Changes

- ec37b31: Fix results that disagreed with the live ezReceipt API (verified against `tryapi` in both output versions):

  - `allowance`: items are matched to invoice lines by description instead of by position, so crediting only the second line no longer credits the first. An item that matches no line, or several, now throws `VALIDATION`; pass `providerOptions.soiIDs` to pick the lines. **Review allowances that credited only some lines of an invoice with earlier versions.**
  - `allowance`: a partial credit now files the declared `amount.taxAmount`, split over the lines, instead of each invoice line's full tax. **The API accepted the wrong tax, so review partial allowances issued with earlier versions.**
  - `issue`: `randomCode` is now populated (it was always empty) and `invoiceDate` is the date on the invoice, not the time of the call.
  - `issue`: with no carrier, 統編 or donation, a paper 證明聯 (carrierType 10) is issued instead of throwing `VALIDATION`.
  - `query` / `allowance` / `voidAllowance` / lookups by number: support v1.1 (data model) output, the default for accounts opened after 2024-07-01.
  - `query`: `items[].unitPrice` is the unit price instead of the line total, and exchange invoices with a confirmed void or return report `VOIDED`.
  - Throttled requests (HTTP 429 / code `-40`) carry `reason: "rate_limited"`.
  - `listInvoices`: the `prop` value `"extID"`, which the API rejects, is corrected to `"buyerExtID"`.

## 0.2.5

### Patch Changes

- Updated dependencies [ecf93ef]
  - @paid-tw/einvoice@0.7.0

## 0.2.4

### Patch Changes

- Updated dependencies [e99ff7d]
- Updated dependencies [811397c]
- Updated dependencies [d3f48e9]
  - @paid-tw/einvoice@0.6.0

## 0.2.3

### Patch Changes

- fb5ddc2: Add `EzreceiptProvider.listAllInvoices()` — fetches page 1 to learn the total `entries`, then follows pagination to concatenate every raw row. The ergonomic path for reconciliation/export, since the single-page `listInvoices` caps at `pageSize`.

## 0.2.2

### Patch Changes

- Updated dependencies [d3cecf9]
  - @paid-tw/einvoice@0.5.0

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

## 0.1.4

### Patch Changes

- Adopt the shared input schemas where they fit, so validation errors are normalized to `InvoiceError` (code `VALIDATION`) like the other adapters. ezReceipt wires `void` / `allowance` / `voidAllowance` / `query`; ezPay cross-border wires `void` / `voidAllowance` / `query`. `issue` (both) and crossborder `allowance` keep their provider-specific validators (ezReceipt accepts a member id via `buyer.email`; cross-border carries 2-decimal foreign-currency amounts).

## 0.1.3

### Patch Changes

- Updated dependencies
  - @paid-tw/einvoice@0.3.2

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

## 0.1.1

### Patch Changes

- ea54dbd: Fix the `.d.ts` build: `resolveInvID` now takes `providerOptions` as an optional
  parameter, so the internal one-argument call in `printInvoice` type-checks. The
  0.1.0 runtime was correct, but its generated type declarations were stale (the
  declaration build had been failing silently). No API change.

## 0.1.0

### Minor Changes

- 4f016d8: New adapter: ezReceipt 易發票 (COIMOTION API). Implements the unified
  `InvoiceProvider` over an order-centric REST + JSON API with token
  authentication — distinct from the encrypted form-post providers. The client
  logs in lazily (`sha1(sha1(accName)+password)`), caches the access token, and
  re-logs in transparently on `-3 Invalid token`. `issue` maps to the all-in-one
  `eInvoice/invoice/issue` (order created implicitly from `prodList`); void /
  query / allowance / voidAllowance key off the internal invID/awID (resolved from
  the invoice number, or via `providerOptions`). Supports B2B (issueTo 統編), mixed
  per-item tax, and member / 手機條碼 / donation carriers. Verified live end-to-end
  on the test environment; 100% line coverage with MSW + an env-gated live suite.
