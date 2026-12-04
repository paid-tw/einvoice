// Offline tests for the 電子發票證明聯 PDF calls. A fake page answers the in-page fetch by
// request instead of running it. All data is fabricated.
import { describe, expect, test } from "bun:test";
import { NatClient, NatProofUnavailableError, proofFileName, proofUnavailableReason } from "../nat-client.ts";

const BAN = "12345678";
type Req = { method: string; url: string; body?: unknown };
type Res = { status: number; ct?: string; contentType?: string; b64?: string; text?: string; alert?: string; alertParams?: string };

function fakeClient(handler: (req: Req) => Res) {
  const reqs: Req[] = [];
  const evaluate = async (_fn: unknown, arg?: Req) => {
    if (!arg) return "2026-12-03";
    reqs.push(arg);
    return { ct: "", contentType: "", b64: "", text: "", ...handler(arg) };
  };
  return { client: NatClient.fromPage({ evaluate } as never, BAN), reqs };
}
const b64 = (s: string) => Buffer.from(s, "latin1").toString("base64");
const rows = [{ token: "t1" }, { token: "t2" }];

describe("NatClient.downloadInvoicePdf", () => {
  test("posts the tokens to /report/pdf/{layout}/{ban}/{count}/{invType} and returns the PDF", async () => {
    const { client, reqs } = fakeClient(() => ({ status: 200, ct: "application/pdf", b64: b64("%PDF-1.5 fake") }));
    const bytes = await client.downloadInvoicePdf({ ban: BAN, rows, layout: "A57", invType: "1" });
    expect(new TextDecoder().decode(bytes)).toBe("%PDF-1.5 fake");
    expect(reqs[0].method).toBe("POST");
    expect(new URL(reqs[0].url).pathname).toBe(`/btb/report/api/btb411w/report/pdf/A57/${BAN}/2/1`);
    expect(reqs[0].body).toEqual(["t1", "t2"]);
  });

  test("defaults to A4 and 進銷項", async () => {
    const { client, reqs } = fakeClient(() => ({ status: 200, b64: b64("%PDF-1.5") }));
    await client.downloadInvoicePdf({ ban: BAN, rows: rows.slice(0, 1) });
    expect(new URL(reqs[0].url).pathname).toEndWith(`/report/pdf/A4/${BAN}/1/0`);
  });

  test("the B2C refusal (204 + alert) throws NatProofUnavailableError naming the invoice", async () => {
    const { client } = fakeClient(() => ({ status: 204, alert: "BTB-BTB411W-0018-W", alertParams: encodeURIComponent('["AB00000001"]') }));
    const err = await client.downloadInvoicePdf({ ban: BAN, rows }).catch((e) => e);
    expect(err).toBeInstanceOf(NatProofUnavailableError);
    expect(err).toMatchObject({ alert: "BTB-BTB411W-0018-W", params: ["AB00000001"] });
  });

  test("a 2xx body that is not a PDF throws instead of being returned as one", async () => {
    const { client } = fakeClient(() => ({ status: 200, ct: "text/html", b64: b64("<html>Just a moment...") }));
    await expect(client.downloadInvoicePdf({ ban: BAN, rows })).rejects.toThrow("not a PDF");
  });

  test("a 400 surfaces the platform's body, and no rows is refused before the network", async () => {
    const { client, reqs } = fakeClient(() => ({ status: 400, ct: "application/problem+json", b64: b64('{"title":"download failed"}') }));
    await expect(client.downloadInvoicePdf({ ban: BAN, rows })).rejects.toThrow("400 (application/problem+json)");
    await expect(client.downloadInvoicePdf({ ban: BAN, rows: [] })).rejects.toThrow("at least one");
    expect(reqs).toHaveLength(1);
  });
});

describe("NatClient PDF jobs", () => {
  test("createInvoicePdfJob puts count before the 統編 (unlike the realtime path)", async () => {
    const { client, reqs } = fakeClient(() => ({ status: 200, text: "" }));
    await client.createInvoicePdfJob({ ban: BAN, rows, layout: "A5", invType: "2" });
    expect(new URL(reqs[0].url).pathname).toBe(`/btb/report/api/btb411w/reportJob/apply/pdf/A5/2/${BAN}/2`);
    expect(reqs[0].body).toEqual(["t1", "t2"]);
  });

  test("listPdfJobs reads /reportJob/pdf and decodes the tokens", async () => {
    const data = Buffer.from(JSON.stringify({ jobType: "2", status: "2", seqNo: 7, reportType: "INV_A4_PDF_REPORT" })).toString("base64");
    const token = `h.${Buffer.from(JSON.stringify({ data })).toString("base64")}.s`;
    const page = { content: [{ token }], last: true, totalElements: 1, totalPages: 1 };
    const { client, reqs } = fakeClient(() => ({ status: 200, contentType: "application/json", text: JSON.stringify(page) }));
    const jobs = await client.listPdfJobs();
    expect(new URL(reqs[0].url).pathname).toBe("/btb/report/api/btb411w/reportJob/pdf");
    expect(jobs).toEqual([expect.objectContaining({ jobType: "2", status: "2", reportType: "INV_A4_PDF_REPORT", token })]);
  });

  test("downloadJob refuses an empty answer", async () => {
    const { client } = fakeClient(() => ({ status: 204, alert: "X-1-W" }));
    await expect(client.downloadJob({ token: "t", jobType: "2" })).rejects.toThrow("empty body with alert X-1-W");
  });
});

describe("proof helpers", () => {
  test("proofUnavailableReason: B2C, void-without-issue and return-without-issue have none", () => {
    expect(proofUnavailableReason({ businessType: "1", buyerId: "87654321", status1TransactionId: "x" })).toBeNull();
    expect(proofUnavailableReason({ businessType: "5", buyerId: "0000000000", status1TransactionId: "x" })).toContain("B2C");
    expect(proofUnavailableReason({ businessType: "1", buyerId: "87654321", status1TransactionId: null, status3TransactionId: "v" })).toContain("作廢");
    expect(proofUnavailableReason({ businessType: "1", buyerId: "87654321", status1TransactionId: null, status5TransactionId: "r" })).toContain("退回");
  });

  test("proofFileName carries the date, and marks a voided copy", () => {
    expect(proofFileName({ invoiceNumber: "AB00000001", invoiceDate: "20261115", extStatus: "2" })).toBe("AB00000001_20261115.pdf");
    expect(proofFileName({ invoiceNumber: "AB00000001", invoiceDate: "20261115", extStatus: "4" })).toBe("AB00000001_20261115_void.pdf");
  });
});
