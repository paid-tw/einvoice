// Pure unified-model → ezReceipt wire-field mappers (no client / no `this`).
import {
  InvoiceError,
  InvoiceErrorCode,
  InvoiceStatus,
  type Buyer,
  type Carrier,
  type InvoiceItem,
  type IssueInvoiceInput,
  type TaxType,
} from "@paid-tw/einvoice";

/** ezReceipt carrierType: 1 會員 / 2 手機條碼 / 3 自然人憑證 / 5 捐贈 / 10 紙本 / 20 境外電商. */
export const CARRIER_TYPE: Record<Carrier["type"], number> = {
  MEMBER: 1,
  MOBILE_BARCODE: 2,
  CITIZEN_CERTIFICATE: 3,
};

/** carrierType for a printed 證明聯 — what a B2C sale with no carrier and no donation gets. */
export const PAPER_CARRIER_TYPE = 10;

/** Unified TaxType → ezReceipt taxType (1 應稅 / 2 零稅率 / 3 免稅). 特種 issues as 應稅 + trCode. */
export function ezreceiptTaxType(taxType: TaxType): number {
  switch (taxType) {
    case "ZERO_RATED":
      return 2;
    case "TAX_FREE":
      return 3;
    default:
      return 1; // TAXABLE / SPECIAL
  }
}

/** Map a unified item → ezReceipt prodList entry. */
export function toProdItem(item: InvoiceItem, input: IssueInvoiceInput): Record<string, unknown> {
  return {
    title: item.description,
    qty: item.quantity,
    sales: item.unitPrice,
    incTax: input.priceMode === "TAX_INCLUSIVE",
    taxType: ezreceiptTaxType(item.taxType ?? input.taxType),
    ...(item.unit ? { unit: item.unit } : {}),
    ...(item.remark ? { remarks: item.remark } : {}),
    // A negative-priced line must be flagged as a discount (mcType 100); otherwise
    // the API rejects the sub-zero price (1057/1062).
    ...(item.unitPrice < 0 || item.amount < 0 ? { mcType: 100 } : {}),
  };
}

/** The carrierInfo for a unified carrier (member id / barcode / cert number). */
export function carrierInfo(carrier: Carrier, buyer: Buyer): string | undefined {
  if (carrier.type === "MEMBER") return carrier.code ?? buyer.email ?? buyer.phone;
  return carrier.code;
}

export function toBuyer(buyer: Buyer, accName: string | undefined): Record<string, unknown> {
  return {
    accName: accName ?? buyer.email ?? buyer.phone,
    name: buyer.name ?? "消費者",
    ...(buyer.address ? { addr: buyer.address } : {}),
    ...(buyer.phone ? { phone: buyer.phone } : {}),
  };
}

/**
 * procState → unified status. Cancelled: 13 作廢, 14 確認作廢 (交換), 16 確認退回
 * (交換 — the platform voids the invoice on confirmation), 30 註銷. 15 退回 is NOT
 * cancelled yet: it still awaits the seller's confirmation.
 */
export function ezreceiptStatus(procState: unknown): InvoiceStatus {
  return ["13", "14", "16", "30"].includes(String(procState))
    ? InvoiceStatus.VOIDED
    : InvoiceStatus.ISSUED;
}

type Row = Record<string, unknown>;

/**
 * The `_model` selector that makes a v1.1 `invoice/view` return what v1.0 returns
 * by default: the 隨機碼, issue time, buyer, and the order's totals + lines.
 */
export const INVOICE_VIEW_MODEL = [
  "+",
  "randNo",
  "invoiceTime",
  "buyer",
  { order: ["+", "itemList"] },
];

/**
 * Is this a v1.1 "data model" object? Accounts opened after 2024-07-01 get v1.1
 * output, which keys an invoice by `id`; v1.0 keys it by `invID`.
 */
export function isModelOutput(r: Row): boolean {
  return r.invID == null && r.id != null;
}

/**
 * Reshape a v1.1 invoice (fetched with {@link INVOICE_VIEW_MODEL}) into the v1.0
 * view layout, so the rest of the adapter reads one shape. `undefined` when the
 * order or some of its lines are missing, which would otherwise read as zero.
 */
