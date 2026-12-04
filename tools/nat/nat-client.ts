// NatClient — drive the 財政部 電子發票整合服務平台 營業人 (business) side headlessly.
// Login is automated (ONNX captcha OCR); data calls run inside the browser page
// (page.evaluate fetch) so they carry Cloudflare's cf_clearance + the Bearer JWT
// from sessionStorage — a bare fetch/curl is 403'd by Cloudflare.
import type { Browser, BrowserContext, Page } from "playwright";
import { login } from "./nat-session.ts";

const API = "https://service-m.einvoice.nat.gov.tw/btb/report";

export type InvType = "0" | "1" | "2"; // 0 = 進銷項 (both), 1 = 進項 (input), 2 = 銷項 (output)
export type FileType = "EXCEL" | "CSV";
/** 電子發票證明聯 layout: A4, A5, or `A57`, the 5.7 cm receipt strip with barcode and QR codes (drawn on an A4 page). */
export type ProofLayout = "A4" | "A5" | "A57";

/** A decoded 非即時 job (from a list token's nested base64 `data`). */
export interface ReportJob {
  token: string; // the list token — pass to downloadJob()
  jobType: string;
  status: string; // "2" = 處理完成
  seqNo: number;
  fileType: string;
  dataCount: string;
  filePath: string;
  applyDate: string;
  queryStartDate: string;
  queryEndDate: string;
  sellbuyType: string; // "1" 進項 / "2" 銷項
  companyName: string;
  ban: string; // the job's own 統編 (decoded from the token) — filter downloads to your company
  /**
   * A 證明聯 PDF job (jobType "2") decodes differently: it has `reportType`
   * (`INV_A4_PDF_REPORT`…) and `queryData` (a JSON string, one entry per invoice), and lacks
   * `fileType`, `dataCount`, `sellbuyType` and the query dates.
   */
  reportType?: string;
  queryData?: string;
}

/**
 * A Taipei calendar date as the UTC instant the platform expects (what the SPA's date
 * picker sends via `Date#toISOString()`): `iso("2024-07-10")` = `2024-07-09T16:00:00.000Z`,
 * `iso("2024-07-10", true)` = `2024-07-10T15:59:59.999Z`. The server converts to Taipei and
 * then keeps only the date. Sending `<date>T00:00:00Z..<date>T23:59:59Z` instead covers
 * **two** days: a one-day query returned that day plus the next (48 + 33 rows), and a
 * one-day CSV job held 625 + 454 invoices (verified 2026-11-27). Sub-day times are
 * truncated to the date, so one day is the finest window.
 */
export const iso = (d: string, end = false): string =>
  new Date(Date.parse(`${d}T00:00:00+08:00`) + (end ? 86_400_000 - 1 : 0)).toISOString();

/** Today's date in Asia/Taipei (the portal's zone), YYYY-MM-DD. */
export const taipeiToday = (): string => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Taipei" });

/** Whether a decoded job was created for the range starting at `from` (YYYY-MM-DD). */
export const jobStartsOn = (job: Pick<ReportJob, "queryStartDate">, from: string): boolean =>
  Date.parse(job.queryStartDate) === Date.parse(iso(from));

/** YYYY-MM-DD plus `n` days. */
function addDays(d: string, n: number): string {
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}

/** Whole days from `a` to `b` (YYYY-MM-DD). */
function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

/** One invoice (財政部 M row), keyed by the CSV headers, with its line items (D rows). */
export interface NatInvoice {
  items: Array<Record<string, string>>;
  [col: string]: string | Array<Record<string, string>>;
}

/**
 * Whether a month's output is final (skippable). A month is final only once it was
 * fetched AFTER it closed:
 *  - the current (still-open) month is never final — always re-fetch it;
 *  - an archive taken while the month was open (`.open` marker still present) is not
 *    final until one post-close refresh clears the marker;
 *  - otherwise exactly one of the data file / empty marker must be present (XOR). Both
 *    present — a crash between writing one and removing the other — is contradictory,
 *    so it is not final and the next run re-fetches to reconcile.
 */
export function isMonthFinal(opts: { hasData: boolean; hasEmpty: boolean; hasOpen: boolean; isCurrent: boolean }): boolean {
  if (opts.isCurrent) return false;
  if (opts.hasOpen) return false;
  return opts.hasData !== opts.hasEmpty;
}

/**
 * The [from, to] slice of one month chunk (`ym` = "YYYY-MM") intersected with a requested
 * "YYYY-MM-DD" range: the first chunk keeps the requested start and the last chunk the
 * requested end, while interior months span whole — so a mid-month range exports only the
 * requested interval, not the whole month. YYYY-MM-DD sorts chronologically, so plain
 * string min/max clamps correctly.
 */
export function monthChunkRange(ym: string, from: string, to: string): { from: string; to: string } {
  const [y, m] = ym.split("-").map(Number);
  const monthStart = `${ym}-01`;
  const monthEnd = `${ym}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, "0")}`;
  return { from: from > monthStart ? from : monthStart, to: to < monthEnd ? to : monthEnd };
}

/** Remove exact cross-month portal overlaps; reject a reused statutory key with conflicting content. */
export function dedupeNatInvoices(invoices: NatInvoice[]): NatInvoice[] {
  const unique = new Map<string, { invoice: NatInvoice; signature: string }>();
  for (const invoice of invoices) {
    const seller = (invoice["賣方統一編號"] as string) ?? "";
    const number = (invoice["發票號碼"] as string) ?? "";
    // 發票號碼 tracks (字軌) are reassigned per 期別, so the same number legitimately
    // recurs in a later period — key on 發票日期 too, or a later invoice looks like a conflict.
    const date = (invoice["發票日期"] as string) ?? "";
    const missing = [!seller && "賣方統一編號", !number && "發票號碼", !date && "發票日期"].filter(Boolean);
    if (missing.length) throw new Error(`NAT invoice is missing key component(s): ${missing.join(", ")}`);
    const key = `${seller}|${number}|${date}`;
    const signature = JSON.stringify(invoice);
    const previous = unique.get(key);
    if (previous) {
      // Same statutory key, different content: a silent keep-first would make totals
      // depend on input order and could retain pre-void/amendment data — fail loudly.
      if (previous.signature !== signature) throw new Error(`NAT duplicate invoice key has conflicting content: ${key}`);
      continue;
    }
    unique.set(key, { invoice, signature });
  }
  return [...unique.values()].map(({ invoice }) => invoice);
}

