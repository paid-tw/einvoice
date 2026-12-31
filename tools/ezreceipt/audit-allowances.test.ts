import { describe, expect, it } from "bun:test";
import { audit, auditAllowance, isReadOnlyPath, parseArgs, ReadOnlyClient, toCsv } from "./audit-allowances.ts";

const A = { soiID: 1, title: "A", qty: 1, sales: 300, tax: 15 };
const B = { soiID: 2, title: "B", qty: 1, sales: 100, tax: 5 };
const credit = (line: { soiID: number; title: string }, amount: number, tax: number, qty = 1) => ({
  soiID: line.soiID, title: line.title, qty, amount, tax,
});
const verdicts = (...args: Parameters<typeof auditAllowance>) => auditAllowance(...args).map((f) => f.verdict);

describe("auditAllowance", () => {
  it("passes a full credit, and a partial credit with its own tax", () => {
    expect(verdicts([credit(A, 300, 15), credit(B, 100, 5)], [A, B])).toEqual([]);
    expect(verdicts([credit(A, 100, 5)], [A])).toEqual([]);
  });

  it("flags the whole line's tax on a partial credit", () => {
    const [f] = auditAllowance([credit(A, 100, 15)], [A]);
    expect(f).toMatchObject({ verdict: "wrong-tax", expectedTax: 5 });
  });

  it("accepts either rounding of the tax, including unrounded tax-inclusive lines", () => {
    const line = { soiID: 1, title: "x", qty: 3, sales: 285.7143, tax: 14.2857 };
    expect(verdicts([credit(line, 286, 14, 3)], [line])).toEqual([]);
    expect(verdicts([credit(line, 95.2381, 5)], [line])).toEqual([]);
    expect(verdicts([credit(line, 95.2381, 14.2857)], [line])).toEqual(["wrong-tax"]);
  });

  it("does not mistake the rounding of the invoice line's own tax for an error", () => {
    const line = { soiID: 1, title: "x", qty: 1, sales: 1010, tax: 51 }; // exactly 50.5
    expect(verdicts([credit(line, 1010, 50)], [line])).toEqual([]);
    expect(verdicts([credit(line, 1010, 49)], [line])).toEqual(["wrong-tax"]);
  });

  it("does not flag amounts spread evenly over an invoice whose last line absorbed the rounding", () => {
    const [x, y] = [{ ...A, sales: 1500, tax: 75 }, { ...B, sales: 1502, tax: 73 }];
    expect(verdicts([credit(x, 1500, 75), credit(y, 1500, 75)], [x, y])).toEqual([]);
  });

  it("does not ask about a free line that was left out", () => {
    expect(verdicts([credit(A, 300, 15)], [A, { ...B, sales: 0, tax: 0 }])).toEqual([]);
  });

  it("says when the tax rules the old adapter out", () => {
    expect(auditAllowance([credit(A, 100, 5)], [A, B])[0]).toMatchObject({
      verdict: "likely-wrong-line", detail: expect.stringContaining("probably not from the adapter"),
    });
    expect(auditAllowance([credit(A, 300, 15)], [A, B])[0]!.detail).not.toContain("probably");
  });

  it("flags B's price credited to A as a likely wrong line", () => {
    const f = auditAllowance([credit(A, 100, 15)], [A, B]);
    expect(f.map((x) => x.verdict)).toEqual(["wrong-tax", "likely-wrong-line"]);
    expect(f[1]!.detail).toContain('2 "B"');
  });

  it("flags a full credit whose items were in another order", () => {
    expect(verdicts([credit(A, 100, 5), credit(B, 300, 15)], [A, B])).toEqual(["likely-wrong-line", "likely-wrong-line"]);
  });

  it("asks for a manual check when the first line's own price was credited", () => {
    expect(verdicts([credit(A, 300, 15)], [A, B])).toEqual(["check-line"]);
  });

  it("clears a credit that skips the first line: the old adapter could not do that", () => {
    expect(verdicts([credit(B, 100, 5)], [A, B])).toEqual([]);
  });

  it("expects no tax on a zero-rated line", () => {
    const zero = { ...A, tax: 0 };
    expect(verdicts([credit(zero, 100, 0)], [zero])).toEqual([]);
    expect(verdicts([credit(zero, 100, 5)], [zero])).toEqual(["wrong-tax"]);
  });
});

