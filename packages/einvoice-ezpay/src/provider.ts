import {
  type AllowanceInput,
  type AllowanceResult,
  Capability,
  type Carrier,
  deriveCategory,
  InvoiceError,
  InvoiceErrorCode,
  type InvoiceProvider,
  InvoiceStatus,
  InvoiceUploadStatus,
  isValidMobileBarcode,
  type IssueInvoiceInput,
  type IssueInvoiceResult,
  type QueryInvoiceInput,
  type QueryInvoiceResult,
  type TaxType,
  type VoidAllowanceInput,
  type VoidAllowanceResult,
  type VoidInvoiceInput,
  type VoidInvoiceResult,
  allowanceInputSchema,
  issueInvoiceInputSchema,
  parseInput,
  parseTaipeiDate,
  queryInvoiceInputSchema,
  taxTypeToCode,
  voidAllowanceInputSchema,
  voidInvoiceInputSchema,
} from "@paid-tw/einvoice";
import {
  type EzpayResponse,
  type EzpayResult,
  ezpayCarrierCheck,
  ezpayRequest,
  ezpayTimestamp,
} from "./client.js";
import type { EzpayConfig } from "./config.js";
import { encryptPostData, makeCheckCode } from "./crypto.js";
import { ENDPOINTS } from "./endpoints.js";
import {
  assertValidAllowancePayload,
  assertValidAllowanceTouchPayload,
  assertValidIssuePayload,
  assertValidSearchPayload,
  assertValidTouchIssuePayload,
  assertValidVoidAllowancePayload,
  assertValidVoidPayload,
} from "./validation.js";
import {
  type CreateTrackInput,
  type EzpayTrack,
  type SearchTracksInput,
  type SetTrackStatusInput,
  createTrack,
  searchTracks,
  setTrackStatus,
} from "./track.js";
import {
  type EzpayAllowanceSearchPage,
  type EzpayVoidedAllowance,
  type EzpayVoidedInvoice,
  type SearchAllowanceInput,
  type SearchVoidedAllowanceInput,
  type SearchVoidedInvoiceInput,
  searchAllowances,
  searchVoidedAllowance,
  searchVoidedInvoice,
} from "./search.js";

/** Unified carrier type → ezPay CarrierType. */
const CARRIER_TYPE: Record<Carrier["type"], string> = {
  MOBILE_BARCODE: "0",
  CITIZEN_CERTIFICATE: "1",
  MEMBER: "2",
};

/** A held invoice awaiting a {@link EzpayProvider.triggerIssue} call. */
export interface EzpayPendingInvoice {
  /** ezPay 電子發票開立序號 — pass this to {@link EzpayProvider.triggerIssue}. */
  invoiceTransNo: string;
  orderId: string;
  totalAmount: number;
  raw: EzpayResponse;
}

/** Input for {@link EzpayProvider.triggerIssue} (觸發開立發票). */
export interface TriggerIssueInput {
  invoiceTransNo: string;
  orderId: string;
  totalAmount: number;
  /** ezPay 簡單付交易序號, when金流 is also handled by ezPay. */
  transNum?: string;
  providerOptions?: Record<string, string | number | undefined>;
}

/** Input for {@link EzpayProvider.triggerAllowance} (觸發確認/取消折讓). */
export interface TriggerAllowanceInput {
  allowanceNumber: string;
  /** MerchantOrderNo of the invoice the allowance was opened against. */
  orderId: string;
  /** 折讓總金額. */
  totalAmount: number;
  /** `CONFIRM` (確認折讓) uploads next day; `CANCEL` (取消折讓) discards it. */
  action: "CONFIRM" | "CANCEL";
  /** Carried through to the result for convenience. */
  invoiceNumber?: string;
  providerOptions?: Record<string, string | number | undefined>;
}

export class EzpayProvider implements InvoiceProvider {
  readonly name = "ezpay";
  readonly capabilities: ReadonlySet<Capability> = new Set([
    Capability.ISSUE,
    Capability.VOID,
    Capability.ALLOWANCE,
    Capability.VOID_ALLOWANCE,
    Capability.QUERY,
    Capability.B2B,
    Capability.MIXED_TAX,
    Capability.QUERY_BY_ORDER_ID,
    Capability.SCHEDULED_ISSUE,
    Capability.CARRIER_VALIDATION,
  ]);