/** Inclusive list of "YYYY-MM" between two YYYY-MM-DD dates. */
function monthsBetween(from: string, to: string): string[] {
  const [fy, fm] = from.split("-").map(Number);
  const [ty, tm] = to.split("-").map(Number);
  const out: string[] = [];
  let y = fy;
  let m = fm;
  while (y < ty || (y === ty && m <= tm)) {
    out.push(`${y}-${String(m).padStart(2, "0")}`);
    if (++m > 12) {
      m = 1;
      y++;
    }
  }
  return out;
}

/** Parse complete CSV records, including quoted commas, quotes, and newlines. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cur = "";
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cur += '"';
          i++;
        } else q = false;
      } else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ",") {
      row.push(cur);
      cur = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cur);
      rows.push(row);
      row = [];
      cur = "";
    } else cur += ch;
  }
  // An open quote at EOF means the stream ended mid-field \u2014 a truncated download that
  // still lined up its delimiters would otherwise archive silently with clipped content.
  if (q) throw new Error("NAT CSV ended inside a quoted field \u2014 download may be truncated");
  if (cur.length || row.length) {
    row.push(cur);
    rows.push(row);
  }
  if (rows[0]?.[0].startsWith("\uFEFF")) rows[0][0] = rows[0][0].slice(1);
  return rows;
}

/** Repair a NAT row where an unquoted comma in 買方名稱 shifted every later field. */
function normalizeMasterRow(row: string[], header: string[]): string[] {
  if (row.length !== header.length + 1) return row;
  const buyerName = header.indexOf("買方名稱");
  const sellerUbn = header.indexOf("賣方統一編號");
  const sentAt = header.indexOf("寄送日期");
  if (
    buyerName < 0 ||
    sellerUbn !== buyerName + 1 ||
    sentAt < 0 ||
    /^\d{8}$/.test(row[sellerUbn] ?? "") ||
    !/^\d{8}$/.test(row[sellerUbn + 1] ?? "") ||
    !/^\d{4}-\d{2}-\d{2}/.test(row[sentAt + 1] ?? "")
  ) return row;
  return [...row.slice(0, buyerName), `${row[buyerName]},${row[buyerName + 1]}`, ...row.slice(buyerName + 2)];
}

/** A Spring Data page — the shape of every paged list response. */
export interface NatPage<T> {
  content: T[];
  empty: boolean;
  first: boolean;
  last: boolean;
  number: number; // 0-based page index
  numberOfElements: number;
  size: number;
  totalElements: number;
  totalPages: number;
}

/**
 * One online-query (btb411w) row. Plain JSON fields — the `token` is only an opaque handle
 * for the PDF/detail endpoints. Dates are `yyyymmdd`. **B2C (二聯式) rows carry
 * `salesAmount === totalAmount` and `taxAmount === 0`**: the invoice is tax-inclusive, so
 * MoF does not split the tax; a caller wanting net/tax for B2C must derive it.
 */
export interface NatInvoiceRow {
  invoiceNumber: string;
  invoiceDate: string; // yyyymmdd
  invoiceTime?: string;
  businessType: string | number; // 1 = B2B; B2C rows come back as 5 (queried as 2)
  sellerId: string;
  sellerName?: string;
  buyerId: string;
  buyerName?: string;
  salesAmount: number | string;
  taxAmount: number | string;
  totalAmount: number | string;
  token: string;
  [field: string]: unknown;
}

/** One online allowance-query (btb412w) row. `processDate` is its 最後異動時間. */
export interface NatAllowanceRow {
  allowanceNumber: string;
  allowanceDate: string; // yyyymmdd
  /** Line sequence within the allowance: the list is one row per allowance line. */
  allowSequenceNumber: string;
  originalInvoiceNumber: string;
  originalInvoiceDate: string; // yyyymmdd
  sellerId: string;
  sellerName?: string;
  buyerId: string;
  buyerName?: string;
  /** This line's net amount and tax; `allowanceTotal`/`allowanceTax` are the whole allowance's. */
  amount: number;
  tax: number;
  allowanceTotal: number;
  allowanceTax: number;
  extStatus: string;
  processDate: string;
  token: string;
  [field: string]: unknown;
}

/** One invoice's header and line items, from the detail endpoint. */
export interface NatInvoiceDetail {
  /** Header: the list row's fields plus addresses, `invalidReason`, `status3Timestamp` (void) and more. */
  master: Record<string, unknown>;
  details: Array<Record<string, unknown>>;
}

/** Online-query 資料類型: 0 = 全部, 1 = 有買受人統編 (B2B), 2 = 無買受人統編 (B2C). */
export type BusinessType = "0" | "1" | "2";

/**
 * 發票狀態 / 折讓狀態, as a row's `extStatus` and as the queries' status filter (`invStatus`
 * for invoices, `extStatus` for allowances; `"0"` = all). Labels are the SPA's own, where
 * codes 1/2 read 折讓… on the allowance screen. A void is 3 or 4.
 */
export const DOCUMENT_STATUS = {
  "1": "開立未確認",
  "2": "開立已確認",
  "3": "作廢未確認",
  "4": "作廢已確認",
  "5": "退回未確認",
  "6": "退回已確認",
  "7": "已註銷",
} as const;
export type DocumentStatus = keyof typeof DOCUMENT_STATUS;

/** Whether a row's `extStatus` is a void (作廢未確認 or 作廢已確認). */
export const isVoided = (row: { extStatus?: unknown }): boolean => ["3", "4"].includes(String(row.extStatus));

/**
 * Why the platform cannot produce a 電子發票證明聯 for a row, or `null` when it can. These are
 * the SPA's own pre-checks. The server enforces the B2C one (a 204 with
 * `BTB-BTB411W-0018-W`); the other two were not exercised against it.
 */
