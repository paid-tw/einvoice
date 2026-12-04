# 財政部 電子發票整合服務平台 — reverse-engineering reference (營業人 / btb411w)

Target: `https://www.einvoice.nat.gov.tw` (SPA) — the government e-invoice portal.
Goal: pull a business's own **進項/銷項發票** history from the source, for the
營業人 (business) account. Verified live against a 營業人 account (credentials from
a 1Password item, name supplied via `$NAT_OP_ITEM`).

## 0. Architecture

Three hosts:
- `www.einvoice.nat.gov.tw` — the Vue SPA (`/accounts/*` login, `/dashboard/*` app).
- `service-mc.einvoice.nat.gov.tw` — **auth** API (`/act/login/*`, `/sso/*` ORY-Hydra OAuth2).
- `service-m.einvoice.nat.gov.tw` — **data** API (`/btb/{invoice,report,settings}/api/*`).

⚠️ **Everything is behind Cloudflare bot protection.** A bare `fetch`/`curl` — even
with a valid Bearer token — gets a `403` + `Just a moment...` interstitial. Data calls
MUST go through a real browser context (Playwright `context.request` / `page.evaluate`)
that carries the `cf_clearance` cookie and a browser TLS fingerprint. So the NAT client
is **Playwright-based**, unlike the ezPay backend (pure fetch).

Auth token: after login, a **JWT lives in `sessionStorage["token"]`** (a `CU`/`LU`
2-char prefix + an RS256 JWT, ~1194 chars). Data calls send it verbatim as
`Authorization: Bearer <token>`. It is NOT a cookie and does NOT persist across browser
launches (sessionStorage) — so login + data must run in one browser session, or the
token be extracted and replayed via the same Cloudflare-cleared context.

## 1. Login (OAuth2 PKCE + image captcha)

Identity selector on the login page: 消費者 / **營業人·扣繳單位** / 專業代理人 / 受贈團體 /
政府機關·學校. The business form is `/accounts/login/b` (reached by clicking 營業人, not
by URL alone — a direct nav bounces back to the 消費者 `mw` tab).

Business form fields: `ban` (統一編號), `user_id` (帳號), `user_password` (密碼),
`captcha` (圖形驗證碼).

Flow (ORY-Hydra):
1. Hitting `/dashboard/...` unauth → `service-mc/act/login/api/proxy/login/b` →
   `sso/login/oauth2/auth?...&code_challenge=…&code_challenge_method=S256&login_type=b`
   → SPA login page at `/accounts/login?login_challenge=<X>`. The SPA holds the PKCE
   verifier; `<X>` is the login_challenge.
2. **Captcha:** `GET service-mc/act/login/api/act002i/captcha` →
   `{ "token": "L_CAPTCHA_<uuid>", "image": "<base64 PNG>" }`. Token-based (not
   session-only). The PNG is **transparent-bg + black digits — the glyph is in the
   ALPHA channel only** (RGB all 0); flatten over white before OCR. 5 digits, one
   strikethrough line. Refresh = re-GET the endpoint.
3. **Submit:** `POST service-mc/act/login/api/client/doLogin` (JSON):
   `{ loginType:"U", userType:"B", loginChallenge:<X>, ban, customId:<帳號>, password,
      captchaToken, captcha:<5 digits> }`
   → `200 { "redirectTo": "<sso/oauth2/auth?...&login_verifier=…>" }` on success. The SPA
   navigates at once, so the body is often unreadable by the time a listener gets it —
   treat any 2xx as accepted and confirm by the page leaving `/accounts/login`. A wrong
   captcha is `400` "Image verification code verification failed." (verified 2026-11-27).
4. **Complete OAuth:** navigate `redirectTo` → `consent/doConsent?consent_challenge=…`
   → `…&consent_verifier=…` → `code` → dashboard, and `sessionStorage.token` is set.

Automated end-to-end in `nat-session.ts` (`login()`; captcha solved by the OCR below).
Verified: logs in, extracts the JWT.

⚠️ **Failed password submits lock the account** ("此帳號將被鎖定15分鐘" — an earlier
version retried 8 times blindly and locked an account). `login()` reads each `doLogin`
response and retries **only** a captcha rejection (or a click that never submitted);
anything else — wrong credentials, a lock, an unrecognised message — stops at once with
a `NatLoginError` carrying the platform's message (`classifyDoLogin`). Never script a
login against an account whose credentials you have not just confirmed.