  constructor(private readonly config: EzpayConfig) {}

  private respondType() {
    return this.config.respondType ?? "JSON";
  }

  /** Run a payload assertion unless `validatePayload` is disabled. */
  private validate(assert: (data: unknown) => void, postData: unknown): void {
    if (this.config.validatePayload !== false) assert(postData);
  }

  /**
   * Verify an issue-family response's `CheckCode` against the 5 result fields
   * (per the ezPay 附件二 spec). Throws when it doesn't match the locally
   * recomputed value — a sign the reply was tampered with or mis-routed.
   */
  private verifyIssueCheckCode(result: Record<string, unknown>): void {
    if (this.config.verifyCheckCode === false) return;
    const checkCode = result.CheckCode;
    if (!checkCode) return; // some responses omit it; nothing to verify
    const expected = makeCheckCode(
      {
        MerchantID: String(result.MerchantID ?? ""),
        MerchantOrderNo: String(result.MerchantOrderNo ?? ""),
        InvoiceTransNo: String(result.InvoiceTransNo ?? ""),
        TotalAmt: String(result.TotalAmt ?? ""),
        RandomNum: String(result.RandomNum ?? ""),
      },
      this.config.hashKey,
      this.config.hashIV,
    );
    if (expected !== String(checkCode).toUpperCase()) {
      throw new InvoiceError("ezPay response CheckCode mismatch — possible tampering", {
        provider: "ezpay",
        code: InvoiceErrorCode.PROVIDER,
        rawCode: "CHECKCODE_MISMATCH",
        raw: result,
      });
    }
  }

  /**
   * 字軌管理 — register, pause/activate/disable, and list the 字軌 ranges the
   * store issues from. Needs `config.companyId` (會員編號); see the README.
   * Not cross-provider.
   */
  readonly track = {
    /** 新增字軌 — register a range obtained from 財政部. The first one is auto-activated. */
    create: (input: CreateTrackInput): Promise<EzpayTrack> => createTrack(this.config, input),
    /** 字軌資料管理 — change a range's status. `DISABLED` cannot be undone. */
    setStatus: (input: SetTrackStatusInput): Promise<EzpayTrack> =>
      setTrackStatus(this.config, input),
    /** 字軌資料查詢 — the ranges of one period (`[]` when there are none). */
    search: (input: SearchTracksInput): Promise<EzpayTrack[]> => searchTracks(this.config, input),
  };

  /**
   * 進階查詢 — look up voided invoices (`invoice_invalid_search`), active
   * allowances (`allowance_search`), and voided allowances
   * (`allowance_invalid_search`). ezPay-specific; not cross-provider.
   */
  readonly search = {
    /** 查詢作廢發票 (`invoice_invalid_search`). */
    voidedInvoice: (input: SearchVoidedInvoiceInput): Promise<EzpayVoidedInvoice> =>
      searchVoidedInvoice(this.config, input),
    /** 查詢折讓 (`allowance_search`, active allowances only). */
    allowance: (input: SearchAllowanceInput): Promise<EzpayAllowanceSearchPage> =>
      searchAllowances(this.config, input),
    /** 查詢作廢折讓 (`allowance_invalid_search`). */
    voidedAllowance: (input: SearchVoidedAllowanceInput): Promise<EzpayVoidedAllowance> =>
      searchVoidedAllowance(this.config, input),
  };

  /** Escape hatch: call any ezPay endpoint with raw PostData_ params. */
  raw(path: string, postData: Record<string, string | number | undefined>): Promise<EzpayResult> {
    return ezpayRequest(this.config, path, postData);
  }

  /**
   * Build the encrypted form fields (`MerchantID_` + `PostData_`) for an
   * endpoint WITHOUT sending the request. Use this to POST from a browser form
   * straight to ezPay — e.g. a DisplayFlag query whose result page is rendered
   * by ezPay. POST these fields to `${baseUrl}${endpointPath}`.
   */
  buildPostData(postData: Record<string, string | number | undefined>): {
    MerchantID_: string;
    PostData_: string;
  } {
    return {
      MerchantID_: this.config.merchantId,
      PostData_: encryptPostData(postData, this.config.hashKey, this.config.hashIV),
    };
  }