export function proofUnavailableReason(row: Pick<NatInvoiceRow, "businessType" | "buyerId"> & { [field: string]: unknown }): string | null {
  if (String(row.businessType) === "5" && /^0{8,10}$/.test(String(row.buyerId))) return "B2C發票無法由平台下載證明聯";
  if (row.status1TransactionId == null && row.status3TransactionId != null) return "發票未開立直接作廢，資訊不完整";
  if (row.status1TransactionId == null && row.status5TransactionId != null) return "發票未開立直接退回，資訊不完整";
  return null;
}

/**
 * `<number>_<yyyymmdd>.pdf`: a number recurs in a later 期別, so the date is part of the
 * name. A voided invoice's copy reads (作廢) and gets its own name, so an invoice voided
 * after an earlier run is fetched again instead of being skipped as already present.
 */
export const proofFileName = (row: Pick<NatInvoiceRow, "invoiceNumber" | "invoiceDate"> & { extStatus?: unknown }): string =>
  `${row.invoiceNumber}_${row.invoiceDate}${isVoided(row) ? "_void" : ""}.pdf`;

/** The platform answered a 證明聯 request with an alert instead of a PDF (B2C is `BTB-BTB411W-0018-W`). */
export class NatProofUnavailableError extends Error {
  constructor(
    readonly alert: string,
    /** The alert's arguments: for the B2C refusal, the invoice numbers it refused. */
    readonly params: string[],
  ) {
    super(`NAT has no 證明聯 for ${params.join(", ") || "this request"} (${alert}${alert === ALERT_PROOF_B2C ? ": B2C發票無法由平台下載證明聯" : ""})`);
    this.name = "NatProofUnavailableError";
  }
}

/** Optional filters of the online invoice query (btb411w). */
export interface InvoiceFilters {
  /** 發票狀態 (`invStatus`); omitted = all. */
  status?: DocumentStatus;
  /**
   * 最後異動日期 (`modifyDateBegin`/`End`), Taipei days, both or neither: keeps rows whose
   * `processDate` falls in the range. An upload, a void and a 註銷 each move `processDate`,
   * so this is the incremental-sync filter. Keep it to a few days: a range of a month or
   * more took 20-30 s and sometimes died at the gateway.
   */
  modifiedFrom?: string;
  modifiedTo?: string;
  sellerBan?: string;
  buyerBan?: string;
  /** 傳送方: the value-added centre (or the seller itself) that uploaded the invoice. */
  senderBan?: string;
  invoiceNumberBegin?: string;
  invoiceNumberEnd?: string;
}

/** One online request the query was split into, and what it returned. */
export interface QuerySlice {
  from: string;
  to: string;
  /** Set when the request carried a 最後異動日期 filter. */
  modifiedFrom?: string;
  modifiedTo?: string;
  invType: InvType;
  businessType: BusinessType;
  /** `"no-content"` = HTTP 204 with the platform's no-data alert. */
  result: "rows" | "no-content";
  totalElements: number;
}

/**
 * The online query refuses a result over its row limit (200): it answers **204 with no body**
 * and an `x-inv-alert: BTB-BTB411W-0017-W` header whose `x-inv-params` are
 * `["200", "<actual total>"]`. An empty result is also 204, but with `INV-SELECT-0001-W`.
 */
export class NatOverLimitError extends Error {
  constructor(
    readonly limit: number,
    readonly total: number,
  ) {
    super(`NAT online query has ${total} rows, over the online limit of ${limit}`);
    this.name = "NatOverLimitError";
  }
}

/** Raw in-page fetch result. */
export interface RawResponse {
  status: number;
  contentType: string;
  text: string;
  /** `x-inv-alert` — the platform's message code, e.g. INV-SELECT-0001-S/W, BTB-BTB411W-0017-W. */
  alert?: string;
  /** `x-inv-params` — URL-encoded JSON array of the message's arguments. */
  alertParams?: string;
}

const ALERT_NO_DATA = "INV-SELECT-0001-W";
const ALERT_PROOF_B2C = "BTB-BTB411W-0018-W";
// 查詢筆數上限: the same message on the invoice (411) and allowance (412) screens.
const ALERT_OVER_LIMIT = /^BTB-BTB41[12]W-0017-W$/;

/**
 * Turn a raw response into JSON. An HTTP 204 is resolved by its `x-inv-alert` header:
 * no-data (or no header) → `null`; over the row limit → NatOverLimitError; any other alert →
 * an error naming it. Never read a 204 as `{}`: an over-limit 204 looks exactly like "no
 * rows" and silently hid busy days. A 2xx that isn't JSON throws: parameter errors come back
 * as `200 text/plain "Parameter validation failed."`, not as a 4xx.
 */
export function parseApiResponse<T>(method: string, url: string, r: RawResponse, opts: { allowEmpty?: boolean } = {}): T | null {
  const where = `NAT ${method} ${url.split("?")[0]}`;
  const snip = r.text.slice(0, 200);
  const ct = r.contentType || "no content-type";
  if (r.status < 200 || r.status >= 300) throw new Error(`${where} → HTTP ${r.status} (${ct}): ${snip}`);
  if (r.status === 204) {
    if (!r.alert || r.alert === ALERT_NO_DATA) return null;
    let params: string[] = [];
    try {
      params = JSON.parse(decodeURIComponent(r.alertParams ?? "[]")) as string[];
    } catch {}
    if (ALERT_OVER_LIMIT.test(r.alert)) throw new NatOverLimitError(Number(params[0]), Number(params[1]));
    throw new Error(`${where} → HTTP 204 with alert ${r.alert} ${JSON.stringify(params)}`);
  }
  if (!r.text) {
    // Job-create POSTs answer a bare 200 on success; everywhere else an empty 200 is anomalous.
    if (opts.allowEmpty) return null;
    throw new Error(`${where} → HTTP ${r.status} with an empty body (expected JSON, or 204 for no data)`);
  }
  try {
    return JSON.parse(r.text) as T;
  } catch {
    throw new Error(`${where} → HTTP ${r.status} non-JSON body (${ct}): ${snip}`);
  }
}

