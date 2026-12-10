---
"@paid-tw/einvoice": minor
---

Add `InvoiceErrorReason.ALLOWANCE_BLOCKED_BY_VOID` (`"allowance_blocked_by_void"`)
and `InvoiceErrorReason.RETRY_LATER` (`"retry_later"`), and emit
`allowance_blocked_by_void` from `MockProvider#allowance()` when crediting a
voided invoice.
