import { type AmountSummary, InvoiceError, InvoiceErrorCode } from "@paid-tw/einvoice";
import { type EzpayResponse, ezpayRequest, ezpayTimestamp } from "./client.js";
import type { EzpayConfig } from "./config.js";
import { makeSearchCheckCode } from "./crypto.js";
import { ENDPOINTS } from "./endpoints.js";
import {
  assertValidAllowanceInvalidSearchPayload,
  assertValidAllowanceSearchPayload,
  assertValidInvalidSearchPayload,
} from "./validation.js";

/** Input for `provider.search.voidedInvoice` (`invoice_invalid_search`). */
export interface SearchVoidedInvoiceInput {
  invoiceNumber: string;
  /** Invoice issue date (`YYYY-MM-DD` or `Date`, formatted in `Asia/Taipei`). */
  invoiceDate: string | Date;
  providerOptions?: Record<string, string | number | undefined>;
}

/** Result of `provider.search.voidedInvoice` (`invoice_invalid_search`). */
export interface EzpayVoidedInvoice {
  invoiceNumber: string;
  orderId?: string;
  sellerUbn?: string;
  buyerUbn?: string;
  buyerName?: string;
  invoiceDate: string;
  invalidDate?: Date;
  reason: string;
  totalAmount: number;
  raw: EzpayResponse;
}

/**
 * Input for `provider.search.allowance` (`allowance_search`). Only confirmed,
 * active allowances are found: one that is still held (`Status=0`), cancelled or
 * voided rejects with `NOT_FOUND`.
 */
export type SearchAllowanceInput = (
  | {
      /** Look up by allowance number (`SearchType=0`). */
      allowanceNumber: string;
      invoiceNumber?: undefined;
      date?: undefined;
      dateType?: undefined;
    }
  | {
      allowanceNumber?: undefined;
      /** Look up by invoice number + date (`SearchType=1` or `"2"`). */
      invoiceNumber: string;
      /** Invoice date (`"INVOICE"`, default) or allowance date (`"ALLOWANCE"`). */
      date: string | Date;
      dateType?: "INVOICE" | "ALLOWANCE";
    }
) & {
  /**
   * `Page`/`PageSize` are missing from the manual's request table but honoured by
   * `SearchType` 1/2 (verified live 2027-01-02). A page past the end resolves with
   * no `allowances`. Defaults: page 1, 50 rows.
   */
  page?: number;
  pageSize?: number;
  providerOptions?: Record<string, string | number | undefined>;
};

/** One line item inside an ezPay allowance search entry. */
export interface EzpayAllowanceItem {
  description: string;
  quantity: number;
  unit?: string;
  unitPrice: number;
  taxAmount: number;
  amount: number;
}

/** One active allowance returned by `provider.search.allowance`. */
export interface EzpayAllowanceDetail {
  allowanceNumber: string;
  invoiceNumber: string;
  orderId?: string;
  allowanceDate?: Date;
  invoiceDate: string;
  taxType: string;
  amount: AmountSummary;
  items: EzpayAllowanceItem[];
  raw: Record<string, unknown>;
}

/** Paginated result of `provider.search.allowance` (`allowance_search`). */
export interface EzpayAllowanceSearchPage {
  page: number;
  pageSize: number;
  allowances: EzpayAllowanceDetail[];
  raw: EzpayResponse;
}

/** Input for `provider.search.voidedAllowance` (`allowance_invalid_search`). */
export interface SearchVoidedAllowanceInput {
  invoiceNumber: string;
  allowanceNumber: string;
  providerOptions?: Record<string, string | number | undefined>;
}

/** Result of `provider.search.voidedAllowance` (`allowance_invalid_search`). */
export interface EzpayVoidedAllowance {
  allowanceNumber: string;
  invoiceNumber: string;
  orderId?: string;
  sellerUbn?: string;
  buyerUbn?: string;
  allowanceDate?: Date;
  invalidDate?: Date;
  reason: string;
  amount: AmountSummary;
  raw: EzpayResponse;
}

