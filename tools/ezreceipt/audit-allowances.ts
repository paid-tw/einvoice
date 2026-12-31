// List 折讓單 that @paid-tw/einvoice-ezreceipt <= 0.2.5 may have filed wrongly. READ-ONLY.
//   EZRECEIPT_OP_ITEM='<your 1Password item>' bun run audit-allowances.ts [--prod] [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--csv]
// Those versions paired allowance items with invoice lines by position and sent each
// line's whole tax, so they always credited the FIRST k lines at full tax. See README.md.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";

const HOSTS = { sandbox: "https://tryapi.ezreceipt.cc", prod: "https://api.ezreceipt.cc" };

const LOGIN = "/admin/user/login";
const ALLOWANCE_LIST = "/eInvoice/allowance/list";
/** The only paths this script may call. Everything else is refused before the network. */
export function isReadOnlyPath(path: string): boolean {
  return path === LOGIN || path === ALLOWANCE_LIST;
}

// ---------------------------------------------------------------- detection

export interface InvoiceLine {
  soiID: number;
  title: string;
  qty: number;
  /** Untaxed line TOTAL. */
  sales: number;
  tax: number;
}
export interface CreditedItem {
  /** The invoice line credited; undefined for a custom line, which the adapter never sends. */
  soiID?: number;
  title: string;
  qty: number;
  amount: number;
  tax: number;
}
/**
 * - `wrong-tax`: the filed tax is off by 1 or more for the amount credited.
 * - `likely-wrong-line`: the price credited is not this line's, but is another line's.
 * - `check-line`: fits the old behaviour, but nothing in the data can settle it.
 */
export type Verdict = "wrong-tax" | "likely-wrong-line" | "check-line";
export interface Finding {
  verdict: Verdict;
  item: CreditedItem;
  /** 1-based position of the credited line on the invoice. */
  position: number;
  expectedTax?: number;
  detail: string;
}

const round = (n: number) => Math.round(n * 100) / 100;

/** Does this credit equal `qty` units of the line at the line's own price, within `slack`? */
const fitsPrice = (item: CreditedItem, line: InvoiceLine, slack: number) =>
  line.qty !== 0 && item.qty <= line.qty && Math.abs((line.sales / line.qty) * item.qty - item.amount) <= slack;

/**
 * Invoices are often issued so that one line absorbs the rounding of the whole total
 * (1502 + 73 beside 1500 + 75), so a line's own amounts can be a few dollars off.
 */
const roundingSlack = (line: InvoiceLine) => Math.max(2, line.sales * 0.002);
const isFivePercent = (line: InvoiceLine) =>
  line.tax !== 0 && Math.abs(line.tax - line.sales * 0.05) < Math.max(1, line.sales * 0.005);