/** A fake API: `handlers` answer by path; every call is recorded. */
function fakeApi(handlers: Record<string, (body: any) => unknown>) {
  const calls: string[] = [];
  const doFetch = async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    calls.push(path);
    return Response.json(handlers[path]!(JSON.parse(init.body as string)));
  };
  return { calls, client: new ReadOnlyClient("https://fake.test", { appCode: "a", appKey: "k", token: "t" }, doFetch) };
}
const ok = (value: unknown) => ({ code: 0, value });
const allowance = (id: number, invoiceLineCount = 1) => ({
  id, awNo: `S${id}`, allowTime: "2026-07-01 10:00:00",
  itemList: { entries: 1, list: [{ title: "A", qty: 1, amount: 100, tax: 15, soldItem: { id: 1 }, invoice: { id: 7 } }] },
  invoices: { entries: 1, list: [{
    id: 7, invNo: "AB1",
    order: { itemList: { entries: invoiceLineCount, list: [{ id: 1, title: "A", qty: 1, sales: 300, saleTax: 15 }] } },
  }] },
});

describe("audit", () => {
  it("reads every page, with nothing but list calls", async () => {
    const { calls, client } = fakeApi({
      "/eInvoice/allowance/list": (b) => ok({ entries: 2, list: [allowance(b._pn)] }),
    });
    const r = await audit(client, {});
    expect(r.checked).toBe(2);
    expect(r.rows.map((x) => [x.awNo, x.verdict])).toEqual([["S1", "wrong-tax"], ["S2", "wrong-tax"]]);
    expect(calls).toEqual(["/eInvoice/allowance/list", "/eInvoice/allowance/list"]);
    expect(toCsv(r.rows)).toContain('"wrong-tax","S1","2026-07-01 10:00:00","AB1","1","A","1","100","15","5"');
  });

  it("reports nothing for an empty account, which the API answers with nulls", async () => {
    const { client } = fakeApi({ "/eInvoice/allowance/list": () => ok({ entries: null, list: null }) });
    expect(await audit(client, {})).toEqual({ checked: 0, customItems: 0, rows: [] });
  });

  it("fails rather than reporting on incomplete data", async () => {
    const list = (rows: unknown[], entries: number) => ({ "/eInvoice/allowance/list": () => ok({ entries, list: rows }) });
    await expect(audit(fakeApi(list([], 3)).client, {})).rejects.toThrow("only 0 of 3");
    await expect(audit(fakeApi(list([allowance(1, 9)], 1)).client, {})).rejects.toThrow("incomplete data for invoice AB1");
  });
});

describe("read-only guard", () => {
  it("refuses every write endpoint before the network", async () => {
    const { calls, client } = fakeApi({});
    for (const p of ["/eInvoice/allowance/void/1", "/eInvoice/allowance/create", "/eInvoice/invoice/void/1", "/eInvoice/invoice/issue"]) {
      expect(isReadOnlyPath(p)).toBe(false);
      await expect(client.read(p, {})).rejects.toThrow("read-only");
    }
    expect(calls).toEqual([]);
  });
});

it("rejects unknown arguments and malformed dates", () => {
  expect(parseArgs(["--prod", "--from", "2026-06-17"])).toEqual({ prod: true, csv: false, from: "2026-06-17" });
  expect(() => parseArgs(["--production"])).toThrow("unknown argument");
  expect(() => parseArgs(["--from", "2026"])).toThrow("YYYY-MM-DD");
});