/** 查詢作廢發票 (`POST /Api/invoice_invalid_search`). */
export async function searchVoidedInvoice(
  config: EzpayConfig,
  input: SearchVoidedInvoiceInput,
): Promise<EzpayVoidedInvoice> {
  const postData: Record<string, string | number | undefined> = {
    RespondType: config.respondType ?? "JSON",
    Version: ENDPOINTS.invalidSearch.version,
    TimeStamp: ezpayTimestamp(),
    InvoiceNumber: input.invoiceNumber,
    InvoiceDate: toYmdDate(input.invoiceDate),
    ...input.providerOptions,
  };
  if (config.validatePayload !== false) assertValidInvalidSearchPayload(postData);

  const { result, raw } = await ezpayRequest(config, ENDPOINTS.invalidSearch.path, postData);
  verifySearchResponse(config, postData, result, [result], ["InvoiceNumber"]);
  return {
    invoiceNumber: stringOrUndef(result.InvoiceNumber) ?? input.invoiceNumber,
    orderId: stringOrUndef(result.MerchantOrderNo),
    sellerUbn: stringOrUndef(result.SellerUBN),
    buyerUbn: stringOrUndef(result.BuyerUBN, "0000000000"),
    buyerName: stringOrUndef(result.BuyerName),
    invoiceDate: stringOrUndef(result.InvoiceDate) ?? toYmdDate(input.invoiceDate),
    invalidDate: parseEzpayDateTime(result.InvalidDate),
    reason: stringOrUndef(result.InvalidReason) ?? "",
    totalAmount: Number(result.TotalAmt ?? 0),
    raw,
  };
}

/** 查詢折讓 (`POST /Api/allowance_search`, active allowances only). */
export async function searchAllowances(
  config: EzpayConfig,
  input: SearchAllowanceInput,
): Promise<EzpayAllowanceSearchPage> {
  const searchType =
    input.allowanceNumber !== undefined ? "0" : input.dateType === "ALLOWANCE" ? "2" : "1";
  const postData: Record<string, string | number | undefined> = {
    RespondType: config.respondType ?? "JSON",
    Version: ENDPOINTS.allowanceSearch.version,
    TimeStamp: ezpayTimestamp(),
    SearchType: searchType,
    ...(searchType === "0"
      ? { AllowanceNo: input.allowanceNumber }
      : {
          InvoiceNumber: input.invoiceNumber,
          Date: input.date === undefined ? undefined : toYmdDate(input.date),
        }),
    ...(input.page !== undefined ? { Page: input.page } : {}),
    ...(input.pageSize !== undefined ? { PageSize: input.pageSize } : {}),
    ...input.providerOptions,
  };
  if (config.validatePayload !== false) assertValidAllowanceSearchPayload(postData);

  const { result, raw } = await ezpayRequest(config, ENDPOINTS.allowanceSearch.path, postData);
  const rows = Array.isArray(result.AllowanceList)
    ? (result.AllowanceList as Array<Record<string, unknown>>)
    : [];
  verifySearchResponse(config, postData, result, rows, [
    postData.SearchType === "0" ? "AllowanceNo" : "InvoiceNumber",
  ]);

  return {
    page: Number(result.Page ?? postData.Page ?? 1),
    pageSize: Number(result.PageSize ?? postData.PageSize ?? 50),
    allowances: rows.map(toAllowanceDetail),
    raw,
  };
}

/** 查詢作廢折讓 (`POST /Api/allowance_invalid_search`). */
export async function searchVoidedAllowance(
  config: EzpayConfig,
  input: SearchVoidedAllowanceInput,
): Promise<EzpayVoidedAllowance> {
  const postData: Record<string, string | number | undefined> = {
    RespondType: config.respondType ?? "JSON",
    Version: ENDPOINTS.allowanceInvalidSearch.version,
    TimeStamp: ezpayTimestamp(),
    InvoiceNumber: input.invoiceNumber,
    AllowanceNo: input.allowanceNumber,
    ...input.providerOptions,
  };
  if (config.validatePayload !== false) assertValidAllowanceInvalidSearchPayload(postData);

  const { result, raw } = await ezpayRequest(
    config,
    ENDPOINTS.allowanceInvalidSearch.path,
    postData,
  );
  verifySearchResponse(config, postData, result, [result], ["InvoiceNumber", "AllowanceNo"]);
  return {
    allowanceNumber: stringOrUndef(result.AllowanceNo) ?? input.allowanceNumber,
    invoiceNumber: stringOrUndef(result.InvoiceNumber) ?? input.invoiceNumber,
    orderId: stringOrUndef(result.MerchantOrderNo),
    sellerUbn: stringOrUndef(result.SellerUBN),
    buyerUbn: stringOrUndef(result.BuyerUBN, "0000000000"),
    allowanceDate: parseEzpayDateTime(result.AllowanceDate),
    invalidDate: parseEzpayDateTime(result.InvalidDate),
    reason: stringOrUndef(result.InvalidReason) ?? "",
    amount: toAmountSummary(result),
    raw,
  };
}

