import { InvoiceError, InvoiceErrorCode, InvoiceErrorReason, tracedFetch } from "@paid-tw/einvoice";
import { type EzpayConfig, resolveBaseUrl } from "./config.js";
import { decryptPostData, encryptPostData, makeCheckValue } from "./crypto.js";

/** Raw ezPay response envelope (RespondType=JSON). */
export interface EzpayResponse {
  /** "SUCCESS" on success; otherwise an error code (e.g. "INV10013"). */
  Status: string;
  Message: string;
  /** A JSON string (parsed by the client) on success. */
  Result?: string | Record<string, unknown>;
}

export interface EzpayResult {
  status: string;
  message: string;
  /** Parsed `Result` object. */
  result: Record<string, unknown>;
  raw: EzpayResponse;
}

/** Unix timestamp (seconds) for the `TimeStamp` field. */
export function ezpayTimestamp(): number {
  return Math.floor(Date.now() / 1000);
}

/**
 * Send a PostData_ params object to an ezPay endpoint: AES-encrypt it, POST
 * `{ MerchantID_, PostData_ }` as form-urlencoded, and parse the JSON envelope.
 * Throws an {@link InvoiceError} when `Status !== "SUCCESS"`.
 */
export async function ezpayRequest(
  config: EzpayConfig,
  path: string,
  postData: Record<string, string | number | undefined>,
): Promise<EzpayResult> {
  const baseUrl = resolveBaseUrl(config);
  const doFetch = config.fetch ?? fetch;
  const body = new URLSearchParams({
    MerchantID_: config.merchantId,
    PostData_: encryptPostData(postData, config.hashKey, config.hashIV),
  });

  let res: Response;
  try {
    res = await tracedFetch(
      { provider: "ezpay", debug: config.debug, fetch: doFetch },
      `${baseUrl}${path}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
        signal: config.timeoutMs ? AbortSignal.timeout(config.timeoutMs) : undefined,
      },
    );
  } catch (cause) {
    throw new InvoiceError("ezPay request failed", {
      provider: "ezpay",
      code: InvoiceErrorCode.NETWORK,
      cause,
    });
  }

  let json: EzpayResponse;
  try {
    json = (await res.json()) as EzpayResponse;
  } catch (cause) {
    throw new InvoiceError("ezPay returned a non-JSON response", {
      provider: "ezpay",
      code: InvoiceErrorCode.PROVIDER,
      rawCode: String(res.status),
      cause,
    });
  }

  if (json.Status !== "SUCCESS") {
    throw new InvoiceError(json.Message || "ezPay returned an error", {
      provider: "ezpay",
      code: mapEzpayError(json.Status, json.Message),
      reason: ezpayErrorReason(json.Status),
      rawCode: json.Status,
      rawMessage: json.Message,
      raw: json,
    });
  }

  const result =
    typeof json.Result === "string"
      ? (JSON.parse(json.Result || "{}") as Record<string, unknown>)
      : ((json.Result ?? {}) as Record<string, unknown>);

  return { status: json.Status, message: json.Message, result, raw: json };
}

export interface CarrierCheckResult {
  /** Whether the barcode / love code exists (財政部 `IsExist=Y`). */
  exists: boolean;
  /** The decrypted Result fields, keyed verbatim (echoed code casing varies). */
  fields: Record<string, string>;
  raw: EzpayResponse;
}

/**
 * Call a 手機條碼/愛心碼驗證 endpoint (`/Api_inv_application/...`). Unlike the
 * invoice API these take top-level `Version`/`RespondType`/`CheckValue` form
 * fields and return an **AES-encrypted** `Result` (a `&`-joined query string,
 * not JSON). Throws an {@link InvoiceError} when `Status !== "SUCCESS"`.
 */
export async function ezpayCarrierCheck(
  config: EzpayConfig,
  path: string,
  fields: Record<string, string | number>,
): Promise<CarrierCheckResult> {
  const baseUrl = resolveBaseUrl(config);
  const doFetch = config.fetch ?? fetch;
  const postData = encryptPostData(
    { TimeStamp: Math.floor(Date.now() / 1000), ...fields },
    config.hashKey,
    config.hashIV,
  );
  const body = new URLSearchParams({
    MerchantID_: config.merchantId,
    Version: "1.0",
    RespondType: config.respondType ?? "JSON",
    PostData_: postData,
    CheckValue: makeCheckValue(postData, config.hashKey, config.hashIV),
  });

  let res: Response;
  try {
    res = await tracedFetch(
      { provider: "ezpay", debug: config.debug, fetch: doFetch },
      `${baseUrl}${path}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
        signal: config.timeoutMs ? AbortSignal.timeout(config.timeoutMs) : undefined,
      },
    );
  } catch (cause) {
    throw new InvoiceError("ezPay carrier-check request failed", {
      provider: "ezpay",
      code: InvoiceErrorCode.NETWORK,
      cause,
    });
  }

  let json: EzpayResponse;
  try {
    json = (await res.json()) as EzpayResponse;
  } catch (cause) {
    throw new InvoiceError("ezPay returned a non-JSON response", {
      provider: "ezpay",
      code: InvoiceErrorCode.PROVIDER,
      rawCode: String(res.status),
      cause,
    });
  }

  if (json.Status !== "SUCCESS") {
    throw new InvoiceError(json.Message || "ezPay returned an error", {
      provider: "ezpay",
      code: mapEzpayError(json.Status, json.Message),
      reason: ezpayErrorReason(json.Status),
      rawCode: json.Status,
      rawMessage: json.Message,
      raw: json,
    });
  }

  // Result is AES-encrypted; decrypt then parse the `&`-joined key=value pairs.
  const decrypted = decryptPostData(String(json.Result ?? ""), config.hashKey, config.hashIV);
  const fieldsOut = Object.fromEntries(new URLSearchParams(decrypted)) as Record<string, string>;
  // IsExist casing is stable, but the echoed code key varies (LoveCode vs
  // Lovecode), so read IsExist case-insensitively to be safe.
  const isExist = Object.entries(fieldsOut).find(([k]) => k.toLowerCase() === "isexist")?.[1];
  return { exists: isExist === "Y", fields: fieldsOut, raw: json };
}

