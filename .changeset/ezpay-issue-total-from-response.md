---
"@paid-tw/einvoice-ezpay": patch
---

`issue()` now returns the `TotalAmt` ezPay sends back (it is part of the verified `CheckCode`) instead of echoing the requested total, matching `issuePending()` and `triggerIssue()`. Falls back to the requested total when the response omits it.
