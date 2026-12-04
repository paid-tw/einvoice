# nat

Headless client + reverse-engineering reference for the 財政部 電子發票整合服務平台
(`einvoice.nat.gov.tw`) 營業人 side — pull a business's own 進項/銷項 invoices and
折讓單 from the MoF source.

This is an internal repo tool, not a published package. Full path/param/format
reference: **[NAT-PLATFORM.md](./NAT-PLATFORM.md)**.

Pure JS/TS + bun. No `sharp`, no python at runtime. Captcha OCR =
**onnxruntime-web (wasm) + jimp** (ddddocr `common_old.onnx`).

## Setup

```bash
bun install
bun run node_modules/.bin/playwright install chromium   # browser transport (Cloudflare)
bash scripts/fetch_ocr_model.sh                          # fetch the OCR model (~13.6 MB, gitignored)
```

The model fetch is a one-time step that needs `python3` + `pip` (it pulls the model out
of the ddddocr PyPI package). Nothing at *runtime* uses python — only this setup step.

Run the offline tests with `bun run test`.

Credentials: either set `NAT_UBN`, `NAT_USER_ID`, and `NAT_PASSWORD`, or set
`NAT_OP_ITEM` to a 1Password item exposing the fields `統一編號`, `user_id`,
`user_password`. 1Password credentials are cached to `secrets.nat-*.json`
(gitignored, mode 0600). Nothing account-specific is baked into source.

## NatClient — the client

`nat-client.ts` exports `NatClient` (Playwright-based; data calls run in-page so they
carry Cloudflare's `cf_clearance` + the Bearer JWT — a bare fetch is 403'd).

```ts
const c = await NatClient.login();                 // automated OCR-captcha login
const [{ ban }] = await c.authorizedCompanies();
// online (即時) — range ≤ 2 months; splits around the 200-row limit, throws
// NatOverLimitError when one day of one type is still over it (then use exportInvoices):
const rows = await c.queryInvoices({ ban, from: "2026-08-01", to: "2026-08-31", invType: "1" });
// by number: search the whole bimonthly 期別 (or wider), not a few days around your own
// record's date, which can lag MoF's invoiceDate by weeks:
const [inv] = await c.findInvoicesByNumber({ ban, invoiceNumber: "AB12345678", from: "2026-07-01", to: "2026-08-31" });
// incremental: everything uploaded, voided or 註銷 on these days, whatever its invoice date:
const changed = await c.queryModifiedInvoices({ ban, modifiedFrom: "2026-12-01", modifiedTo: "2026-12-02", invType: "1" });
const voided = changed.filter(isVoided);           // extStatus 3/4; DOCUMENT_STATUS has the labels
// filters on any online query: status, sellerBan, buyerBan, senderBan, modifiedFrom/To
const total = await c.countInvoices({ ban, from: "2020-01-01", to: "2026-12-31", invType: "1" }); // one request
const { master, details } = await c.queryInvoiceDetail(changed[0]);  // header + line items
const pdf = await c.downloadInvoicePdf({ ban, rows: [changed[0]], layout: "A4" });  // 電子發票證明聯 (A4 | A5 | A57)
const allowances = await c.queryAllowances({ ban, from: "2026-10-01", to: "2026-11-30", invType: "1" });
// offline (非即時) — any size / a 期別:
await c.createReportJob({ ban, from: "2026-07-01", to: "2026-07-31", invType: "1", fileType: "EXCEL" });
const jobs = await c.listJobs();                   // decodes each job token (status "2" = done)
const done = jobs.find(j => j.status === "2" && Number(j.dataCount) > 0);
const xlsx = await c.downloadJob(done);            // Uint8Array (XLSX/CSV)
await c.close();
```

`invType`: `"0"` 進銷項 / `"1"` 進項 / `"2"` 銷項. Demo: `bun run nat-client.ts 2026-08`
(online 進項 count for the month).

Online rows are plain JSON (`invoiceNumber`, `invoiceDate` as `yyyymmdd`, `salesAmount`,
`taxAmount`, `totalAmount`, …). **B2C rows are tax-inclusive and unsplit**
(`salesAmount === totalAmount`, `taxAmount === 0`), so derive net and tax yourself.
The online query's 2-month range cap is the SPA's, not the server's; only the 200-row
limit binds. Each row's `processDate` is its 最後異動時間, and the `modifiedFrom`/`To` filter
selects on it, so a daily sync asks for "modified in the last few days" over a wide
invoice window instead of re-reading months. Keep that filter to a few days: a month-wide
one is slow and can time out. Allowance rows are one per allowance line and have no such
filter. An HTTP 204 is either "no rows" or "over the 200-row limit"; only the `x-inv-alert` header
tells which. `queryInvoicePage` returns `null` for no rows and throws `NatOverLimitError`
(which carries the real total) for over-limit. Dates go out as the true UTC instants of
Taipei days (`iso()`); `<date>T00:00:00Z` would silently cover the next day too. Login retries only captcha
misses. A credential or lock error stops at once with the platform's message
(`NatLoginError`), because repeated bad passwords lock the account for 15 minutes.

