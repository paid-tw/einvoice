---
"@paid-tw/einvoice-ezpay": patch
---

`LIB10009` (發票已開立，但未上傳至財政部，無法作廢) now carries
`reason: "retry_later"`. It was a bare `CONFLICT` with no `reason`, so callers
that branch on `reason` could not tell it from a conflict that needs a person,
even though the same void succeeds once ezPay has uploaded the invoice. The
`code` stays `CONFLICT`.