/** Fetch every page of a paged endpoint; checks the row count against totalElements. */
export async function fetchAllPages<T>(
  fetchPage: (page: number) => Promise<NatPage<T> | null>,
  what: string,
): Promise<{ rows: T[]; noContent: boolean }> {
  const rows: T[] = [];
  for (let page = 0; ; page++) {
    const p = await fetchPage(page);
    if (!p) {
      if (page === 0) return { rows, noContent: true };
      throw new Error(`${what}: page ${page} answered 204 after earlier pages had rows`);
    }
    rows.push(...(p.content ?? []));
    if (p.last || !p.content?.length || page + 1 >= p.totalPages) {
      if (rows.length !== p.totalElements) throw new Error(`${what}: got ${rows.length} row(s) but totalElements is ${p.totalElements}`);
      return { rows, noContent: false };
    }
  }
}

/** Largest page size the SPA offers (10/20/50/100/200); the API's default is 20. */
const PAGE_SIZE = 200;

/**
 * Repair a NAT D row where unquoted commas in a free-text column (seen live in 品名, e.g.
 * "…(原價 7,360)") split it into extra cells. Each free-text column is tried as the merge
 * site; the repair is accepted only if exactly one choice leaves 數量/單價/金額 numeric —
 * otherwise the row is returned as-is and the caller's width check rejects it.
 */
function normalizeDetailRow(row: string[], header: string[]): string[] {
  const extra = row.length - header.length;
  if (extra < 1 || extra > 8) return row;
  const numeric = ["數量", "單價", "金額"].map((h) => header.indexOf(h));
  if (numeric.some((i) => i < 0)) return row;
  const isNum = (v: string | undefined) => /^-?\d+(\.\d+)?$/.test(v ?? "");
  const candidates = ["品名", "單一欄位備註"]
    .map((h) => header.indexOf(h))
    .filter((i) => i >= 0)
    .map((i) => [...row.slice(0, i), row.slice(i, i + extra + 1).join(","), ...row.slice(i + extra + 1)])
    .filter((r) => numeric.every((i) => isNum(r[i])));
  return candidates.length === 1 ? candidates[0] : row;
}

export class NatClient {
  private constructor(
    readonly browser: Browser,
    readonly ctx: BrowserContext,
    readonly page: Page,
    readonly loginBan: string,
  ) {}

  /** @internal Wrap an already-authenticated page (tests pass a fake `evaluate`). */
  static fromPage(page: Pick<Page, "evaluate">, loginBan: string): NatClient {
    return new NatClient(null as unknown as Browser, null as unknown as BrowserContext, page as Page, loginBan);
  }

  /** Log in (automated captcha) and return a ready client. */
  static async login(): Promise<NatClient> {
    const s = await login();
    return new NatClient(s.browser, s.ctx, s.page, s.ban);
  }

  /** In-page fetch → JSON, or `null` for HTTP 204 (see parseApiResponse). Reads the Bearer token from sessionStorage each call. */
  private async apiJson<T>(method: "GET" | "POST", url: string, body?: unknown, opts: { allowEmpty?: boolean } = {}): Promise<T | null> {
    const r = await this.page.evaluate(
      async ({ method, url, body }) => {
        const headers: Record<string, string> = { Authorization: `Bearer ${sessionStorage.getItem("token")}` };
        if (body !== undefined) headers["Content-Type"] = "application/json";
        const res = await fetch(url, { method, headers, credentials: "include", body: body !== undefined ? JSON.stringify(body) : undefined });
        return {
          status: res.status,
          contentType: res.headers.get("content-type") || "",
          text: await res.text(),
          alert: res.headers.get("x-inv-alert") ?? undefined,
          alertParams: res.headers.get("x-inv-params") ?? undefined,
        };
      },
      { method, url, body },
    );
    return parseApiResponse<T>(method, url, r, opts);
  }

  /** In-page fetch → binary (base64 across the boundary), with the platform's alert headers. */
  private async apiBinaryRaw(method: "GET" | "POST", url: string, body?: unknown): Promise<{ bytes: Uint8Array; alert?: string; alertParams?: string }> {
    const r = await this.page.evaluate(
      async ({ method, url, body }) => {
        const headers: Record<string, string> = { Authorization: `Bearer ${sessionStorage.getItem("token")}`, Accept: "application/octet-stream, */*" };
        if (body !== undefined) headers["Content-Type"] = "application/json";
        const res = await fetch(url, { method, headers, credentials: "include", body: body !== undefined ? JSON.stringify(body) : undefined });
        const buf = new Uint8Array(await res.arrayBuffer());
        // Bytes → binary string in 32 KB chunks; per-byte concatenation is quadratic and
        // the spread has an argument-count ceiling, both of which bite on multi-MB exports.
        let s = "";
        for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
        return {
          status: res.status,
          ct: res.headers.get("content-type") || "",
          b64: btoa(s),
          alert: res.headers.get("x-inv-alert") ?? undefined,
          alertParams: res.headers.get("x-inv-params") ?? undefined,
        };
      },
      { method, url, body },
    );
    if (r.status < 200 || r.status >= 300) {
      const snip = Buffer.from(r.b64, "base64").toString("utf8").slice(0, 240);
      throw new Error(`NAT ${method} ${url} → ${r.status} (${r.ct}): ${snip}`);
    }
    return { bytes: new Uint8Array(Buffer.from(r.b64, "base64")), alert: r.alert, alertParams: r.alertParams };
  }

  /** In-page fetch → file bytes. An empty answer (a 204, or a bare 200) throws: it is never a file. */
  private async apiBinary(method: "GET" | "POST", url: string, body?: unknown): Promise<Uint8Array> {
    const r = await this.apiBinaryRaw(method, url, body);
    if (!r.bytes.length) throw new Error(`NAT ${method} ${url} → an empty body${r.alert ? ` with alert ${r.alert}` : ""}, expected a file`);
    return r.bytes;
  }

  /** 統編s this login can act for. */
  async authorizedCompanies(): Promise<Array<{ ban: string; companyName: string; closed: boolean }>> {
    type Company = { ban: string; companyName: string; closed: boolean };
    return (await this.apiJson<Company[]>("GET", "https://service-m.einvoice.nat.gov.tw/btb/settings/api/btb002i/company/authorized")) ?? [];
  }