/**
 * ezPay's "no invoice numbers left for this period" message. Observed live on
 * cinv (2026-11-25, by issuing until the store ran out) as
 * `已無任何本期(6)字軌資料可使用，請確認。` with code `LIB10001`, from both
 * `invoice_issue` (B2C and B2B) and `invoice_touch_issue` — the latter without
 * the trailing `。`. A held invoice (Status=0) is still accepted, since it takes
 * no number until triggered.
 */
const TRACK_EXHAUSTED = /已無.*字軌.*可使用/;

/**
 * Map an ezPay error code onto a normalized {@link InvoiceErrorCode}.
 * Source: the ezPay 技術串接手冊 §九 錯誤代碼.
 *
 * Pass the response `message` too: a store that has run out of 字軌 answers
 * with the generic data-error code `LIB10001`, which only the message tells
 * apart from a real validation failure (issue #15).
 */
export function mapEzpayError(code: string, message?: string): InvoiceErrorCode {
  switch (code) {
    // 查無發票 / 折讓查詢失敗
    case "INV20006":
    case "IAI10002":
      return InvoiceErrorCode.NOT_FOUND;
    // 可開立張數已用罄
    case "INV90006":
      return InvoiceErrorCode.NUMBER_EXHAUSTED;
    // 網路異常 / TimeOut
    case "NOR10001":
    case "KEY10014":
      return InvoiceErrorCode.NETWORK;
    // 24h 重複作廢頻率限制 — transient, retry after the window (was previously
    // swept into the VALIDATION fallthrough; verified live on cinv 2026-07)
    case "LIB10014":
      return InvoiceErrorCode.PROVIDER;
    // 解密錯誤(金鑰不符) / 未申請 / 未簽合約或到期 / 頁面停留超過30分(時間戳)
    case "KEY10002":
    case "KEY10006":
    case "INV90005":
    case "KEY10007":
      return InvoiceErrorCode.AUTH;
    // 自訂編號重覆 / 已作廢過 / 無法作廢(已折讓) / 超過作廢期限 / 未上傳無法作廢 / 上傳失敗不得作廢
    case "LIB10003":
    case "LIB10005":
    case "LIB10007":
    case "LIB10008":
    case "LIB10009":
    case "INV70002":
      return InvoiceErrorCode.CONFLICT;
    // 暫停使用 / 異常終止 / 折讓更新·新增·異常
    case "INV10020":
    case "INV10021":
    case "IAI10003":
    case "IAI10005":
    case "IAI10006":
      return InvoiceErrorCode.PROVIDER;
    // 手機條碼/愛心碼驗證 API: 查詢失敗 (查無此條碼/愛心碼)
    case "API10002":
      return InvoiceErrorCode.NOT_FOUND;
    // 手機條碼/愛心碼驗證 API: 財政部大平台異常終止
    case "CBC10003":
      return InvoiceErrorCode.PROVIDER;
    // 手機條碼/愛心碼驗證 API: 財政部大平台網路連線異常
    case "CBC10004":
      return InvoiceErrorCode.NETWORK;
  }
  // Field / data / amount validation families. KEY/INV/IAI/LIB cover invoice,
  // allowance and void; API/CBC cover the 手機條碼/愛心碼驗證 API.
  if (/^(KEY|INV|IAI|LIB|API|CBC)\d+$/.test(code)) {
    // 字軌用罄 is recoverable (the store adds numbers and the same request
    // succeeds), so it must not read as a caller-input error.
    if (message && TRACK_EXHAUSTED.test(message)) return InvoiceErrorCode.NUMBER_EXHAUSTED;
    // 參數錯誤 in the main manual, but 查無資料 in the 折讓與作廢查詢手冊. cinv
    // answers INV20006 for that today, so this follows the manual only.
    if (code === "IAI10004" && message?.includes("查無資料")) return InvoiceErrorCode.NOT_FOUND;
    return InvoiceErrorCode.VALIDATION;
  }
  return InvoiceErrorCode.PROVIDER;
}