  /**
   * Build the encrypted `invoice_search` form fields for a browser Form POST
   * (the DisplayFlag flow). Pass `providerOptions.displayFlag: "1"` to have
   * ezPay render the result page. POST the returned fields to the search endpoint.
   */
  buildQueryPostData(input: QueryInvoiceInput): { MerchantID_: string; PostData_: string } {
    return this.buildPostData(this.buildSearchPostData(input));
  }

  // -------------------------------------------------------------------------
  // Unified InvoiceProvider
  // -------------------------------------------------------------------------

  /** Build the `invoice_issue` PostData_ for a given Status (1 即時 / 0 觸發 / 3 預約). */
  private buildIssuePostData(
    parsed: IssueInvoiceInput,
    status: string,
  ): Record<string, string | number | undefined> {
    // ezPay has no foreign-currency field (no FOREIGN_CURRENCY capability), so
    // reject a non-TWD currency rather than silently dropping it.
    if (this.config.validatePayload !== false && parsed.currency && parsed.currency !== "TWD") {
      throw new InvoiceError(
        `ezPay does not support foreign-currency invoices; currency must be TWD (got ${parsed.currency})`,
        {
          provider: "ezpay",
          code: InvoiceErrorCode.UNSUPPORTED,
          rawMessage: "FOREIGN_CURRENCY is not supported",
        },
      );
    }
    const category = parsed.category ?? deriveCategory(parsed.buyer);
    const hasCarrierOrDonation = Boolean(parsed.carrier || parsed.donation);

    const postData: Record<string, string | number | undefined> = {
      RespondType: this.respondType(),
      Version: ENDPOINTS.issue.version,
      TimeStamp: ezpayTimestamp(),
      MerchantOrderNo: parsed.orderId,
      Status: status,
      Category: category,
      BuyerName: parsed.buyer.name ?? (category === "B2B" ? "" : "消費者"),
      BuyerUBN: category === "B2B" ? parsed.buyer.ubn : undefined,
      BuyerAddress: parsed.buyer.address,
      BuyerEmail: parsed.buyer.email,
      ...carrierFields(parsed.carrier),
      LoveCode: parsed.donation?.npoban,
      // B2B always prints; B2C prints only when no carrier/donation.
      PrintFlag: category === "B2B" ? "Y" : hasCarrierOrDonation ? "N" : "Y",
      TaxType: ezpayTaxType(parsed.taxType),
      TaxRate: ezpayTaxRate(parsed.taxType, parsed.taxRate),
      Amt: parsed.amount.salesAmount, // 銷售額(未稅)
      TaxAmt: parsed.amount.taxAmount,
      TotalAmt: parsed.amount.totalAmount, // 含稅
      ItemName: parsed.items.map((i) => i.description).join("|"),
      ItemCount: parsed.items.map((i) => i.quantity).join("|"),
      ItemUnit: parsed.items.map((i) => i.unit ?? "個").join("|"),
      // ezPay has no VAT flag on invoice_issue: wire ItemPrice/ItemAmt are
      // tax-exclusive for B2B and tax-inclusive for B2C, so parsed.priceMode is
      // intentionally not applied here.
      ItemPrice: parsed.items.map((i) => i.unitPrice).join("|"),
      ItemAmt: parsed.items.map((i) => i.amount).join("|"),
      Comment: parsed.remark,
      ...parsed.providerOptions,
    } as Record<string, string | number | undefined>;

    if (this.config.validatePayload !== false) assertValidIssuePayload(postData);
    return postData;
  }

  async issue(input: IssueInvoiceInput): Promise<IssueInvoiceResult> {
    const parsed = parseInput(issueInvoiceInputSchema, input, "ezpay");
    const postData = this.buildIssuePostData(parsed, "1"); // 即時開立
    const { result, raw } = await ezpayRequest(this.config, ENDPOINTS.issue.path, postData);
    this.verifyIssueCheckCode(result);
    return {
      invoiceNumber: String(result.InvoiceNumber ?? ""),
      invoiceDate: parseTaipeiDate(result.CreateTime),
      randomCode: String(result.RandomNum ?? ""),
      orderId: parsed.orderId,
      // The TotalAmt ezPay echoes is covered by the CheckCode verified above —
      // report what was issued, not what was sent (same as issuePending).
      totalAmount: parseResponseAmount(result.TotalAmt, parsed.amount.totalAmount),
      status: InvoiceStatus.ISSUED,
      raw,
    };
  }