  /** Resolve the credential's 統編 against the companies this login may access. */
  async authorizedCompany(ban = this.loginBan): Promise<{ ban: string; companyName: string; closed: boolean }> {
    const companies = await this.authorizedCompanies();
    const company = companies.find((candidate) => candidate.ban === ban);
    if (!company) throw new Error(`NAT credential UBN ${ban} is not among this login's ${companies.length} authorized company record(s)`);
    return company;
  }

  /**
   * One page of the online invoice query (即時). Returns `null` when there are no rows and
   * throws NatOverLimitError when the result is over 200 rows. Prefer queryInvoices().
   */
  queryInvoicePage(opts: {
    ban: string;
    from: string; // YYYY-MM-DD (range ≤ 2 months)
    to: string;
    invType: InvType;
    businessType: BusinessType;
    page?: number;
    size?: number;
  } & InvoiceFilters): Promise<NatPage<NatInvoiceRow> | null> {
    // One bound alone answers 204 "最後異動日期區間不完整", which would read as no rows.
    if (!opts.modifiedFrom !== !opts.modifiedTo) throw new Error("NAT invoice query needs both modifiedFrom and modifiedTo, or neither");
    const qs = new URLSearchParams({
      invoiceDateBegin: iso(opts.from),
      invoiceDateEnd: iso(opts.to, true),
      companyBan: opts.ban,
      queryInvType: opts.invType,
      queryBusinessType: opts.businessType,
      invStatus: opts.status ?? "0",
      invType: "00",
      showMessage: "true",
      page: String(opts.page ?? 0),
      size: String(opts.size ?? PAGE_SIZE),
    });
    if (opts.modifiedFrom && opts.modifiedTo) {
      qs.set("modifyDateBegin", iso(opts.modifiedFrom));
      qs.set("modifyDateEnd", iso(opts.modifiedTo, true));
    }
    for (const k of ["sellerBan", "buyerBan", "senderBan"] as const) if (opts[k]) qs.set(k, opts[k]);
    // The SPA's own names (from its generated API client) are invoiceNumberBegin/End;
    // invoiceNumberStart/End (the UI model's names) make the query 204.
    if (opts.invoiceNumberBegin) qs.set("invoiceNumberBegin", opts.invoiceNumberBegin);
    if (opts.invoiceNumberEnd) qs.set("invoiceNumberEnd", opts.invoiceNumberEnd);
    return this.apiJson<NatPage<NatInvoiceRow>>("GET", `${API}/api/btb411w/invoice?${qs}`);
  }

  /**
   * Online invoice query (即時): every row in [from, to] (range ≤ 2 months). The platform
   * refuses any result over 200 rows, so an over-limit request is split: 進銷項 into 進項 +
   * 銷項, then 全部 into B2B + B2C, then the 最後異動日期 range in halves (when one is set),
   * then the invoice-date range in halves. A single day of a single type that is still over
   * 200 rows cannot be read online — that throws NatOverLimitError; use exportInvoices (the
   * 非即時 CSV job) for it. `onSlice` reports each request that answered, including empty
   * ones. The server accepts an invoice-date range of years (the 2-month cap is the SPA's);
   * only the row count limits it. See InvoiceFilters for the optional filters.
   */
  async queryInvoices(opts: {
    ban: string;
    from: string;
    to: string;
    invType: InvType;
    businessType?: BusinessType;
    onSlice?: (slice: QuerySlice) => void;
  } & InvoiceFilters): Promise<NatInvoiceRow[]> {
    const out = new Map<string, NatInvoiceRow>();
    type Modified = { modifiedFrom?: string; modifiedTo?: string };
    const halves = (a: string, b: string): [[string, string], [string, string]] => {
      const mid = addDays(a, Math.floor(daysBetween(a, b) / 2));
      return [[a, mid], [addDays(mid, 1), b]];
    };
    const run = async (from: string, to: string, invType: InvType, businessType: BusinessType, mod: Modified): Promise<void> => {
      try {
        const { rows, noContent } = await fetchAllPages(
          (page) => this.queryInvoicePage({ ...opts, ...mod, from, to, invType, businessType, page }),
          `NAT invoice query ${invType}/${businessType} ${from}..${to}`,
        );
        opts.onSlice?.({ from, to, ...mod, invType, businessType, result: noContent ? "no-content" : "rows", totalElements: rows.length });
        for (const row of rows) out.set(`${row.sellerId}|${row.buyerId}|${row.invoiceNumber}|${row.invoiceDate}`, row);
      } catch (e) {
        if (!(e instanceof NatOverLimitError)) throw e;
        if (invType === "0") {
          await run(from, to, "1", businessType, mod);
          await run(from, to, "2", businessType, mod);
        } else if (businessType === "0") {
          await run(from, to, invType, "1", mod);
          await run(from, to, invType, "2", mod);
        } else if (mod.modifiedFrom && mod.modifiedTo && mod.modifiedFrom < mod.modifiedTo) {
          for (const [modifiedFrom, modifiedTo] of halves(mod.modifiedFrom, mod.modifiedTo)) await run(from, to, invType, businessType, { modifiedFrom, modifiedTo });
        } else if (from < to) {
          for (const [a, b] of halves(from, to)) await run(a, b, invType, businessType, mod);
        } else {
          e.message = `NAT online query ${invType}/${businessType} on ${from} has ${e.total} rows, over the online limit of ${e.limit} — use exportInvoices for it`;
          throw e;
        }
      }
    };
    await run(opts.from, opts.to, opts.invType, opts.businessType ?? "0", { modifiedFrom: opts.modifiedFrom, modifiedTo: opts.modifiedTo });
    return [...out.values()];
  }