/** Check the items one allowance credits on one invoice against that invoice's lines. */
export function auditAllowance(items: CreditedItem[], lines: InvoiceLine[]): Finding[] {
  const credited = items.flatMap((item) => {
    const index = lines.findIndex((l) => l.soiID === item.soiID);
    return index < 0 ? [] : [{ item, index, line: lines[index]! }];
  });
  const findings: Finding[] = [];

  for (const { item, index, line } of credited) {
    const expected = line.sales === 0 ? 0 : (item.amount * line.tax) / line.sales;
    // Under 1 is rounding: the tax may be either neighbouring integer. The line's own
    // tax may be rounded too, so on a 5% line the exact 5% is an equally valid base.
    const bases = isFivePercent(line) ? [expected, item.amount * 0.05] : [expected];
    if (bases.every((base) => Math.abs(item.tax - base) >= 1 - 1e-6)) {
      const whole = Math.abs(item.tax - line.tax) < 0.01 ? " (the whole line's tax)" : "";
      findings.push({
        verdict: "wrong-tax",
        item,
        position: index + 1,
        expectedTax: round(expected),
        detail: `filed tax ${round(item.tax)}${whole}, expected about ${round(expected)}`,
      });
    }
  }

  // The old adapter could only credit lines 1..k. Any other set was picked by soiID.
  const positions = new Set(credited.map((c) => c.index));
  const isPrefix = credited.length === items.length && [...positions].every((i) => i < positions.size);
  if (!isPrefix || lines.length < 2) return findings;

  const hasOtherLines = lines.some((l, i) => !positions.has(i) && l.sales !== 0);
  for (const { item, index, line } of credited) {
    // The old adapter sent the whole line's tax, unless the caller set `itemTax`.
    const note = Math.abs(item.tax - line.tax) >= 1 ? "; the tax is not the whole line's, so probably not from the adapter" : "";
    if (!fitsPrice(item, line, roundingSlack(line))) {
      const others = lines.flatMap((l, i) => (i !== index && fitsPrice(item, l, 0.5) ? [`${i + 1} "${l.title}"`] : []));
      if (others.length) {
        findings.push({
          verdict: "likely-wrong-line",
          item,
          position: index + 1,
          detail: `the amount is not this line's price, but matches line ${others.join(", ")}${note}`,
        });
        continue;
      }
    }
    if (hasOtherLines) {
      findings.push({
        verdict: "check-line",
        item,
        position: index + 1,
        detail: `credits line ${index + 1} of ${lines.length}; confirm this is what was returned${note}`,
      });
    }
  }
  return findings;
}

// ---------------------------------------------------------------- API (read-only)

type Row = Record<string, any>;
export interface Credentials {
  appCode: string;
  appKey: string;
  accName?: string;
  password?: string;
  token?: string;
  stID?: string;
}

const sha1 = (s: string) => createHash("sha1").update(s).digest("hex");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class ReadOnlyClient {
  private token?: string;
  private logins = 0;
  private nextAt = 0;

  constructor(
    private readonly baseUrl: string,
    private readonly creds: Credentials,
    private readonly doFetch: (url: string, init: RequestInit) => Promise<Response> = fetch,
  ) {
    this.token = creds.token;
  }

  private async post(path: string, body: Row): Promise<Row> {
    if (!isReadOnlyPath(path)) throw new Error(`refusing to call ${path}: this script is read-only`);
    // Stay under half of the API's limit (10 requests/s), which the live service shares.
    const wait = this.nextAt - Date.now();
    if (wait > 0) await sleep(wait);
    this.nextAt = Date.now() + 200;
    const res = await this.doFetch(this.baseUrl + path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-deva-appcode": this.creds.appCode,
        "x-deva-appkey": this.creds.appKey,
        "x-deva-locale": "zh",
        "x-deva-graph": "1", // v1.1 output, whichever version the account defaults to
        ...(this.token && path !== LOGIN ? { "x-deva-token": this.token } : {}),
        ...(this.creds.stID ? { "x-deva-stid": this.creds.stID } : {}),
      },
      body: JSON.stringify(body),
    });
    if (res.status === 429) return { code: -40, message: "rate limited" };
    return (await res.json()) as Row;
  }

  private async login(): Promise<void> {
    const { accName, password } = this.creds;
    if (!accName || !password) throw new Error("the token is missing or expired, and there is no account to log in with");
    // Something else is using this account and we keep invalidating each other's token.
    if (++this.logins > 3) throw new Error("the token keeps being invalidated; run this while the account is idle");
    const env = await this.post(LOGIN, { accName, passwd: sha1(sha1(accName) + password) });
    if (env.code !== 0 || !env.token?.token) throw new Error(`login failed: ${env.code} ${env.message ?? ""}`);
    this.token = env.token.token;
  }

  async read(path: string, body: Row): Promise<Row> {
    if (!this.token) await this.login();
    for (let attempt = 0; ; attempt++) {
      const env = await this.post(path, body);
      if (env.code === 0) return env.value ?? {};
      if (env.code === -3 && attempt < 4) await this.login();
      else if (env.code === -40 && attempt < 4) await sleep(15_000);
      else throw new Error(`${path} failed: ${env.code} ${env.message ?? ""}`);
    }
  }
}

