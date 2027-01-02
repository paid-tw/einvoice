---
"@paid-tw/einvoice-ezpay": minor
---

`provider.search` (`voidedInvoice`, `allowance`, `voidedAllowance`) now verifies the response's `CheckCode`, as described in ezPay's 折讓與作廢查詢手冊 1.0.1, and rejects with `rawCode: "CHECKCODE_MISMATCH"` when it is wrong or missing, or when the response is about another invoice or allowance than the one asked for. `verifyCheckCode: false` turns this off; test doubles for these endpoints need a valid `CheckCode` and matching numbers, or that option. The formula is exported as `makeSearchCheckCode`.

The two allowance lookups reject an `AllowanceNo` longer than 20 characters before sending, matching ezPay's limit (it was 25). `IAI10004` with a 查無資料 message maps to `NOT_FOUND` instead of `VALIDATION`.
