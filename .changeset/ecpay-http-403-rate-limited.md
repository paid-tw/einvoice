---
"@paid-tw/einvoice-ecpay": patch
---

HTTP 403 now carries `reason: "rate_limited"`. ECPay answers 403 when the API is called too fast and asks callers to wait 30 minutes; before this it surfaced as a bare "non-JSON response" `PROVIDER` error, so callers could not tell back-pressure from an outage. `code` stays `PROVIDER`.
