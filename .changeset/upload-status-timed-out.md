---
"@paid-tw/einvoice": minor
"@paid-tw/einvoice-ezpay": minor
"@paid-tw/einvoice-ezpay-crossborder": patch
---

Add `InvoiceUploadStatus.TIMED_OUT` and report ezPay's `UploadStatus: "4"` (上傳逾時) as it, instead of leaving `uploadStatus` out. An exhaustive `switch` over `InvoiceUploadStatus` needs the new case.

`query` on an ezPay invoice that has not been issued yet (held or scheduled) no longer reports `uploadStatus: "UPLOADED"` or an invalid `invoiceDate`. `uploadStatus` is omitted and `invoiceDate` is the time of the query; `invoiceNumber` is empty until the invoice is issued. `parseTaipeiDate` likewise returns the current time for `0000-00-00 00:00:00`.