// --- helpers ---------------------------------------------------------------

/**
 * Verify, unless disabled, that a lookup's response is genuine and answers this
 * request. `askedBy` names the request fields the lookup searched on.
 *
 * ezPay signs the InvoiceNumber exactly as requested, or the first row's when the
 * lookup was by AllowanceNo only. Every live response carries a CheckCode, so a
 * missing one is a mismatch. (Both verified on all three endpoints 2027-01-02.)
 *
 * That leaves AllowanceNo, and the numbers in the rows, unsigned: two lookups sent
 * in the same second can have interchangeable CheckCodes. So the numbers returned
 * must also be the ones asked for, ignoring case: ezPay accepts lower-case numbers
 * and answers in upper case.
 */
function verifySearchResponse(
  config: EzpayConfig,
  postData: Record<string, string | number | undefined>,
  result: Record<string, unknown>,
  rows: Array<Record<string, unknown>>,
  askedBy: Array<"InvoiceNumber" | "AllowanceNo">,
): void {
  if (config.verifyCheckCode === false) return;
  const mismatch = (message: string) =>
    new InvoiceError(`ezPay search response ${message} — possible tampering`, {
      provider: "ezpay",
      code: InvoiceErrorCode.PROVIDER,
      rawCode: "CHECKCODE_MISMATCH",
      raw: result,
    });

  const signed = askedBy.includes("InvoiceNumber") ? postData : rows[0];
  const expected = makeSearchCheckCode(
    {
      MerchantID: config.merchantId,
      InvoiceNumber: stringOrUndef(signed?.InvoiceNumber) ?? "",
      TimeStamp: postData.TimeStamp ?? "",
    },
    config.hashKey,
    config.hashIV,
  );
  if (expected !== String(result.CheckCode ?? "").toUpperCase()) {
    throw mismatch("CheckCode mismatch");
  }

  for (const field of askedBy) {
    const asked = String(postData[field] ?? "").toUpperCase();
    for (const row of rows) {
      const returned = stringOrUndef(row[field])?.toUpperCase();
      if (returned !== undefined && returned !== asked) {
        throw mismatch(`is for another ${field}`);
      }
    }
  }
}

function toAllowanceDetail(entry: Record<string, unknown>): EzpayAllowanceDetail {
  const rawItems = Array.isArray(entry.Items)
    ? (entry.Items as Array<Record<string, unknown>>)
    : [];
  return {
    allowanceNumber: stringOrUndef(entry.AllowanceNo) ?? "",
    invoiceNumber: stringOrUndef(entry.InvoiceNumber) ?? "",
    orderId: stringOrUndef(entry.MerchantOrderNo),
    allowanceDate: parseEzpayDateTime(entry.AllowanceDate),
    invoiceDate: stringOrUndef(entry.InvoiceDate) ?? "",
    taxType: stringOrUndef(entry.TaxType) ?? "",
    amount: toAmountSummary(entry),
    items: rawItems.map((it) => ({
      description: stringOrUndef(it.ItemName) ?? "",
      quantity: Number(it.ItemCount ?? 0),
      unit: stringOrUndef(it.ItemWord),
      unitPrice: Number(it.ItemPrice ?? 0),
      taxAmount: Number(it.ItemRateAmt ?? 0),
      amount: Number(it.ItemAmt ?? it.ItemAmount ?? 0),
    })),
    raw: entry,
  };
}

function toAmountSummary(record: Record<string, unknown>): AmountSummary {
  return {
    salesAmount: Number(record.Amt ?? 0),
    taxAmount: Number(record.TaxAmt ?? 0),
    totalAmount: Number(record.TotalAmt ?? 0),
  };
}

function toYmdDate(value: string | Date): string {
  if (typeof value === "string") return value;
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) return "";
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei" }).format(value);
}

function parseEzpayDateTime(value: unknown): Date | undefined {
  const s = stringOrUndef(value);
  if (!s) return undefined;
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(s);
  if (!m) return undefined;
  return new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}+08:00`);
}

function stringOrUndef(value: unknown, placeholder?: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  const s = String(value);
  return s && s !== placeholder ? s : undefined;
}