/** A `{ list, entries }` collection, refusing a truncated one: a missing line would hide a finding. */
function complete(c: Row | null | undefined, what: string): Row[] {
  const list: Row[] = c?.list ?? [];
  if (!c || list.length < Number(c.entries ?? 0)) throw new Error(`the API returned incomplete data for ${what}`);
  return list;
}

export async function listAllowances(client: ReadOnlyClient, range: { fromTime?: string; toTime?: string }): Promise<Row[]> {
  const rows = new Map<number, Row>();
  for (let page = 1; ; page++) {
    const r = await client.read(ALLOWANCE_LIST, {
      ...range,
      isVoid: 0,
      _pn: page,
      _ps: 100,
      _model: [
        "+",
        { itemList: ["+", { soldItem: ["id"] }, { invoice: ["id"] }] },
        { invoices: ["id", "invNo", { order: ["itemList"] }] }, // every line, credited or not
      ],
    });
    for (const row of r.list ?? []) rows.set(row.id, row);
    const total = Number(r.entries ?? 0);
    if (rows.size >= total) return [...rows.values()];
    if (!r.list?.length) throw new Error(`listed only ${rows.size} of ${total} allowances; run it again`);
  }
}

const toLine = (l: Row): InvoiceLine => ({
  soiID: l.id,
  title: String(l.title ?? ""),
  qty: Number(l.qty ?? 0),
  sales: Number(l.sales ?? 0),
  tax: Number(l.saleTax ?? 0),
});

// ---------------------------------------------------------------- report

export interface ReportRow extends Finding {
  awNo: string;
  allowTime: string;
  invNo: string;
}

export async function audit(client: ReadOnlyClient, range: { fromTime?: string; toTime?: string }) {
  const allowances = await listAllowances(client, range);
  const rows: ReportRow[] = [];
  let customItems = 0;
  for (const aw of allowances) {
    const byInvoice = new Map<number, CreditedItem[]>();
    for (const it of complete(aw.itemList, `allowance ${aw.awNo}`)) {
      if (it.soldItem?.id == null || it.invoice?.id == null) {
        customItems++;
        continue;
      }
      const items = byInvoice.get(it.invoice.id) ?? [];
      items.push({
        soiID: it.soldItem.id,
        title: String(it.title ?? ""),
        qty: Number(it.qty ?? 0),
        amount: Number(it.amount ?? 0),
        tax: Number(it.tax ?? 0),
      });
      byInvoice.set(it.invoice.id, items);
    }
    for (const [invID, items] of byInvoice) {
      const inv = complete(aw.invoices, `allowance ${aw.awNo}`).find((i) => i.id === invID);
      const lines = complete(inv?.order?.itemList, `invoice ${inv?.invNo ?? invID}`).map(toLine);
      for (const f of auditAllowance(items, lines)) {
        rows.push({ awNo: String(aw.awNo ?? aw.id), allowTime: String(aw.allowTime ?? ""), invNo: String(inv!.invNo ?? ""), ...f });
      }
    }
  }
  return { checked: allowances.length, customItems, rows };
}

const COLUMNS = ["verdict", "awNo", "allowTime", "invNo", "position", "title", "qty", "amount", "tax", "expectedTax", "detail"] as const;

export function toCsv(rows: ReportRow[]): string {
  const cell = (v: unknown) => `"${String(v ?? "").replaceAll('"', '""')}"`;
  const lines = rows.map((r) => COLUMNS.map((c) => cell({ ...r.item, ...r }[c])).join(","));
  return "\uFEFF" + [COLUMNS.join(","), ...lines].join("\r\n") + "\r\n"; // BOM: Excel reads it as UTF-8
}

const HEADINGS: Record<Verdict, string> = {
  "wrong-tax": "WRONG TAX — the filed tax does not match the credited amount",
  "likely-wrong-line": "LIKELY WRONG LINE — the amount belongs to another line of the invoice",
  "check-line": "CHECK BY HAND — compare the credited line with your own records",
};

