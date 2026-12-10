---
"@paid-tw/einvoice-amego": minor
---

- Map `4040153` to `CONFLICT` / `allowance_blocked_by_void`, `3050121` / `3050131` / `4040152` / `4040158` / `4050131` / `4050141` to `CONFLICT` / `retry_later`, `4040163` to `VALIDATION` (not `duplicate_allowance`), `4040146` to `past_deadline`, `3050113` to `VALIDATION`, and error code `11` to `credentials_invalid` + `amegoErrorHint`.
- Send `CancelReason` on `void()` with local ≤20 char validation (`amegoVoidPayloadSchema` / `assertValidVoidPayload`).
- Update `deriveStatus()` to recognize pending voids in `wait[]`, void/cancelled/returned `invoice_type`s, and ignore voided allowances (`D0501`/`G0501`/`B0501` or `cancel_date > 0`).
- Clear `timeOffsetCache` and retry once on error code `15` when `syncTime` is enabled.
- Update `allowance()` to honor `input.date` (Asia/Taipei `YYYYMMDD`, defaulting to Taipei today), auto-resolve buyer info and invoice `tax_type` when resolving the original invoice, and allocate per-line `Tax` via largest-remainder without negative or drifting sums.
- Add `isAmegoSandbox` and `summarizeAutoTrackRemaining` helpers plus multi-tenant SaaS guidance in READMEs.
