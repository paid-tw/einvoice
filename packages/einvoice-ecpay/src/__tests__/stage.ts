import { ECPAY_SANDBOX } from "../config.js";
import { createEcpayProvider, type EcpayProvider } from "../provider.js";

/** ECPay's public stage merchant — never a real one, so recordings are safe to commit. */
export const stageProvider = () => createEcpayProvider({ ...ECPAY_SANDBOX, mode: "TEST" });

export const taipeiDate = (d: Date) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei" }).format(d);

/**
 * `providerOptions` that reach a 字軌 which is in use right now. Which
 * ProductServiceID (if any) the shared sandbox has numbers for changes with the
 * invoice period, so ask instead of hard-coding one (see issue #3).
 */
export async function trackOptions(p: EcpayProvider): Promise<{ productServiceId?: string }> {
  const [year, month] = taipeiDate(new Date()).split("-").map(Number) as [number, number];
  const tracks = await p
    .getInvoiceWordSetting({
      invoiceYear: String(year - 1911),
      term: Math.ceil(month / 2),
      useStatus: "IN_USE",
      invType: "07", // 一般稅額, the only kind these suites issue
    })
    .catch(() => []);
  const track = tracks.find((t) => Number(t.currentNumber) < Number(t.end));
  return track?.productServiceId ? { productServiceId: track.productServiceId } : {};
}