  /**
   * ezPay 觸發開立: create a held invoice (`Status=0`). It is only stored on the
   * platform — call {@link EzpayProvider.triggerIssue} with the returned
   * `invoiceTransNo` to actually issue it.
   */
  async issuePending(input: IssueInvoiceInput): Promise<EzpayPendingInvoice> {
    const parsed = parseInput(issueInvoiceInputSchema, input, "ezpay");
    const postData = this.buildIssuePostData(parsed, "0"); // 等待觸發開立
    const { result, raw } = await ezpayRequest(this.config, ENDPOINTS.issue.path, postData);
    this.verifyIssueCheckCode(result);
    return {
      invoiceTransNo: String(result.InvoiceTransNo ?? ""),
      orderId: String(result.MerchantOrderNo ?? parsed.orderId),
      totalAmount: parseResponseAmount(result.TotalAmt, parsed.amount.totalAmount),
      raw,
    };
  }

  /**
   * ezPay 觸發開立發票: issue a previously held invoice (created via
   * {@link EzpayProvider.issuePending} or a `Status=3` scheduled one) now.
   */
  async triggerIssue(opts: TriggerIssueInput): Promise<IssueInvoiceResult> {
    const postData = {
      RespondType: this.respondType(),
      Version: ENDPOINTS.touchIssue.version,
      TimeStamp: ezpayTimestamp(),
      InvoiceTransNo: opts.invoiceTransNo,
      MerchantOrderNo: opts.orderId,
      TotalAmt: opts.totalAmount,
      TransNum: opts.transNum,
      ...opts.providerOptions,
    };
    this.validate(assertValidTouchIssuePayload, postData);
    const { result, raw } = await ezpayRequest(this.config, ENDPOINTS.touchIssue.path, postData);
    this.verifyIssueCheckCode(result);
    return {
      invoiceNumber: String(result.InvoiceNumber ?? ""),
      invoiceDate: parseTaipeiDate(result.CreateTime),
      randomCode: String(result.RandomNum ?? ""),
      orderId: String(result.MerchantOrderNo ?? opts.orderId),
      totalAmount: parseResponseAmount(result.TotalAmt, opts.totalAmount),
      status: InvoiceStatus.ISSUED,
      raw,
    };
  }

  async void(input: VoidInvoiceInput): Promise<VoidInvoiceResult> {
    const parsed = parseInput(voidInvoiceInputSchema, input, "ezpay");
    const postData = {
      RespondType: this.respondType(),
      Version: ENDPOINTS.void.version,
      TimeStamp: ezpayTimestamp(),
      InvoiceNumber: parsed.invoiceNumber,
      InvalidReason: parsed.reason,
      ...parsed.providerOptions,
    };
    this.validate(assertValidVoidPayload, postData);
    const { raw } = await ezpayRequest(this.config, ENDPOINTS.void.path, postData);
    return { invoiceNumber: parsed.invoiceNumber, status: InvoiceStatus.VOIDED, raw };
  }