## 2. Captcha OCR (onnxruntime-web + jimp)

No `sharp`, no python — matches the BankTeller project's proven stack:
- Model: **ddddocr `common_old.onnx`** (13.6 MB) + `charset.json` (8210 classes, idx 0 = CTC blank).
- Preprocess (jimp): flatten RGBA over white (`L = 255 − alpha`), resize to **H=64**
  (W = round(w·64/h), **BILINEAR** — keeps thin "1" strokes), PIL-'L' luma
  `(299R+587G+114B)/1000`, floor, `/255` → tensor `[1,1,64,W]`.
- Run (onnxruntime-web wasm) → output `(T,1,8210)` → CTC greedy decode (argmax/timestep,
  drop repeats + blank) → `digitsOnly`.
- **Accuracy: 9/10** on a fresh sample. The one miss was a CTC collapse of adjacent
  repeated digits (`20037`→`2037`). Since answers are always **5 digits**, treat
  `length≠5` as a miss and refetch → effective accuracy ≫90%; login also just retries
  on rejection. Files: `ocr.ts`, `lib/captcha.ts`, `ocr-model/`.

## 3. 進項/銷項 query — btb411w (查詢與下載 › 發票查詢/列印/下載)

Screen `BTB411W`, three tabs: **線上查詢** (online, ≤200) / **非即時查詢** (offline/async) /
**新增** (create an offline job). SPA chunks: `btb411w-online`, `btb411w-online-detail`,
`btb411w-offline`, `btb411w-offline-add(-cb)`.

### 3.1 Online query ★ (verified 2026-11-27)

`GET service-m/btb/report/api/btb411w/invoice` with Bearer JWT. Param names below come
from the SPA's own generated API client (`btb411wQueryInvoice`), not from UI labels:

