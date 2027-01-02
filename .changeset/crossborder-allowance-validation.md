---
"@paid-tw/einvoice-ezpay-crossborder": minor
---

`allowance` now checks its input before sending, as `issue` already did, and rejects with `VALIDATION`. Each line must be quantity × unitPrice, the lines must sum to `totalAmount`, and `totalAmount` must equal `salesAmount` + `taxAmount`. Decimal amounts without `providerOptions.currency` are rejected too: they were read as TWD and rounded, so a USD 21.30 allowance was sent as 21. `validatePayload: false` turns the amount checks off.

The README notes that ezPay's test environment currently rejects every cross-border allowance with `LIB10006`.