export function fromInvoiceModel(r: Row): Row | undefined {
  const order = r.order as Row | null | undefined;
  // Documented as an array; the API actually sends `{ list, entries }`.
  const items = order?.itemList as { list?: Row[]; entries?: number } | null | undefined;
  if (!order || !items?.list || items.list.length < Number(items.entries ?? 0)) return undefined;
  const buyer = (r.buyer ?? {}) as Row;
  const carrier = (r.carrier ?? {}) as Row;
  return {
    ...r,
    invID: r.id,
    orderNo: order.orderNo,
    // Not net of `order.discount`, whatever the Order model says: the invoice, its tax
    // and the v1.0 view all use the undiscounted amount (verified on tryapi).
    salesAmount: order.salesAmount,
    taxAmount: order.taxAmount,
    buyer: { ...buyer, nid: buyer.GUINo ?? carrier.GUINo, email: buyer.emailAddr },
    prodList: items.list.map((line) => ({ ...line, soiID: line.id })),
  };
}

/**
 * Does this item credit the whole line? Amounts may differ by rounding: a
 * tax-inclusive line reads back unrounded (285.7143), but is credited as 286.
 */
const creditsWholeLine = (item: InvoiceItem, line: Row | undefined) =>
  item.quantity === Number(line?.qty) && Math.abs(item.amount - Number(line?.sales)) < 1;

/**
 * The invoice line each allowance item credits, aligned with `items`. Explicit
 * `soiIDs` win; otherwise an item matches the one line with its description. An
 * item that matches no line, or several, is rejected: guessing would file the
 * credit against the wrong goods, and the API has no way to notice.
 */
export function matchInvoiceLines(
  items: InvoiceItem[],
  lines: Row[],
  soiIDs?: Array<string | number>,
): Row[] {
  const reject = (message: string) =>
    new InvoiceError(message, {
      provider: "ezreceipt",
      code: InvoiceErrorCode.VALIDATION,
      rawMessage: message,
    });

  if (soiIDs) {
    if (soiIDs.length !== items.length) {
      throw reject("providerOptions.soiIDs needs one soiID per allowance item");
    }
    return soiIDs.map((soiID) => {
      const line = lines.find((l) => String(l.soiID) === String(soiID));
      if (!line) throw reject(`soiID ${soiID} is not a line of this invoice`);
      return line;
    });
  }

  const sameTitle = (item: InvoiceItem, line: Row | undefined) =>
    item.description.trim() === String(line?.title ?? "").trim();
  // Items that repeat the whole invoice, line by line, pair up by position, so a
  // full credit works even when several lines share a description.
  if (
    items.length === lines.length &&
    items.every((item, i) => sameTitle(item, lines[i]) && creditsWholeLine(item, lines[i]))
  ) {
    return lines;
  }

  const hint = "set providerOptions.soiIDs to choose the lines";
  const matched = items.map((item) => {
    const found = lines.filter((line) => sameTitle(item, line));
    if (found.length !== 1) {
      throw reject(`"${item.description}" matches ${found.length} lines of the invoice; ${hint}`);
    }
    return found[0]!;
  });
  if (new Set(matched).size !== matched.length) {
    throw reject(`several allowance items match the same line of the invoice; ${hint}`);
  }
  return matched;
}

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

/**
 * The tax to credit on each allowance line, given the invoice line each item
 * credits ({@link matchInvoiceLines}). When whole lines are credited and their own
 * tax adds up to the declared `taxAmount` it is used as is, which leaves no tax
 * quota behind; otherwise (a partial credit) the declared tax is split over the
 * taxable lines in proportion to their amounts, in integers that sum exactly.
 */
export function allowanceLineTax(items: InvoiceItem[], lines: Row[], taxAmount: number): number[] {
  const lineTax = items.map((_, i) => Number(lines[i]?.saleTax ?? 0));
  const whole = items.every((item, i) => creditsWholeLine(item, lines[i]));
  if (whole && Math.round(sum(lineTax)) === taxAmount) return lineTax;

  const taxable = items.map((item, i) =>
    item.taxType ? ezreceiptTaxType(item.taxType) === 1 : Number(lines[i]?.taxType ?? 1) === 1,
  );
  const weights = items.map((item, i) => (taxable[i] ? item.amount : 0));
  const base = sum(weights);
  if (base <= 0) return items.map((_, i) => (i === 0 ? taxAmount : 0));

  const exact = weights.map((w) => (taxAmount * w) / base);
  const split = exact.map(Math.floor);
  const byRemainder = exact
    .map((value, i) => ({ i, rest: value - Math.floor(value) }))
    .sort((a, b) => b.rest - a.rest);
  for (const { i } of byRemainder.slice(0, taxAmount - sum(split))) split[i]! += 1;
  return split;
}