export function toText(rows: ReportRow[]): string {
  return (Object.keys(HEADINGS) as Verdict[])
    .flatMap((verdict) => {
      const group = rows.filter((r) => r.verdict === verdict);
      if (!group.length) return [];
      return [
        `${HEADINGS[verdict]} (${group.length})`,
        ...group.map(
          (r) =>
            `  ${r.awNo}  ${r.allowTime.slice(0, 10)}  invoice ${r.invNo}  "${r.item.title}" × ${r.item.qty}, ` +
            `amount ${round(r.item.amount)}, tax ${round(r.item.tax)}\n      ${r.detail}`,
        ),
        "",
      ];
    })
    .join("\n");
}

// ---------------------------------------------------------------- CLI

const USAGE = "usage: bun run audit-allowances.ts [--prod] [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--csv]";

export function parseArgs(argv: string[]) {
  const out: { prod: boolean; csv: boolean; from?: string; to?: string } = { prod: false, csv: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--prod") out.prod = true;
    else if (a === "--csv") out.csv = true;
    else if (a === "--from" || a === "--to") {
      const v = argv[++i] ?? "";
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new Error(`${a} needs a YYYY-MM-DD date\n${USAGE}`);
      out[a === "--from" ? "from" : "to"] = v;
    } else throw new Error(`unknown argument ${a}\n${USAGE}`);
  }
  return out;
}

function credentials(env = process.env): Credentials {
  let get = (name: string) => env[`EZRECEIPT_${name}`] || undefined;
  if (env.EZRECEIPT_OP_ITEM) {
    const item = JSON.parse(execFileSync("op", ["item", "get", env.EZRECEIPT_OP_ITEM, "--format", "json"], { encoding: "utf8" }));
    const fields = new Map<string, string>(item.fields.map((f: Row) => [String(f.label).replace(/^EZRECEIPT_|_/g, ""), f.value]));
    const fromEnv = get;
    get = (name) => fromEnv(name) ?? fields.get(name);
  }
  const creds = {
    appCode: get("APPCODE") ?? "",
    appKey: get("APPKEY") ?? "",
    accName: get("ACCNAME"),
    password: get("PASSWORD"),
    token: get("TOKEN"),
    stID: env.EZRECEIPT_STID || undefined,
  };
  if (!creds.appCode || !creds.appKey || !(creds.token || (creds.accName && creds.password))) {
    throw new Error("missing credentials: set EZRECEIPT_OP_ITEM, or EZRECEIPT_APPCODE, _APPKEY and either _TOKEN or _ACCNAME + _PASSWORD");
  }
  return creds;
}

async function main(): Promise<void> {
  if (process.argv.includes("--help") || process.argv.includes("-h")) return console.log(USAGE);
  const args = parseArgs(process.argv.slice(2));
  const baseUrl = args.prod ? HOSTS.prod : HOSTS.sandbox;
  console.error(`${args.prod ? "PRODUCTION" : "sandbox"} ${baseUrl} (read-only)`);
  const { checked, customItems, rows } = await audit(
    new ReadOnlyClient(baseUrl, credentials()),
    {
      ...(args.from ? { fromTime: `${args.from} 00:00:00` } : {}),
      ...(args.to ? { toTime: `${args.to} 23:59:59` } : {}),
    },
  );
  if (args.csv) process.stdout.write(toCsv(rows));
  else if (rows.length) console.log("\n" + toText(rows));
  const flagged = new Set(rows.map((r) => r.awNo)).size;
  console.error(`${checked} active allowances checked, ${flagged} to review`);
  if (customItems) console.error(`${customItems} custom items skipped: not tied to an invoice line, so not from the adapter`);
}

if (import.meta.main) {
  main().catch((e) => {
    console.error(`error: ${e instanceof Error ? e.message : e}`);
    process.exitCode = 1;
  });
}