  async allowance(input: AllowanceInput): Promise<AllowanceResult> {
    const parsed = parseInput(allowanceInputSchema, input, "ezpay");
    const opts = (parsed.providerOptions ?? {}) as Record<string, unknown>;
    // ezPay keys an allowance off the invoice number + the invoice's order no.
    // Callers pass that as `merchantOrderNo`; the `allowanceId` fallback only
    // matches when the two are the same, otherwise ezPay answers INV20006.
    const merchantOrderNo = (opts.merchantOrderNo as string) ?? parsed.allowanceId;

    const postData = {
      RespondType: this.respondType(),
      Version: ENDPOINTS.allowance.version,
      TimeStamp: ezpayTimestamp(),
      InvoiceNo: parsed.invoiceNumber,
      MerchantOrderNo: merchantOrderNo,
      ItemName: parsed.items.map((i) => i.description).join("|"),
      ItemCount: parsed.items.map((i) => i.quantity).join("|"),
      ItemUnit: parsed.items.map((i) => i.unit ?? "個").join("|"),
      ItemPrice: parsed.items.map((i) => i.unitPrice).join("|"),
      ItemAmt: parsed.items.map((i) => i.amount).join("|"),
      ItemTaxAmt: allocateItemTax(parsed.items, parsed.amount.taxAmount).join("|"),
      TotalAmt: parsed.amount.salesAmount + parsed.amount.taxAmount,
      BuyerEmail: opts.buyerEmail as string | undefined,
      Status: (opts.status as string) ?? "1", // 立即確認折讓
      ...(opts.extra as Record<string, unknown> | undefined),
    };
    this.validate(assertValidAllowancePayload, postData);
    const { result, raw } = await ezpayRequest(this.config, ENDPOINTS.allowance.path, postData);
    return {
      allowanceNumber: String(result.AllowanceNo ?? ""),
      invoiceNumber: parsed.invoiceNumber,
      allowanceDate: new Date(),
      totalAmount: parsed.amount.totalAmount,
      raw,
    };
  }

  async voidAllowance(input: VoidAllowanceInput): Promise<VoidAllowanceResult> {
    const parsed = parseInput(voidAllowanceInputSchema, input, "ezpay");
    const postData = {
      RespondType: this.respondType(),
      Version: ENDPOINTS.voidAllowance.version,
      TimeStamp: ezpayTimestamp(),
      AllowanceNo: parsed.allowanceNumber,
      InvalidReason: parsed.reason ?? "作廢折讓",
      ...parsed.providerOptions,
    };
    this.validate(assertValidVoidAllowancePayload, postData);
    const { raw } = await ezpayRequest(this.config, ENDPOINTS.voidAllowance.path, postData);
    return { allowanceNumber: parsed.allowanceNumber, raw };
  }

  /**
   * ezPay 觸發確認/取消折讓: confirm (`CONFIRM`) or cancel (`CANCEL`) a held
   * allowance created with `Status=0`. A confirmed allowance is uploaded the
   * next day; once confirmed it can no longer be cancelled (use
   * {@link EzpayProvider.voidAllowance} to void an uploaded one instead).
   */
  async triggerAllowance(opts: TriggerAllowanceInput): Promise<AllowanceResult> {
    const postData = {
      RespondType: this.respondType(),
      Version: ENDPOINTS.allowanceTouch.version,
      TimeStamp: ezpayTimestamp(),
      AllowanceStatus: opts.action === "CANCEL" ? "D" : "C",
      AllowanceNo: opts.allowanceNumber,
      MerchantOrderNo: opts.orderId,
      TotalAmt: opts.totalAmount,
      ...opts.providerOptions,
    };
    this.validate(assertValidAllowanceTouchPayload, postData);
    const { result, raw } = await ezpayRequest(
      this.config,
      ENDPOINTS.allowanceTouch.path,
      postData,
    );
    return {
      allowanceNumber: String(result.AllowanceNo ?? opts.allowanceNumber),
      invoiceNumber: opts.invoiceNumber ?? "",
      allowanceDate: new Date(),
      totalAmount: opts.totalAmount,
      raw,
    };
  }

  /** Build the validated `invoice_search` PostData_ from a unified query input. */
  private buildSearchPostData(
    input: QueryInvoiceInput,
  ): Record<string, string | number | undefined> {
    const parsed = parseInput(queryInvoiceInputSchema, input, "ezpay");
    const opts = (parsed.providerOptions ?? {}) as Record<string, unknown>;
    // ezPay supports two lookups: by invoice number + random code (SearchType 0),
    // or by order number + total amount (SearchType 1).
    const byInvoice = Boolean(parsed.invoiceNumber);
    const lookup: Record<string, string | number | undefined> = byInvoice
      ? {
          SearchType: "0",
          InvoiceNumber: parsed.invoiceNumber,
          RandomNum: opts.randomNum as string | undefined,
          MerchantOrderNo: parsed.orderId ?? (opts.merchantOrderNo as string) ?? "",
          TotalAmt: opts.totalAmt as number | undefined,
        }
      : {
          SearchType: "1",
          MerchantOrderNo: parsed.orderId,
          TotalAmt: opts.totalAmt as number | undefined,
          InvoiceNumber: opts.invoiceNumber as string | undefined,
          RandomNum: opts.randomNum as string | undefined,
        };
    // DisplayFlag=1 hands the result page to ezPay (browser Form POST flow).
    if (opts.displayFlag !== undefined) lookup.DisplayFlag = String(opts.displayFlag);

    const fullPostData = {
      RespondType: this.respondType(),
      Version: ENDPOINTS.search.version,
      TimeStamp: ezpayTimestamp(),
      ...lookup,
    };
    this.validate(assertValidSearchPayload, fullPostData);
    return fullPostData;
  }

