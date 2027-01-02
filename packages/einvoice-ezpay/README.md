# @paid-tw/einvoice-ezpay

[![npm version](https://img.shields.io/npm/v/@paid-tw/einvoice-ezpay.svg)](https://www.npmjs.com/package/@paid-tw/einvoice-ezpay)
[![npm downloads](https://img.shields.io/npm/dm/@paid-tw/einvoice-ezpay.svg)](https://www.npmjs.com/package/@paid-tw/einvoice-ezpay)
[![types: TypeScript](https://img.shields.io/npm/types/@paid-tw/einvoice-ezpay.svg)](https://www.typescriptlang.org/)
[![license: MIT](https://img.shields.io/npm/l/@paid-tw/einvoice-ezpay.svg)](https://github.com/paid-tw/einvoice/blob/main/LICENSE)

[English](./README.en.md) ｜ **繁體中文**

[ezPay](https://www.ezpay.com.tw/)（簡單行動支付 / 藍新）用於
[`@paid-tw/einvoice`](https://www.npmjs.com/package/@paid-tw/einvoice) 的轉接器。
在 ezPay 電子發票 API 之上實作統一的 `InvoiceProvider` 介面。

```bash
pnpm add @paid-tw/einvoice @paid-tw/einvoice-ezpay
```

```ts
import { createEzpayProvider } from "@paid-tw/einvoice-ezpay";

const invoices = createEzpayProvider({
  merchantId: process.env.EZPAY_MERCHANT_ID!,
  hashKey: process.env.EZPAY_HASH_KEY!, // 32 chars
  hashIV: process.env.EZPAY_HASH_IV!, // 16 chars
  mode: "TEST", // cinv host; "PRODUCTION" → inv host
});

const result = await invoices.issue({ /* IssueInvoiceInput */ });
```

由於它與 Amego 轉接器實作相同的 `InvoiceProvider` 介面，切換供應商只需修改一行設定，
你的商業邏輯完全不需要更動。

## 與 Amego 的差異

| 項目 | ezPay |
| --- | --- |
| 驗證 | AES-256-CBC 加密的 `PostData_`（HashKey/HashIV），而非 MD5 簽章 |
| 補位 | PKCS7 補位至 **32 位元組** 的倍數（ezPay 慣例），小寫十六進位 |
| 主機 | 測試 `cinv.ezpay.com.tw`，正式 `inv.ezpay.com.tw`（由 `mode` 選擇） |
| 回應 | 純文字 JSON `{ Status, Message, Result }`（Result 為 JSON 字串） |
| 商品項目 | 以管線符號 `\|` 串接的 `ItemName`/`ItemCount`/`ItemUnit`/`ItemPrice`/`ItemAmt` |
| 驗證碼 | 回應的 `CheckCode` = 以 HashIV/HashKey 包夾 5 個排序欄位後的 SHA256 |

## 設定

| 選項 | 必填 | 說明 |
| --- | --- | --- |
| `merchantId` | ✅ | 商店代號 (`MerchantID_`) |
| `hashKey` | ✅ | 32 字元的 AES HashKey（僅限伺服器端） |
| `hashIV` | ✅ | 16 字元的 AES HashIV（僅限伺服器端） |
| `mode` | | `"TEST"`（預設，cinv）或 `"PRODUCTION"`（inv） |
| `respondType` | | `"JSON"`（預設）或 `"String"` |
| `validatePayload` | | 在本地端驗證開立的資料內容（預設 `true`） |
| `verifyCheckCode` | | 驗證開立系列、字軌與 `provider.search` 回應的 `CheckCode`（進階選項） |
| `debug` | | 選用的請求追蹤 logger（metadata：method/url/status/耗時/error，不含請求內容）。預設 `undefined` |

輸入會先經共用 schema 驗證，失敗丟出 `InvoiceError`（code `VALIDATION`）。ezPay 僅支援 TWD —— 非 TWD 的 `currency` 在送出前即被拒（`UNSUPPORTED`）。

### 品項金額：B2B 給未稅、B2C 給含稅

ezPay 手冊規定 `invoice_issue` 的 `ItemPrice`／`ItemAmt`：**B2B（有買方統編）填未稅金額，B2C 填含稅金額**。
`issue()` 與 `issuePending()` 都會把 `items[].unitPrice`／`items[].amount` **原樣送出，不會依 `priceMode` 換算**，
因此開立應稅發票時，請依買方類型自行填入對應金額：B2B 填未稅、B2C 填含稅（零稅率與免稅稅額為 0，兩者相同；`amount.salesAmount`／`taxAmount`／`totalAmount` 不受影響）。
實測 `cinv` 測試環境（2026-12-16）對不符手冊的品項金額**不會報錯**，而是直接原樣寫入 `ItemDetail` 與 `QRcodeL`，導致明細加總與 `Amt`（B2B）或 `TotalAmt`（B2C）不一致：

```ts
// B2B：1,050 元含稅 → 品項給未稅 1,000
await invoices.issue({
  // ...
  buyer: { ubn: "12345678", name: "範例股份有限公司" },
  items: [{ description: "服務費", quantity: 1, unitPrice: 1000, amount: 1000 }],
  amount: { salesAmount: 1000, taxAmount: 50, totalAmount: 1050 },
  priceMode: "TAX_EXCLUSIVE",
});
```

## 觸發開立 / 觸發折讓（兩階段，ezPay 特有）

除了即時開立之外，ezPay 還支援先保留發票／折讓，之後再觸發。這些功能無法對應到統一介面，
因此以 `EzpayProvider` 上的額外方法提供：

```ts
// Hold an invoice (Status=0) — stored on the platform, not yet issued.
const pending = await invoices.issuePending({ /* IssueInvoiceInput */ });

// Trigger it → real invoice number.
const issued = await invoices.triggerIssue({
  invoiceTransNo: pending.invoiceTransNo,
  orderId: pending.orderId,
  totalAmount: pending.totalAmount,
});

// Confirm / cancel a held allowance (opened with providerOptions: { status: "0" }).
await invoices.triggerAllowance({
  allowanceNumber,
  orderId,
  totalAmount,
  action: "CONFIRM", // or "CANCEL"
});
```

保留中（`Status=3`）的預約發票也可以用 `triggerIssue` 提前開立。已確認的折讓會在隔天上傳，
之後就無法再取消，若要作廢已上傳的折讓，請改用 `voidAllowance`。

尚未開立的發票（待觸發或預約中）用 `query()` 查詢時，`invoiceNumber` 為空字串、不含 `uploadStatus`。
統一模型沒有「待開立」狀態，所以 `status` 仍是 `ISSUED`，`invoiceDate` 則是查詢當下的時間；
請用 `invoiceNumber` 是否為空來判斷是否已開立。

## 載具驗證（手機條碼 / 愛心碼）

在開立前先檢查手機條碼載具或捐贈碼是否已於財政部登錄，
背後使用 ezPay 的 `/Api_inv_application/` 查詢：

```ts
await invoices.validateMobileBarcode("/ABC1234"); // → boolean (IsExist)
await invoices.validateLoveCode("8585"); // → boolean
```

格式會先在本地端檢查（手機條碼 `/` + 7 個 `[0-9A-Z.+-]`；愛心碼 3–7 位數字）。
宣告為 `CARRIER_VALIDATION` 能力。

### 錯誤提示（選用）

ezPay 的帳號／串接層錯誤（金鑰不符、尚未申請 API 串接、合約到期、可開立張數
用罄…）從原始訊息看不出「接下來該做什麼」，而這些恰好都需要商家自己到 ezPay
後台處理。`ezpayErrorHint()` 把這類錯誤碼翻成可直接顯示給商家的 zh-TW 行動
指引；不屬於此類的錯誤回傳 `undefined`，請退回顯示 `error.message`（ezPay 原文）：

```ts
import { ezpayErrorHint } from "@paid-tw/einvoice-ezpay";
import { isInvoiceError } from "@paid-tw/einvoice";

try {
  await invoices.issue(input);
} catch (e) {
  const hint = ezpayErrorHint(e); // 也接受 rawCode："KEY10002"
  showError(hint ?? (isInvoiceError(e) ? e.message : "開立失敗"));
}
```

涵蓋：`KEY10002`／`KEY10006`／`INV90005`／`KEY10007`（金鑰與串接設定）、
`INV10020`／`INV10021`（帳號狀態）、`INV90006`（可開立張數用罄）、字軌用罄
（ezPay 以通用的 `LIB10001` 回覆，SDK 依訊息正規化為 `NUMBER_EXHAUSTED`；此提示
需傳入 `InvoiceError` 才查得到）、`NOR10001`／`KEY10014`／`CBC10003`／`CBC10004`（暫時性錯誤）、
`LIB10014`（24 小時內重複作廢的頻率限制）。其中 `KEY10002`「解密失敗」最常見的
實際原因是把測試商店（cinv）的憑證打到正式主機（inv）——ezPay 測試與正式為
不同主機、不同商店註冊，提示會一併指出。

若要以程式分流（而非顯示），請改用 `InvoiceError` 上正規化的 `reason` 欄位
（如 `duplicate_order`／`void_blocked_by_allowance`／`retry_later`），或以 `ezpayErrorReason(rawCode)`
直接查表——不需要在呼叫端自行維護原始錯誤碼對照。

`retry_later` 目前對應 `LIB10009`（發票已開立但尚未上傳至財政部，無法作廢）：等 ezPay
上傳完成後，同一個作廢請求即可成功，呼叫端應排入稍後重試，而不是當成需要人工處理的衝突。

## 字軌管理（`provider.track`，ezPay 特有）

對應 ezPay《電子發票字軌管理技術串接手冊》(EZP_Track 1.0.0)：新增字軌、變更字軌狀態、
查詢字軌。這組 API 以**會員**（`CompanyID_`，會員編號）而非商店識別，因此需要額外設定：

| 選項 | 說明 |
| --- | --- |
| `companyId` | 會員編號（`CompanyID_`，例如 `C54352706`） |
| `companyHashKey` / `companyHashIV` | 會員 API 串接金鑰（會員管理／基本資料）。實測與商店金鑰**不同**（用商店金鑰會得到 `KEY10002`）；僅在兩者相同時可省略 |

```ts
const invoices = createEzpayProvider({ merchantId, hashKey, hashIV, companyId: "C54352706" });

// 新增字軌（年度為民國年；期別 1–6 = 一二月 … 十一十二月）
const track = await invoices.track.create({
  year: 115, term: 6, letters: "AB", startNumber: 0, endNumber: 49, // type 預設 "07" 一般稅額
});

// 暫停 / 啟用 / 停用（DISABLED 無法復原）
await invoices.track.setStatus({ managementNo: track.managementNo, year: 115, status: "PAUSED" });

// 查詢某期字軌（查無資料時回傳 []）
const tracks = await invoices.track.search({ year: 115, term: 6 });
// → [{ managementNo, letters, startNumber, endNumber, usedNumber, remaining, status, … }]
```

每筆回應的 `CheckCode` 都會驗證（注意字軌 API 的前綴是 `HashIv=`，小寫 v，與開立 API 不同）；
`verifyCheckCode: false` 可關閉。錯誤碼依手冊 §七 正規化：`LIB10004`／`LIB10016`（字軌已存在／範圍重疊）、
`SET10006`（狀態未變或已停用）→ `CONFLICT`；`MOD10003` 與任何訊息為「查無資料」者 → `NOT_FOUND`
（空的期別實際回 `INM10002`＋「查無資料」，`search` 會回傳 `[]`）；`INM10004`（參數格式錯誤，例如期別早於本期）→ `VALIDATION`。
手冊未列的 `Flag=3` 實測為用畢（剩餘 0 張），對應 `status: "EXHAUSTED"`；停用後 ezPay 回報的結束號碼會等於起始號碼。
ezPay 不會檢查字軌是否真為財政部配給本營業人的號碼，送出前請自行確認。

## 進階查詢（`provider.search`，ezPay 特有）

除了統一介面的 `query()`（對應 `invoice_search`）之外，還提供作廢發票、有效折讓、作廢折讓三支查詢端點：

```ts
// 1. 查詢作廢發票 (invoice_invalid_search)
const voidedInv = await invoices.search.voidedInvoice({
  invoiceNumber: "FF00001171",
  invoiceDate: "2026-12-16", // 或 Date 物件（依 Asia/Taipei 格式化）
});

// 2. 查詢折讓 (allowance_search，僅回傳有效折讓；已作廢者回 NOT_FOUND / INV20006)
await invoices.search.allowance({ allowanceNumber: "A261216025319565" }); // SearchType=0
await invoices.search.allowance({ invoiceNumber: "FF00001172", date: "2026-12-16" }); // SearchType=1 (發票日期)
await invoices.search.allowance({
  invoiceNumber: "FF00001172",
  date: "2026-12-16",
  dateType: "ALLOWANCE", // SearchType=2 (折讓日期)
});

// 3. 查詢作廢折讓 (allowance_invalid_search — 發票號碼與折讓單號兩者皆必填)
const voidedAl = await invoices.search.voidedAllowance({
  invoiceNumber: "FF00001172",
  allowanceNumber: "A261216025319565",
});
```

- `search.allowance` 只找得到已確認且有效的折讓；待確認（`status: "0"`）、已取消或已作廢者一律回
  `NOT_FOUND`。
- 以發票號碼查詢時可傳 `page`／`pageSize`（預設第 1 頁、每頁 50 筆）；超出最後一頁時 `allowances` 為空陣列。
- 三支查詢的回應都會驗證 `CheckCode`，並確認回傳的發票號碼、折讓單號就是所查詢的（不分大小寫）；不符或缺少 `CheckCode` 時拋出 `CHECKCODE_MISMATCH`，`verifyCheckCode: false` 可關閉。

## 瀏覽器表單 POST（僅建立而不送出）

對於瀏覽器直接 POST 至 ezPay 的流程——例如結果頁面由 ezPay 渲染的查詢（`DisplayFlag=1`）——
可在不實際發出請求的情況下，建立加密後的表單欄位：

```ts
// Generic: encrypt any params for a chosen endpoint.
const { MerchantID_, PostData_ } = invoices.buildPostData({ /* ... */ });

// Query-specific: pass providerOptions.displayFlag to hand the result page to ezPay.
const fields = invoices.buildQueryPostData({
  invoiceNumber: "BB00000001",
  providerOptions: { randomNum: "4253", displayFlag: "1" },
});
// POST { MerchantID_, PostData_ } as a form to the matching endpoint URL.
```

## 注意事項

- ezPay 查詢除了統一的 `invoiceNumber`/`orderId` 之外，還需要一個額外的鍵值：
  傳入 `providerOptions: { randomNum }`（SearchType 0）或 `{ totalAmt }`
  （SearchType 1）。
- 折讓 `allowance()` 要傳入**原發票開立時的** `orderId`：
  `providerOptions: { merchantOrderNo }`。ezPay 以「發票號碼＋原開立的 `MerchantOrderNo`」
  找出要折讓的發票；沒傳時會改送 `allowanceId`，兩者不同時 ezPay 回 `INV20006`
  （查無發票資料，SDK 歸為 `NOT_FOUND`）——看起來像發票不存在，實際是單號對不上。
- 即時生命週期測試會在設定 `EZPAY_LIVE=1` 並提供環境變數憑證的情況下，於測試環境執行：
  即時（issue → query → void）、折讓
  （issue → allowance → void）、觸發開立（issuePending → triggerIssue → void），
  以及觸發折讓（held allowance → cancel）。

## 授權

MIT