  /**
   * Incremental sync: every invoice whose 最後異動時間 (`processDate`) falls on a Taipei day
   * in [modifiedFrom, modifiedTo], whatever its invoice date. That covers late uploads, voids
   * and 註銷 of older invoices, which an invoice-date window misses. One request per modified
   * day, because a wide 最後異動日期 range is slow (see InvoiceFilters). `invoiceFrom`
   * defaults to two years before `modifiedFrom`; `invoiceTo` to `modifiedTo`.
   */
  async queryModifiedInvoices(opts: {
    ban: string;
    modifiedFrom: string;
    modifiedTo: string;
    invType: InvType;
    invoiceFrom?: string;
    invoiceTo?: string;
    onSlice?: (slice: QuerySlice) => void;
  }): Promise<NatInvoiceRow[]> {
    const out = new Map<string, NatInvoiceRow>();
    for (let day = opts.modifiedFrom; day <= opts.modifiedTo; day = addDays(day, 1)) {
      const rows = await this.queryInvoices({
        ban: opts.ban,
        from: opts.invoiceFrom ?? addDays(opts.modifiedFrom, -730),
        to: opts.invoiceTo ?? opts.modifiedTo,
        invType: opts.invType,
        modifiedFrom: day,
        modifiedTo: day,
        onSlice: opts.onSlice,
      });
      for (const row of rows) out.set(`${row.sellerId}|${row.buyerId}|${row.invoiceNumber}|${row.invoiceDate}`, row);
    }
    return [...out.values()];
  }

  /**
   * How many invoices match, in one request and without reading them: the over-limit answer
   * carries the real total, so this works past 200 rows (4,929 over seven years, seen live).
   */
  async countInvoices(opts: { ban: string; from: string; to: string; invType: InvType; businessType?: BusinessType } & InvoiceFilters): Promise<number> {
    try {
      const page = await this.queryInvoicePage({ ...opts, businessType: opts.businessType ?? "0", size: 1 });
      return page?.totalElements ?? 0;
    } catch (e) {
      if (e instanceof NatOverLimitError) return e.total;
      throw e;
    }
  }

  /** One invoice's header and line items. Pass a row from queryInvoices (its `token` is the handle). */
  async queryInvoiceDetail(row: Pick<NatInvoiceRow, "token">): Promise<NatInvoiceDetail> {
    type Detail = NatInvoiceDetail & { pages?: { totalElements: number } };
    const d = await this.apiJson<Detail>("POST", `${API}/api/btb411w/invoice/detail?page=0&size=${PAGE_SIZE}`, { token: row.token });
    if (!d?.master) throw new Error("NAT invoice detail answered without a master record");
    const details = d.details ?? [];
    // Only single-page details have been seen; fail rather than return a partial item list.
    if (d.pages && d.pages.totalElements !== details.length) throw new Error(`NAT invoice detail has ${d.pages.totalElements} line(s) but returned ${details.length}`);
    return { master: d.master, details };
  }

  /**
   * Find invoices by number within [from, to] (any length; queried in ≤1-month windows).
   * A number can legitimately recur in a later 期別, hence an array. Pass at least the whole
   * bimonthly 期別, not a few days around a system's own date: that date can lag MoF's
   * invoiceDate by weeks (one invoice was 20 days earlier at MoF than in the issuer's DB).
   */
  async findInvoicesByNumber(opts: { ban: string; invoiceNumber: string; from: string; to: string; invType?: InvType }): Promise<NatInvoiceRow[]> {
    if (!/^[A-Z]{2}\d{8}$/.test(opts.invoiceNumber)) throw new Error(`not an invoice number: ${opts.invoiceNumber}`);
    const found = new Map<string, NatInvoiceRow>();
    for (const ym of monthsBetween(opts.from, opts.to)) {
      const { from, to } = monthChunkRange(ym, opts.from, opts.to);
      const rows = await this.queryInvoices({
        ban: opts.ban,
        from,
        to,
        invType: opts.invType ?? "2",
        invoiceNumberBegin: opts.invoiceNumber,
        invoiceNumberEnd: opts.invoiceNumber,
      });
      for (const r of rows) if (r.invoiceNumber === opts.invoiceNumber) found.set(`${r.sellerId}|${r.buyerId}|${r.invoiceDate}`, r);
    }
    return [...found.values()];
  }

  /** Create a 非即時 (async) report job. Range ≤ 2 months. Returns the raw response. */
  createReportJob(opts: { ban: string; from: string; to: string; invType: InvType; fileType?: FileType }): Promise<unknown> {
    return this.apiJson("POST", `${API}/api/btb411w/reportJob/apply/xlsx`, {
      invStartDate: iso(opts.from),
      invEndDate: iso(opts.to, true),
      companyBan: [opts.ban],
      queryInvType: opts.invType,
      invStatus: "0",
      invType: "00",
      fileType: opts.fileType ?? "EXCEL",
      queryType: "I",
    }, { allowEmpty: true }); // success is a bare 200 (verified 2026-11-27)
  }

  /** List report jobs applied within [applyFrom, applyTo] (defaults: today). Decodes each token. */
  async listJobs(opts: { applyFrom?: string; applyTo?: string } = {}): Promise<ReportJob[]> {
    const today = taipeiToday();
    return this.listReportJobs("btb411w", opts.applyFrom ?? today, opts.applyTo ?? today);
  }

  /**
   * List one screen's 非即時 jobs applied in [applyFrom, applyTo]: all pages, tokens decoded,
   * 204 = no jobs. `processStatus` is required — without it the API answers
   * `200 text/plain "Parameter validation failed."`; `A` = all statuses (the SPA default).
   */
  private async listReportJobs(screen: "btb411w" | "btb412w", applyFrom: string, applyTo: string, kind: "xlsx" | "pdf" = "xlsx"): Promise<ReportJob[]> {
    const { rows } = await fetchAllPages((page) => {
      const qs = new URLSearchParams({
        queryApplyDateStart: iso(applyFrom),
        queryApplyDateEnd: iso(applyTo, true),
        processStatus: "A",
        showMessage: "true",
        page: String(page),
        size: String(PAGE_SIZE),
      });
      return this.apiJson<NatPage<{ token: string }>>("GET", `${API}/api/${screen}/reportJob/${kind}?${qs}`);
    }, `NAT ${screen} ${kind} job list`);
    // spread decoded fields first, then the raw list token last (decoded has token:null)
    return rows.map((c) => ({ ...NatClient.decodeJobToken(c.token), token: c.token }) as ReportJob);
  }