  async query(input: QueryInvoiceInput): Promise<QueryInvoiceResult> {
    const parsed = parseInput(queryInvoiceInputSchema, input, "ezpay");
    const fullPostData = this.buildSearchPostData(input);
    const { result, raw } = await ezpayRequest(this.config, ENDPOINTS.search.path, fullPostData);
    const uploadStatus = deriveEzpayUploadStatus(result);

    return {
      invoiceNumber: String(result.InvoiceNumber ?? parsed.invoiceNumber ?? ""),
      invoiceDate: parseTaipeiDate(result.CreateTime),
      randomCode: String(result.RandomNum ?? ""),
      orderId: result.MerchantOrderNo ? String(result.MerchantOrderNo) : parsed.orderId,
      status: deriveStatus(result),
      ...(uploadStatus ? { uploadStatus } : {}),
      amount: {
        salesAmount: Number(result.Amt ?? 0),
        taxAmount: Number(result.TaxAmt ?? 0),
        totalAmount: Number(result.TotalAmt ?? 0),
      },
      buyer: {
        name: result.BuyerName ? String(result.BuyerName) : undefined,
        ubn:
          result.BuyerUBN && result.BuyerUBN !== "0000000000" ? String(result.BuyerUBN) : undefined,
        email: result.BuyerEmail ? String(result.BuyerEmail) : undefined,
      },
      items: [],
      raw,
    };
  }

  /**
   * 手機條碼驗證: check a mobile-barcode carrier (手機條碼) is registered at 財政部.
   * Resolves `true` when it exists. The `/XXXXXXX` format is checked first
   * (unless `validatePayload` is disabled).
   */
  async validateMobileBarcode(barcode: string): Promise<boolean> {
    if (this.config.validatePayload !== false && !isValidMobileBarcode(barcode)) {
      throw new InvoiceError(`Invalid mobile barcode format: ${barcode}`, {
        provider: "ezpay",
        code: InvoiceErrorCode.VALIDATION,
        rawMessage: "CellphoneBarcode must be '/' followed by 7 of [0-9A-Z.+-]",
      });
    }
    const { exists } = await ezpayCarrierCheck(this.config, ENDPOINTS.checkBarcode.path, {
      CellphoneBarcode: barcode,
    });
    return exists;
  }

  /**
   * 愛心碼驗證: check a donation (愛心碼/捐贈碼) is registered at 財政部. Resolves
   * `true` when it exists. The 3–7 digit format is checked first (unless
   * `validatePayload` is disabled).
   */
  async validateLoveCode(loveCode: string): Promise<boolean> {
    if (this.config.validatePayload !== false && !/^\d{3,7}$/.test(loveCode)) {
      throw new InvoiceError(`Invalid love code format: ${loveCode}`, {
        provider: "ezpay",
        code: InvoiceErrorCode.VALIDATION,
        rawMessage: "LoveCode must be 3–7 digits",
      });
    }
    const { exists } = await ezpayCarrierCheck(this.config, ENDPOINTS.checkLoveCode.path, {
      LoveCode: loveCode,
    });
    return exists;
  }
}

/** Create an ezPay-backed {@link InvoiceProvider}. */
export function createEzpayProvider(config: EzpayConfig): EzpayProvider {
  return new EzpayProvider(config);
}

// --- helpers ---------------------------------------------------------------

function carrierFields(carrier?: Carrier): Record<string, string | undefined> {
  if (!carrier) return {};
  return { CarrierType: CARRIER_TYPE[carrier.type], CarrierNum: carrier.code };
}