### 電子發票證明聯 PDF

`downloadInvoicePdf({ ban, rows, layout })` returns the platform's own 證明聯 for rows of
an online query: one PDF, one invoice per page. `layout` is `A4` (default), `A5`, or `A57`
(the 5.7 cm strip with barcode and QR codes). **Only invoices with a buyer 統編 have one**:
a B2C row fails the whole request with `NatProofUnavailableError`, so filter with
`proofUnavailableReason(row)` first. A voided invoice's copy is marked (作廢).

To file them with vouchers, export one PDF per invoice:

```bash
NAT_OP_ITEM='<your item>' bun run nat-export-proofs.ts 2026-11            # 進項, A4
INV_TYPE=2 LAYOUT=A5 bun run nat-export-proofs.ts 2026-09 2026-10         # 銷項, A5
```

It writes `out/nat-proofs/<統編>_<IN|OUT>_<layout>/<YYYY-MM>/<發票號碼>_<yyyymmdd>.pdf`
(`_void` appended for a voided invoice), mode 0600, one request per invoice, and skips
files already present, so a rerun resumes. About 90 KB per invoice.

### exportInvoices — high-level bulk export

`exportInvoices({ ban, from, to, invType })` returns unified `NatInvoice[]` for **any**
range/size: it splits into ≤1-month chunks, runs a 非即時 **CSV** job per chunk, polls
until done, downloads, and parses the 財政部 **M/D** CSV → one object per invoice (M row,
keyed by the Chinese column headers) with its line items in `items` (D rows). Each row is
tagged with a computed `direction` ("進項"/"銷項") derived from 買方/賣方統一編號 vs `ban`.

```ts
const invoices = await c.exportInvoices({ ban, from: "2024-01-01", to: "2025-12-31", invType: "1",
  onProgress: (ym, n) => console.log(ym, n) });
// invoices[0] = { 發票號碼, 發票日期, 賣方統一編號, 總計, 課稅別, …27 cols, items: [{品名,數量,單價,金額,…}] }
```

## Monthly history export (resumable)

Two CLIs write the government's native CSV, one file per month, and skip months already
downloaded so an interrupted run just resumes:

```bash
NAT_OP_ITEM='<your item>' bun run nat-export-history.ts    [fromYm] [toYm]   # 進+銷 invoices
NAT_OP_ITEM='<your item>' bun run nat-export-allowances.ts [fromYm] [toYm]   # 折讓單 (btb412w)
```

Defaults: `2020-02` → the current month (resolved in Asia/Taipei), output under
`./out/nat-history` and `./out/nat-allowances` (override with `OUTDIR`). Empty months in
**either** export are recorded with a `.empty` marker file so they aren't retried. Files
are written atomically with mode 0600, so an interrupted partial file is not mistaken for
a completed month. The current (still-open) month is always re-fetched on each run; only
closed months are treated as final. Downloaded CSVs contain PII — `out/` is gitignored;
handle per your own data-retention rules.

### Switching accounts

Set `NAT_OP_ITEM` to a different 1Password login (creds are cached per item). If a
company has more than one login under the same 統編, run bulk jobs on a secondary one to
spare the primary account — the login/job methods are identical across accounts.

## Auth / captcha

- Login: OAuth2 PKCE (ORY Hydra) + 5-digit image captcha. `nat-session.ts` `login()`
  automates it: click 營業人 tab → OCR the captcha (retry until accepted) → `doLogin` →
  complete consent → JWT lands in `sessionStorage["token"]`.
- Captcha PNG is transparent-bg + black digits (glyph in the **alpha** channel) → flatten
  over white before OCR. `ocr.ts` + `lib/captcha.ts` + `ocr-model/` (ddddocr). Accuracy
  ~9/10; a `length≠5` result is refetched → effective ≫90%.

## Files

| file | what |
|------|------|
| `nat-client.ts` | **NatClient** — login / online query / 證明聯 PDF / offline job create·list·download / `exportInvoices` + 折讓 variants + demo CLI |
| `nat-session.ts` | reusable `login()` → authenticated Playwright page + JWT (`natCreds()` reads 1Password) |
| `ocr.ts`, `lib/captcha.ts`, `ocr-model/` | captcha OCR (onnxruntime-web + jimp + ddddocr); `charset.json` vendored, model fetched |
| `nat-export-history.ts` | resumable monthly 進+銷 invoice CSV export |
| `nat-export-allowances.ts` | resumable monthly 折讓單 CSV export |
| `nat-export-proofs.ts` | resumable 電子發票證明聯 PDF export, one file per invoice |
| `scripts/fetch_ocr_model.sh` | download the ddddocr OCR model into `ocr-model/` (gitignored) |
| `NAT-PLATFORM.md` | full reference (hosts, auth, btb411w/btb412w API, limits, offline job flow) |

Cloudflare requires the browser transport — keep the `NatClient` session open for the
duration of the data work (the JWT lives in `sessionStorage`, not a cookie).