  /**
   * 電子發票證明聯 for the given rows (from queryInvoices), as one PDF with each invoice
   * starting a new page. Only invoices with a buyer 統編 have one: a B2C row makes the whole
   * request fail with NatProofUnavailableError, so filter with proofUnavailableReason first.
   * A voided invoice's copy is marked (作廢). `invType` only picks the suggested filename's
   * IN/OUT/ALL part, which this does not return. The SPA sends at most 10 rows here and
   * turns 11-20 into a job (createInvoicePdfJob); the server itself answered 11 (verified
   * 2026-12-03).
   */
  async downloadInvoicePdf(opts: { ban: string; rows: Array<Pick<NatInvoiceRow, "token">>; layout?: ProofLayout; invType?: InvType }): Promise<Uint8Array> {
    if (!opts.rows.length) throw new Error("NAT 證明聯 download needs at least one invoice row");
    // {count} must equal the number of tokens: a mismatch answers 400 下載失敗.
    const url = `${API}/api/btb411w/report/pdf/${opts.layout ?? "A4"}/${opts.ban}/${opts.rows.length}/${opts.invType ?? "0"}`;
    const r = await this.apiBinaryRaw("POST", url, opts.rows.map((row) => row.token));
    if (r.alert && !r.bytes.length) {
      let params: string[] = [];
      try {
        params = JSON.parse(decodeURIComponent(r.alertParams ?? "[]")) as string[];
      } catch {}
      throw new NatProofUnavailableError(r.alert, params);
    }
    // Check the magic bytes, not the status: an error page would otherwise be saved as a .pdf.
    if (new TextDecoder().decode(r.bytes.subarray(0, 5)) !== "%PDF-") {
      throw new Error(`NAT POST ${url} → not a PDF (${r.bytes.length} bytes): ${new TextDecoder().decode(r.bytes.subarray(0, 200))}`);
    }
    return r.bytes;
  }

  /**
   * Apply for a 非即時 證明聯 PDF job for the given rows (the SPA's path for 11-20 rows).
   * Find it with listPdfJobs and fetch it with downloadJob once its status is "2".
   */
  createInvoicePdfJob(opts: { ban: string; rows: Array<Pick<NatInvoiceRow, "token">>; layout?: ProofLayout; invType?: InvType }): Promise<unknown> {
    if (!opts.rows.length) throw new Error("NAT 證明聯 job needs at least one invoice row");
    const url = `${API}/api/btb411w/reportJob/apply/pdf/${opts.layout ?? "A4"}/${opts.rows.length}/${opts.ban}/${opts.invType ?? "0"}`;
    return this.apiJson("POST", url, opts.rows.map((row) => row.token), { allowEmpty: true });
  }

  /**
   * List 證明聯 PDF jobs applied within [applyFrom, applyTo] (defaults: today), tokens decoded.
   * Match your job by `applyDate` and its `queryData` invoice numbers: see ReportJob for the
   * fields a PDF job has. An 11-row job went from status "0" to "2" within 5 s (2026-12-03).
   */
  async listPdfJobs(opts: { applyFrom?: string; applyTo?: string } = {}): Promise<ReportJob[]> {
    const today = taipeiToday();
    return this.listReportJobs("btb411w", opts.applyFrom ?? today, opts.applyTo ?? today, "pdf");
  }

  /** Download a completed job's file (XLSX/CSV bytes). Pass a job from listJobs(). */
  downloadJob(job: Pick<ReportJob, "token" | "jobType">): Promise<Uint8Array> {
    return this.apiBinary("POST", `${API}/api/btb411w/download/${job.jobType}`, { token: job.token });
  }

  /**
   * High-level: export every invoice in [from, to] as unified rows, regardless of
   * count. Splits the range into ≤1-month chunks, runs a 非即時 CSV job per chunk,
   * polls until done, downloads + parses the 財政部 M/D CSV. Returns one object per
   * invoice (M row, keyed by the Chinese headers) with its line items (`items`, D rows).
   * `onProgress(month, count)` fires per chunk.
   */
  async exportInvoices(opts: {
    ban: string;
    from: string; // YYYY-MM-DD
    to: string;
    invType: InvType;
    onProgress?: (month: string, invoiceCount: number) => void;
  }): Promise<NatInvoice[]> {
    const months = monthsBetween(opts.from, opts.to);
    const all: NatInvoice[] = [];
    for (const ym of months) {
      // Clamp each chunk to the requested interval so a mid-month range doesn't over-export.
      const { from, to } = monthChunkRange(ym, opts.from, opts.to);
      const stamp = Date.now();
      await this.createReportJob({ ban: opts.ban, from, to, invType: opts.invType, fileType: "CSV" });
      let job: ReportJob | undefined;
      for (let i = 0; i < 20 && !job; i++) {
        await new Promise((r) => setTimeout(r, 3000));
        const jobs = await this.listJobs();
        job = jobs
          .filter(
            (j) =>
              j.ban === opts.ban &&
              j.sellbuyType === opts.invType &&
              j.fileType === "CSV" &&
              j.status === "2" &&
              jobStartsOn(j, from) &&
              Date.parse(j.applyDate) >= stamp - 60_000,
          )
          .sort((a, b) => b.seqNo - a.seqNo)[0];
      }
      if (!job) throw new Error(`export: ${ym} job did not complete`);
      const invoices = Number(job.dataCount) > 0 ? NatClient.parseNatCsv(await this.downloadJob(job)) : [];
      // tag 進/銷 direction from the statutory 買方/賣方統編 (no explicit flag column exists):
      // 買方統編 == our ban → 進項 (we bought); 賣方統編 == our ban → 銷項 (we issued).
      for (const inv of invoices) {
        inv.direction = inv["買方統一編號"] === opts.ban ? "進項" : inv["賣方統一編號"] === opts.ban ? "銷項" : "其他";
      }
      const merged = dedupeNatInvoices([...all, ...invoices]);
      opts.onProgress?.(ym, merged.length - all.length);
      all.splice(0, all.length, ...merged);
    }
    return all;
  }