/** Unified TaxType → ezPay TaxType (1 應稅 / 2 零稅率 / 3 免稅; 9 混合 handled per-item). */
export const ezpayTaxType = taxTypeToCode;

/** ezPay TaxRate is a percentage without `%` (e.g. 5); zero/free → 0. */
export function ezpayTaxRate(taxType: TaxType, taxRate?: number): number {
  if (taxType === "ZERO_RATED" || taxType === "TAX_FREE") return 0;
  return Math.round((taxRate ?? 0.05) * 100);
}

/**
 * Per-line 稅額 for `allowance_issue`'s `ItemTaxAmt`, summing to the
 * allowance's `taxAmount` with every line `>= 0`. Uses largest-remainder
 * (Hamilton) allocation weighted by each taxable line's amount so small or
 * split allowances never drift from `TotalAmt` or produce negative line taxes.
 */
function allocateItemTax(
  items: ReadonlyArray<{ amount: number; taxType?: TaxType }>,
  taxAmount: number,
): number[] {
  if (taxAmount <= 0) return items.map(() => 0);

  const weights = items.map((i) =>
    i.taxType === "TAX_FREE" || i.taxType === "ZERO_RATED" ? 0 : Math.max(0, i.amount),
  );
  const totalWeight = weights.reduce((a, b) => a + b, 0);
  if (totalWeight === 0) {
    const out = items.map(() => 0);
    if (out.length > 0) out[out.length - 1] = taxAmount;
    return out;
  }

  const shares = weights.map((w, idx) => {
    const exact = (taxAmount * w) / totalWeight;
    const floor = Math.floor(exact);
    return { idx, floor, frac: exact - floor };
  });
  const perLine = shares.map((s) => s.floor);
  const remainder = taxAmount - perLine.reduce((a, b) => a + b, 0);
  const byFrac = [...shares].sort((a, b) => b.frac - a.frac || a.idx - b.idx);
  for (let i = 0; i < remainder; i++) {
    perLine[byFrac[i]!.idx]! += 1;
  }
  return perLine;
}

/**
 * ezPay `invoice_search` → unified status. `InvoiceStatus` is `"1"` for an issued
 * invoice and `"2"` once it is voided, on both lookup types; an allowance leaves
 * it at `"1"` (verified live on the test host 2026-11-24, issue #13; the
 * cross-border adapter maps the same field the same way). The merchant backend
 * lists `0` as 待開立 and `3` as 預約開立 — neither is a void, and the unified
 * model has no pending status, so everything other than `2` reads as ISSUED.
 */
function deriveStatus(result: Record<string, unknown>): InvoiceStatus {
  return String(result.InvoiceStatus ?? "") === "2" ? InvoiceStatus.VOIDED : InvoiceStatus.ISSUED;
}

const EZPAY_UPLOAD_STATUS: Record<string, InvoiceUploadStatus> = {
  "0": InvoiceUploadStatus.PENDING,
  "1": InvoiceUploadStatus.UPLOADED,
  "2": InvoiceUploadStatus.UPLOADING,
  "3": InvoiceUploadStatus.FAILED,
  "4": InvoiceUploadStatus.TIMED_OUT,
};

/**
 * ezPay `invoice_search` → normalized upload status (`UploadStatus`:
 * `0` 未上傳 / `1` 已上傳 / `2` 上傳中 / `3` 上傳失敗 / `4` 上傳逾時).
 *
 * `undefined` while `InvoiceStatus` is `0` (待開立) or `3` (預約開立): ezPay
 * answers `UploadStatus: "1"` for these although nothing has been issued
 * (verified live on the test host 2027-01-01, issue #41).
 */
export function deriveEzpayUploadStatus(
  result: Record<string, unknown>,
): InvoiceUploadStatus | undefined {
  const invoiceStatus = String(result.InvoiceStatus ?? "").trim();
  if (invoiceStatus === "0" || invoiceStatus === "3") return undefined;
  return EZPAY_UPLOAD_STATUS[String(result.UploadStatus ?? "").trim()];
}

/**
 * Parse a numeric amount echoed by ezPay (`TotalAmt`), falling back when
 * omitted, empty/blank, or non-numeric while preserving `0` / `"0"`.
 */
function parseResponseAmount(value: unknown, fallback: number): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value === "string" && value.trim() === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}
