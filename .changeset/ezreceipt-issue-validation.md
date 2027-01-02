---
"@paid-tw/einvoice-ezreceipt": minor
---

`issue` now checks its input with the shared schema before sending, like the other operations, and rejects with `VALIDATION`. This catches an invalid 統編, a `totalAmount` that is not `salesAmount` + `taxAmount`, and a donation combined with a carrier or a 統編, which used to be dropped without an error. `buyer.email` may still hold a member id, and `currency` is still passed through without an `exchangeRate`.