  /** Parse a 財政部 M/D-format CSV (UTF-8) into invoices (M) + their line items (D). */
  static parseNatCsv(bytes: Uint8Array): NatInvoice[] {
    const rows = parseCsv(new TextDecoder("utf-8").decode(bytes)).filter((row) => row.some((cell) => cell.length));
    const mHead = rows.find((r) => r[0] === "M");
    const dHead = rows.find((r) => r[0] === "D");
    if (!mHead) return [];
    const invoices: NatInvoice[] = [];
    let seenMHead = false;
    let seenDHead = false;
    for (const r of rows) {
      if (r[0] === "M") {
        if (!seenMHead) {
          seenMHead = true;
          continue;
        } // skip header
        const normalized = normalizeMasterRow(r, mHead);
        // A width we can't reconcile to the header means an unrecognized delimiter
        // corruption; mapping it would silently shift values into the wrong columns
        // (and misattribute the following D rows), so refuse rather than corrupt the archive.
        if (normalized.length !== mHead.length) {
          throw new Error(`NAT M row has ${normalized.length} columns, expected ${mHead.length} — unrecognized delimiter corruption`);
        }
        const inv: NatInvoice = { items: [] };
        for (let i = 1; i < mHead.length; i++) inv[mHead[i]] = normalized[i] ?? "";
        invoices.push(inv);
      } else if (r[0] === "D" && dHead) {
        if (!seenDHead) {
          seenDHead = true;
          continue;
        } // skip header
        // Same strict-width policy as M rows: a D row that doesn't line up with its
        // header would silently shift line-item values, so refuse rather than corrupt it.
        const d = normalizeDetailRow(r, dHead);
        if (d.length !== dHead.length) {
          throw new Error(`NAT D row has ${d.length} columns, expected ${dHead.length} — unrecognized delimiter corruption`);
        }
        const item: Record<string, string> = {};
        for (let i = 1; i < dHead.length; i++) item[dHead[i]] = d[i] ?? "";
        invoices[invoices.length - 1]?.items.push(item);
      }
    }
    return invoices;
  }

  // ---- 折讓單 (btb412w) — same job mechanics as invoices, allowance-dated ----

  /**
   * Online allowance query (即時): one row per allowance line with 折讓證明單日期 in
   * [from, to]. Reads every page; an over-limit answer is split by halving the date range.
   * Unlike invoices, a 415-row result paged normally (seen live), and there is no
   * 最後異動日期 filter here, so compare `processDate`/`extStatus` against what you hold.
   */
  async queryAllowances(opts: {
    ban: string;
    from: string;
    to: string;
    invType: InvType;
    businessType?: BusinessType;
    status?: DocumentStatus;
    sellerBan?: string;
    buyerBan?: string;
    senderBan?: string;
  }): Promise<NatAllowanceRow[]> {
    const out: NatAllowanceRow[] = [];
    const run = async (from: string, to: string): Promise<void> => {
      try {
        const { rows } = await fetchAllPages((page) => {
          const qs = new URLSearchParams({
            allowanceStartDate: iso(from),
            allowanceEndDate: iso(to, true),
            companyBan: opts.ban,
            queryInvType: opts.invType,
            queryBusinessType: opts.businessType ?? "0",
            extStatus: opts.status ?? "0",
            showMessage: "true",
            page: String(page),
            size: String(PAGE_SIZE),
          });
          for (const k of ["sellerBan", "buyerBan", "senderBan"] as const) if (opts[k]) qs.set(k, opts[k]);
          return this.apiJson<NatPage<NatAllowanceRow>>("GET", `${API}/api/btb412w/allowance?${qs}`);
        }, `NAT allowance query ${opts.invType} ${from}..${to}`);
        out.push(...rows);
      } catch (e) {
        if (!(e instanceof NatOverLimitError) || from >= to) throw e;
        const mid = addDays(from, Math.floor(daysBetween(from, to) / 2));
        await run(from, mid);
        await run(addDays(mid, 1), to);
      }
    };
    await run(opts.from, opts.to);
    return out;
  }

  /** Create a 非即時 折讓單 report job. `invType` 0=進銷/1=進/2=銷. Range ≤ 2 months. */
  createAllowanceJob(opts: { ban: string; from: string; to: string; invType: InvType; fileType?: FileType }): Promise<unknown> {
    return this.apiJson("POST", `${API}/api/btb412w/reportJob/apply/xlsx`, {
      allowanceStartDate: iso(opts.from),
      allowanceEndDate: iso(opts.to, true),
      companyBan: [opts.ban],
      queryInvType: opts.invType,
      alwStatus: "0",
      fileType: opts.fileType ?? "EXCEL",
      queryType: "A",
    }, { allowEmpty: true });
  }

  /** List 折讓 report jobs applied within [applyFrom, applyTo] (defaults today); decodes tokens. */
  async listAllowanceJobs(opts: { applyFrom?: string; applyTo?: string } = {}): Promise<ReportJob[]> {
    const today = taipeiToday();
    return this.listReportJobs("btb412w", opts.applyFrom ?? today, opts.applyTo ?? today);
  }

  /** Download a completed 折讓 job's file. */
  downloadAllowanceJob(job: Pick<ReportJob, "token" | "jobType">): Promise<Uint8Array> {
    return this.apiBinary("POST", `${API}/api/btb412w/download/${job.jobType}`, { token: job.token });
  }

  /** Decode a job list token (JWT → base64 `data` → JSON). */
  static decodeJobToken(token: string): Omit<ReportJob, "token"> {
    const payload = JSON.parse(Buffer.from(token.split(".")[1], "base64").toString("utf8"));
    return JSON.parse(Buffer.from(payload.data, "base64").toString("utf8"));
  }

  close(): Promise<void> {
    return this.browser.close();
  }
}

// Demo CLI: bun run nat-client.ts [YYYY-MM]  (online 進項 count for a month)
if (import.meta.main) {
  const ym = process.argv[2] ?? "2026-08";
  const [y, m] = ym.split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const c = await NatClient.login();
  try {
    const company = await c.authorizedCompany();
    const ban = company.ban;
    console.log("logged in; company:", company.companyName, ban);
    const rows = await c.queryInvoices({ ban, from: `${ym}-01`, to: `${ym}-${String(last).padStart(2, "0")}`, invType: "1" });
    console.log(`進項 ${ym}: ${rows.length} row(s) (online, all pages)`);
  } finally {
    await c.close();
  }
}
