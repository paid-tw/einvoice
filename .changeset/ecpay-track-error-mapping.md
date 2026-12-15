---
"@paid-tw/einvoice-ecpay": patch
---

Map ECPay `5070350` (查無可使用字軌或發票號碼) and `5070364` (該商品/服務別查無可使用字軌或發票號碼) to `NUMBER_EXHAUSTED`, and `1200129` (查無字軌分類管理資料 / invalid `productServiceId`) to `VALIDATION` instead of `NOT_FOUND`.