/**
 * Map an ezPay error code onto a normalized {@link InvoiceErrorReason} —
 * the action-oriented axis next to {@link mapEzpayError}'s coarse code.
 * `undefined` when no distinct action applies.
 *
 * Live-verified against cinv (2026-07): LIB10003 duplicate MerchantOrderNo;
 * LIB10007 void refused while allowance history exists; LIB10005 repeat void;
 * LIB10014 24h re-void rate limit; KEY10002 wrong HashKey/IV. LIB10009 (void
 * before the invoice is uploaded) follows the manual, not a live run.
 */
export function ezpayErrorReason(code: string): InvoiceErrorReason | undefined {
  switch (code) {
    case "KEY10002":
      return InvoiceErrorReason.CREDENTIALS_INVALID;
    case "KEY10006":
      return InvoiceErrorReason.NOT_ENROLLED;
    case "INV90005":
      return InvoiceErrorReason.CONTRACT_EXPIRED;
    case "KEY10007":
      return InvoiceErrorReason.STALE_TIMESTAMP;
    case "INV10020":
    case "INV10021":
      return InvoiceErrorReason.ACCOUNT_SUSPENDED;
    case "LIB10003":
      return InvoiceErrorReason.DUPLICATE_ORDER;
    case "LIB10005":
      return InvoiceErrorReason.ALREADY_VOIDED;
    case "LIB10007":
      return InvoiceErrorReason.VOID_BLOCKED_BY_ALLOWANCE;
    case "LIB10008":
      return InvoiceErrorReason.PAST_DEADLINE;
    // 發票已開立，但未上傳至財政部，無法作廢 — the same void goes through once
    // ezPay has uploaded the invoice. From the manual only: cinv uploads at
    // issue time, so this cannot be reproduced on the test host.
    case "LIB10009":
      return InvoiceErrorReason.RETRY_LATER;
    case "LIB10014":
      return InvoiceErrorReason.RATE_LIMITED;
    // Shared by the 手機條碼/愛心碼 check endpoints: the supplied code is not
    // in the MOF registry. (ezPay does not re-validate carriers at issue time,
    // verified live 2026-07, so this only surfaces from the explicit checks.)
    case "API10002":
      return InvoiceErrorReason.CARRIER_NOT_REGISTERED;
  }
  return undefined;
}