| param | meaning |
|-------|---------|
| `invoiceDateBegin` / `invoiceDateEnd` | **required**. The 2-month cap is the SPA's only: the server answered a 7-year range (verified 2026-12-02). Only the row limit binds. See the date note below |
| `companyBan` | **required**. 營業人統編 |
| `queryInvType` | 1 = 進項, 2 = 銷項, 0 = 進銷項 |
| `queryBusinessType` | 資料類型: 0 = 全部, 1 = 有買受人統編 (B2B), 2 = 無買受人統編 (B2C). ⚠️ see below |
| `invStatus` | 發票狀態 filter: 0 = 全部, 1 = 開立未確認, 2 = 開立已確認, 3 = 作廢未確認, 4 = 作廢已確認, 5 = 退回未確認, 6 = 退回已確認, 7 = 已註銷. Rows carry the same code as `extStatus` |
| `invType` | 發票類別 (`00` = 全部) |
| `invoiceNumberBegin` / `invoiceNumberEnd` | number range, same 字軌. **Not** `invoiceNumberStart/End` (the UI model's names: those make the query 204) |
| `sellerBan`, `buyerBan`, `senderBan`, `cellphoneBarcode` | optional filters |
| `modifyDateBegin` / `modifyDateEnd` | 最後異動日期 range, both or neither. See §3.1.1 |
| `page`, `size`, `sort` | Spring paging. **Default size is 20.** The SPA offers 10/20/50/100/200. `sort=processDate,asc` and `,desc` returned the same order (2026-12-02), so sort client-side |
| `showMessage` | `true` |

**Dates: send the true UTC instants of Taipei calendar days**, as the SPA's date picker
does (`Date#toISOString()`): 2024-07-10 is `2024-07-09T16:00:00.000Z` ..
`2024-07-10T15:59:59.999Z` (`iso()` in `nat-client.ts`). The server converts to Taipei and
keeps only the **date**, so one day is the finest window. ⚠️ `<date>T00:00:00Z` ..
`<date>T23:59:59Z` covers **two** days. A one-day query returned 48 rows of that day plus
33 of the next. A one-day CSV job held 625 + 454 invoices. A month's query picked up the
next month's 1st. (Verified 2026-11-27. The client used that wrong form until then, so
exports taken before it include each range's following day; see §3.3.)

**Response: a Spring page**: `{ content, empty, first, last, number, numberOfElements,
size, totalElements, totalPages }`. The default size is 20, so read every page. A client
that reads only `content` silently truncates at 20 rows. `queryInvoices` pages with
`size=200` and checks the row count against `totalElements`.

⚠️⚠️ **Hard limit: 200 rows per query, and an over-limit result looks like "no data".**
Both answer **HTTP 204 with an empty body**. Only the `x-inv-alert` header tells them
apart (`x-inv-params` is a URL-encoded JSON array):

| `x-inv-alert` | `x-inv-params` | meaning |
|---|---|---|
| `INV-SELECT-0001-S` | `[]` | 200, rows in the body |
| `INV-SELECT-0001-W` | `[]` | 204, no rows |
| `BTB-BTB411W-0017-W` | `["200","339"]` | 204, **339 rows, over the limit of 200** |

This one behaviour explains every "never answers" symptom seen earlier. 銷項 with
`queryBusinessType=0` looked dead, but it works on any day under 200 rows; busy days are
over the limit. Some B2C invoices were missing from per-type scans because those days'
B2C results were over the limit too. `parseApiResponse` returns `null` for no-data and
throws `NatOverLimitError(limit, total)` for over-limit. `queryInvoices` splits an
over-limit request in this order: 進銷項 → 進項 + 銷項, then 全部 → B2B + B2C, then the date
range in halves. A single day of one type that is still over 200 cannot be read online
and throws. Use `exportInvoices` (the 非即時 CSV job) for that. A month of B2B sales took
10 requests (1,340 rows). One busy day had 577 B2C invoices, which only the job can
return.

A **parameter error is `200 text/plain` "Parameter validation failed."**, not a 4xx. So a
non-JSON 2xx must throw with its first bytes.

**Number lookup** (`findInvoicesByNumber`): set `invoiceNumberBegin = invoiceNumberEnd =
<number>`. The date params stay required, and with true-UTC dates the window is strict.
⚠️ **Search the whole bimonthly filing period (期別), or wider, never just a few days.**
An issuing system's own date can lag MoF's `invoiceDate` by weeks. One invoice was
recorded locally as 2022-06-29, but MoF holds it as 2022-06-09, 20 days earlier. A ±10-day
window around the local date missed it; only a scan of the full period found it
(reported 2026-11-27). A number filter keeps every result tiny, so a full period costs one
request per month.

**Rows are plain JSON objects**, not tokens. Fields seen: `invoiceNumber`, `invoiceDate`
(`yyyymmdd`), `invoiceTime`, `businessType`, `sellerId`, `sellerName`, `buyerId`,
`buyerName`, `salesAmount`, `taxAmount`, `totalAmount` (numbers), `zeroTaxSalesAmount`,
`freeTaxSalesAmount`, `taxType`, `invType`, `extStatus`, … plus a `token`. The `token` is
an opaque handle that the PDF/detail endpoints take. `businessType` is `1` for B2B. B2C
rows come back as `5`, whether they are queried as `2` or `0`.

**B2C (二聯式) amounts are tax-inclusive and not split:** `salesAmount === totalAmount` and
`taxAmount === 0`. Example: a B2C invoice reads 3780 / 0 / 3780, while a B2B one reads
9600 / 480 / 10080. A caller that needs net and tax for B2C must derive them (5%:
`tax = total − round(total / 1.05)`).

**Counting without reading.** The over-limit answer carries the real total, so one request
counts any query: a 7-year 進項 range answered `["200","4929"]` in about a second
(`countInvoices`, verified 2026-12-02). Under the limit, read `totalElements` with `size=1`.

**Filters that work** (each matched a local recount of a 245-row set, 2026-12-02):
`invStatus`, `sellerBan`, `senderBan`, and the 最後異動日期 pair. `senderBan` is the
uploader, a value-added centre or the seller itself. `buyerBan` and `cellphoneBarcode` are
in the generated client but were not exercised.

### 3.1.1 最後異動日期 (modifyDate): the incremental-sync filter ★ (verified 2026-12-02)

Each row has `processDate`, shown in the UI as 最後異動時間. `modifyDateBegin`/`End` keep
the rows whose `processDate` falls in the range, at Taipei-day granularity, using the same
true-UTC instants as the invoice dates. A one-day filter returned exactly the rows whose
`processDate` was that day (9 of 245; another day 3 of 245).

- The invoice-date params stay required, but they can span years. So "everything touched
  on day D, whatever its invoice date" is one request: a 7-year window with a one-day
  filter. A one-month filter over that window returned an invoice dated the month before.
  An invoice-date window misses those rows.
- An upload sets `processDate`; a void or 註銷 moves it. On a voided row (`extStatus` 4)
  `processDate` is later than `status1Timestamp`. So a daily poll of "modified today and
  yesterday" sees new invoices and voids alike. Whether any other event moves it is not
  known.
- ⚠️ **Keep the range to a few days.** One day answers in under a second. A range of a
  month took 23-25 s, and three requests of one to three months died after 30 s as a bare
  `Failed to fetch` in the page (no CORS headers on the error, so the status is not
  readable). The cause is unconfirmed; it looks like a gateway timeout. `queryModifiedInvoices`
  asks one day per request.
- One bound alone is 204 `BTB-BTB411W-0025-W` (區間不完整), and begin after end is 204
  `BTB-BTB411W-0028-W`. Neither is "no data". With no invoice dates at all the answer is
  `200 text/plain` "Parameter validation failed.".
- Upload lag, measured on those 245 進項 rows as `processDate` minus the invoice's own
  date and time: median 50 minutes, 98% within 24 hours, slowest 6.7 days. The law allows
  7 days for B2B, so a sync must look back at least that far, or use this filter.

### 3.1.2 進項 vs 銷項 (queryInvType) & how to tell them apart

`queryInvType`: **`0` = 進銷項 (both, default)**, `1` = 進項 (we bought), `2` = 銷項 (we issued).
A combined (`0`) export uses the **exact same M/D format** — there is **no 進/銷 flag column**.
Distinguish by the statutory party 統編 vs your own `ban`:
- **進項**: `買方統一編號 == ban` (we're the buyer; `賣方統一編號` = the supplier).
- **銷項**: `賣方統一編號 == ban` (we're the seller; `買方統一編號` = the customer, `0000000000`
  for B2C consumers).

So existing data already tells them apart — no need to export separately. `exportInvoices`
tags each row with a computed `direction` ("進項"/"銷項"). A combined (`0`) export contains
both directions in the same M/D format; NAT aggregates *all* of the company's e-invoices
regardless of which value-added centre issued them (so invoices issued through one provider
still appear here alongside those from any other).

### 3.2 Download (online result actions)

Buttons on the result table map to SPA actions `btb411wReportCsv` / `btb411wReportXlsx` /
`btb411wReportPdf` / `btb411wApplyPdfReportJob`. All take the checked rows' `token`s as a
JSON array body (base `service-m/btb/report`, +Bearer):
- **下載CSV檔 / 下載Excel檔** — `POST /api/btb411w/report/{csv|xlsx}/{queryBan}/{count}/{queryInvType}`,
  up to **200** rows (from the generated client; not exercised).
- **下載PDF檔 / (A5) / 電子發票證明聯(5.7)** — §3.2.1.
- `btb411wUpdateBuyerRemark` updates 買受人註記 (≤20 at a time).

### 3.2.1 電子發票證明聯 PDF ★ (verified 2026-12-03)

`POST /api/btb411w/report/pdf/{reportType}/{queryBan}/{count}/{queryInvType}`, body
`["<row token>", …]`, `Accept: application/pdf` → the PDF, with
`content-disposition: attachment;filename=<ban>_{IN|OUT|ALL}_<timestamp>.pdf`.
`downloadInvoicePdf` wraps it.

- `reportType` is the layout: **`A4`**, **`A5`**, or **`A57`** (the 5.7 cm receipt strip,
  drawn on an A4 page). A4/A5 are the same form: 發票號碼, 日期, 格式 25, 買方 (名稱/統編/
  地址), line items (品名/數量/單價/金額/備註), 總備註, 銷售額合計, 營業稅 with the
  應稅/零稅率/免稅 tick, 總計, 總計新台幣(中文大寫), and the seller's 名稱/統編/地址 in the
  專用章 box. No barcode. A57 adds 期別, 開立時間, 隨機碼, the Code 39 barcode and both QR
  codes, under a 電子發票整合服務平台 heading: the platform draws them for 進項 too.
- One invoice per page, in one file (2 rows → 2 pages, 25 → 25). A voided invoice's copy
  reads `(作廢)` under the title.
- `count` must equal the number of tokens: `…/5/1` with one token answered
  `400 application/problem+json` 下載失敗 (`BTB-BTB000W-0053-E`).
- `queryInvType` (0/1/2) only picks the filename's `ALL`/`IN`/`OUT`: the same token gave the
  same page under all three (same size and text).
- ⚠️ **B2C has no 證明聯 here.** A row without a buyer 統編 (`businessType` 5, `buyerId`
  all zeros) answers **204** with `x-inv-alert: BTB-BTB411W-0018-W` and the refused
  invoice number in `x-inv-params` (B2C發票無法由平台下載證明聯). One such row fails the
  whole request. The SPA also refuses a row with no `status1TransactionId` but a
  `status3TransactionId` (作廢) or `status5TransactionId` (退回): 未開立直接作廢/退回,
  資訊不完整. Those two were not sent to the server. `proofUnavailableReason` has all three.
- The **10-row realtime cap is the SPA's**: 11 and 25 tokens each answered one PDF. The
  SPA sends 11-20 rows to the job below and disables the buttons past 20. The server's own
  ceiling was not looked for.
- PDFs are JasperReports 7.0.7 / OpenPDF output, about 90 KB for one invoice (fonts).
- **Job path**: `POST /api/btb411w/reportJob/apply/pdf/{reportType}/{count}/{targetCompId}/{queryInvType}`
  (⚠️ `count` comes **before** the 統編 here), same token-array body, bare `200`. List with
  `GET /api/btb411w/reportJob/pdf` (same query string as the xlsx list, §3.3), download with
  `POST /api/btb411w/download/2` + `{ token }`. A PDF job's decoded token differs from an
  xlsx job's: `jobType:"2"`, `reportType:"INV_A4_PDF_REPORT"`, `queryData` (a JSON string,
  one `{ invNo, invDate, sellerBan, buyerBan, extStatus, transactionId, … }` per invoice),
  `filePath` once done, and no `fileType`/`dataCount`/`sellbuyType`/query dates. An 11-row
  job read `status:"0"` right after the apply and `"2"` 5 s later, and its file had 11 pages.
- The 折讓 screen has the same pair (`/api/btb412w/report/pdf/…`,
  `/api/btb412w/reportJob/apply/pdf/…`), from the generated client; not exercised.

Other online-result actions:
- `btb411wQueryInvoiceDetail` → **`POST`** `/api/btb411w/invoice/detail?page=0&size=N` with body
  `{ "token": "<the row's token>" }` → `{ master, details, pages }` (verified 2026-12-02).
  `master` is the header (84 keys): the list row's fields plus 49 more, among them
  `randomNumber` (隨機碼), `sellerAddress`/`buyerAddress`, seller and buyer telephone,
  e-mail and 負責人, `taxRate`, `printMark`, `donateMark`, `currency`/`exchangeRate`/
  `originalCurrencyAmount`, `customsClearanceMark`, `zeroTaxRateReason`, `invalidReason`,
  `rejectReason`, and the `status3`-`status6` timestamps (keys read 2026-12-04, one invoice).
  `details` are the line items (`item`, `quantity`,
  `unitPrice`, `amount`, `sequenceNumber`, `unit`, `remark`,
  `relateNumber`, and `…2` variants of quantity/unitPrice/amount/unit); `pages` is the same items as a Spring page.
  Only single-page details have been seen. `queryInvoiceDetail` wraps it.
- `btb411wUpdateBuyerRemark` — update 買受人註記 (≤20/call).

### 3.3 Offline / async (非即時) — for > 200 rows ★

For a 期別 (2 months) or any range over 200, use the async job (UI: **新增** tab
`/offline/add`, results under **非即時查詢** `/offline`). All base `service-m/btb/report`,
+Bearer JWT, through the browser (Cloudflare). From the SPA api chunk (`index-93dd06f1.js`):

All three verified live (created a 進項 job → completed → downloaded the XLSX).
`{jobType}` = `1`.

| step | action | endpoint |
|------|--------|----------|
| **create job** | `btb411wApplyXlsxReportJob` | `POST /api/btb411w/reportJob/apply/xlsx` |
| **list jobs** | `btb411wQueryXlsxReportJob` | `GET  /api/btb411w/reportJob/xlsx` (PDF: `/reportJob/pdf`) |
| **download** | `btb411wDownloadReport` | `POST /api/btb411w/download/{jobType}` → XLSX blob |

**Create body** (verified; success is a **bare `200` with an empty body**) — note `companyBan` is an **array** and `queryType:"I"` is fixed
(invoice; the 依期別/年月/日期 UI mode just resolves to `invStartDate`/`invEndDate`):
```json
{ "invStartDate":"2026-08-01T00:00:00.000Z", "invEndDate":"2026-08-31T23:59:59.999Z",
  "companyBan":["12345678"], "queryInvType":"1", "invStatus":"0", "invType":"00",
  "fileType":"EXCEL", "queryType":"I" }
```
`fileType` = `EXCEL` | `CSV`; `queryInvType` 1 進項 / 2 銷項; optional `invNoStart/End`,
`sellerBan`/`buyerBan`, `lastProcessDateStart/End` (最後異動日期). **Range ≤ 2 months**.

**List** `GET /api/btb411w/reportJob/xlsx?queryApplyDateStart=<ISO>&queryApplyDateEnd=<ISO>&processStatus=A&showMessage=true&page=0&size=200`
→ a Spring page `{ content: [ { token } ], totalElements, … }`; 204 = no jobs. The apply
dates and the create body's `invStartDate`/`invEndDate` follow the same true-UTC
convention as §3.1. ⚠️ A job created with `<date>T00:00:00Z..T23:59:59Z` exports one extra
day. Monthly archives made before 2026-11-27 include the next month's 1st; `exportInvoices`
dedupes exact overlaps, but a standalone month file does not. Match a decoded job to its
request by instant (`jobStartsOn`), not by string prefix: `queryStartDate` reads
`2024-06-30T16:00:00Z` for July.
⚠️ **`processStatus` is required.** Without it the answer is `200 text/plain` "Parameter
validation failed." for every `size` (an earlier `listJobs` broke on exactly this). `A`
is all statuses, the SPA default. The 折讓 list (`btb412w`) has the same signature. Each `token` is a JWT whose `data` (base64 JSON) decodes to
the job: `{ jobType, applyDate, ban, queryStartDate, queryEndDate, sellbuyType(1 進項),
fileType, status, seqNo, filePath, dataCount, companyName, … }`. **`status:"2"` = 處理完成**
(filePath + dataCount populated). Jobs completed near-instantly here (the "每2小時執行一次"
notice is worst-case). List query is by **apply date**, not invoice date.

**Download** `POST /api/btb411w/download/{jobType}` with body **`{ "token": "<the job's list
token>" }`** → XLSX binary (filename `<ban>_IN_<ts>.xlsx`, `IN` = 進項). So: create → poll
`GET /reportJob/xlsx` until the decoded `status==="2"` → POST that job's `token` to download.
(The offline list only fetches on demand — job-create or an explicit 查詢 triggers the list
GET; not on bare tab open.)

### 3.4 Allowance online query (btb412w) (verified 2026-12-02)

`GET service-m/btb/report/api/btb412w/allowance`, same Bearer and date convention.
Required: `allowanceStartDate`, `allowanceEndDate`, `companyBan`. Optional:
`queryInvType` (1 進項 / 2 銷項 / 0), `queryBusinessType`, `extStatus` (the status filter
here; same codes as §3.1, where 1/2 read 折讓未確認/折讓已確認), `allowanceStartNumber`/
`EndNumber`, `invoiceStartNumber`/`EndNumber`, `sellerBan`, `buyerBan`, `senderBan`, paging.

- **One row per allowance line**, not per allowance: 415 rows held 412 distinct
  `allowanceNumber`s. `allowSequenceNumber` is the line; `amount`/`tax` are the line's,
  `allowanceTotal`/`allowanceTax` the whole allowance's. Each row names its
  `originalInvoiceNumber` and `originalInvoiceDate`.
- A 7-year range answered, and its 415 rows **paged normally** (200 + 200 + 15). The
  200-row refusal of the invoice screen did not occur. The message table still has
  `BTB-BTB412W-0017-W`, so `queryAllowances` halves the date range if it ever does.
- There is **no 最後異動日期 filter** on this screen. Rows do carry `processDate` and
  `extStatus`, so a sync re-reads a window and compares.
- Detail: `POST /api/btb412w/allowance/detail` with `{ token }` (from the generated
  client; not exercised).

## 4. Query mechanisms, by screen

Every path below is from the SPA's generated API client (`index-*.js`, 118 operations),
base `service-m/btb/report`. "Verified" means called live on the date given; the rest are
listed from the client only.

| screen | menu name | what it gives | key calls | state |
|---|---|---|---|---|
| btb411w | 發票查詢/列印/下載 | every 進項/銷項 invoice MoF holds, from any uploader | `GET /api/btb411w/invoice`, `POST …/invoice/detail`, 證明聯 PDF (§3.2.1), 非即時 jobs (§3.3) | verified 2026-12-03 |
| btb412w | 折讓單查詢/列印/下載 | 進項/銷項 allowances | `GET /api/btb412w/allowance`, `POST …/allowance/detail`, 非即時 jobs | list + jobs verified; detail not |
| btb413w | 媒體申報檔下載(非即時) | the VAT-return media file per 期別 | `GET /api/btb413w/emf-apply`, `POST …/emf-apply/create/{M,D,P}`, `…/download/{reportType}` | not exercised |
| btb416w | 漏上傳資料清冊 | invoices this company failed to upload (seller side) | `GET /api/btb416w/query`, `POST …/downloadReport/{reportType}` | query answered 204 no data, 2026-12-02 |
| btb419w | 未依限或未據實上傳明細 | late or inaccurate uploads (seller side) | `GET /api/btb419w/query`, `POST …/downloadReport/{reportType}` | query answered 204 no data, 2026-12-02 |
| btb407w / btb406w | 進項 / 銷項發票查詢與列印 | invoices sent through the platform's 交換 flow, by 寄送日期 | `GET /api/btb407w/queryInvoice` (`invDateStart/End`, `sendDateStart/End`, `sellerBan`, `invStatus` required), `GET …/queryDetail/{token}` | 407 answered 204 no data, 2026-12-02 |
| btb409w / btb408w | 進項 / 銷項折讓證明單查詢與列印 | the same for 交換 allowances | `POST /api/btb409w/findList`, `POST …/getDetailData/{token}` | not exercised |
| btb410w | 發票與折讓證明單明細下載 | detail export of 交換 documents | `POST /api/btb410w/mainCount`, `…/downloadCsv`, `…/downloadXls` | not exercised |
| btb414w / btb415w | 第7條第4款 … | zero-rate (bonded-area) signing documents | `GET /api/btb414w/sellerZerotaxApply`, `GET /api/btb415w/pagePfsInvMetaData` | not exercised |
| btb418w, 420w-422w | (not in this login's menu) | per-期別 result lists | `GET /api/btb4xxw/pageResult?period=&ban=` | not exercised |

The 交換 screens (406w-410w) were empty for an account whose suppliers all upload by
存證, which is the common case. btb411w is the one that sees everything.

The `com001i/statusCodes/{zh,en}` endpoints return the **message** table (the text behind
each `x-inv-alert` code), not the status enums. The enums live in the SPA's i18n bundle.

## 4.1 Other 營業人 endpoints seen

- `GET  btb/settings/api/btb002i/company/authorized` → `[{ ban, companyName, closed }]`
  (the 統編s this login may act for).
- `GET  btb/{settings,invoice,report}/api/com001i/statusCodes/{zh,en}` — code lookups.
- Left-nav 營業人功能選單 › 查詢與下載: 發票查詢/列印/下載 (btb411w), 折讓單查詢/列印/下載,
  媒體申報檔下載(非即時), 申報第7條第4款…查詢, 第7條第4款零稅率進/銷項發票, 漏上傳資料清冊,
  未依限或未據實上傳明細. (Other screens: btb401w/402w/403w/404w… = 發票/折讓 upload etc.)

## 5. The NAT client (`nat-client.ts`)

Playwright-based (Cloudflare): `login()` (OCR captcha, one session) → data calls via an
in-page `fetch` with the Bearer JWT. `queryInvoices` does the online query. It reads all
pages and splits around the 200-row limit, throwing when a single day is still over it.
`findInvoicesByNumber` looks up by number. `queryModifiedInvoices` is the incremental
path (§3.1.1), `countInvoices` counts in one request, `queryInvoiceDetail` reads one
invoice's lines, and `queryAllowances` is the online allowance list (§3.4).
`downloadInvoicePdf` fetches the 電子發票證明聯 PDF for rows of a query (§3.2.1), with
`createInvoicePdfJob`/`listPdfJobs` for the job path.
`exportInvoices` is the complete path: it runs
a 非即時 CSV job per month, polls, downloads and parses it. One month of 銷項 measured 15,459 invoices
in ~30 s (2026-11-27).

The M/D CSV has unquoted commas in free text. 買方名稱 is repaired on M rows. 品名 and
單一欄位備註 are repaired on D rows, where the platform also truncates 品名, so a split
piece can be empty. A row is repaired only when exactly one merge leaves the numeric
columns numeric; otherwise parsing throws rather than shift values.
