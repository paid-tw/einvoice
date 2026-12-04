// Download 電子發票證明聯 PDFs from the MoF platform, one file per invoice, resumable.
//   NAT_OP_ITEM='<your 1Password item>' bun run nat-export-proofs.ts <fromYm> [toYm]
//   INV_TYPE=1|2   進項 (default) or 銷項.   LAYOUT=A4|A5|A57   (default A4).
//   OUTDIR=/path/to/dir  overrides the output directory (default ./out/nat-proofs).
// Only invoices with a buyer 統編 have a 證明聯 on the platform, so this reads B2B rows only.
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { NatClient, monthChunkRange, proofFileName, proofUnavailableReason, type InvType, type ProofLayout } from "./nat-client.ts";

const YM = /^\d{4}-(0[1-9]|1[0-2])$/;
const fromYm = process.argv[2] ?? "";
const toYm = process.argv[3] ?? fromYm;
const invType = (process.env.INV_TYPE ?? "1") as InvType;
const layout = (process.env.LAYOUT ?? "A4") as ProofLayout;
const OUTDIR = process.env.OUTDIR ?? "./out/nat-proofs";

if (!YM.test(fromYm) || !YM.test(toYm) || fromYm > toYm) throw new Error("usage: bun run nat-export-proofs.ts <fromYm> [toYm]   (YYYY-MM)");
if (invType !== "1" && invType !== "2") throw new Error(`INV_TYPE must be 1 (進項) or 2 (銷項), got ${invType}`);
if (!["A4", "A5", "A57"].includes(layout)) throw new Error(`LAYOUT must be A4, A5 or A57, got ${layout}`);
function writePrivateAtomic(path: string, data: string | Uint8Array): void {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, data, { mode: 0o600 });
  renameSync(tmp, path);
}

function months(a: string, b: string): string[] {
  const out: string[] = [];
  for (let [y, m] = a.split("-").map(Number); `${y}-${String(m).padStart(2, "0")}` <= b; m === 12 ? (y++, (m = 1)) : m++) out.push(`${y}-${String(m).padStart(2, "0")}`);
  return out;
}

const client = await NatClient.login();
try {
  const ban = (await client.authorizedCompany()).ban;
  const side = invType === "1" ? "IN" : "OUT";
  console.log(`logged in ${ban}; 證明聯 ${layout} ${side} ${fromYm}..${toYm} → ${OUTDIR}\n`);
  let done = 0, skipped = 0, unavailable = 0, failed = 0;
  for (const ym of months(fromYm, toYm)) {
    const dir = `${OUTDIR}/${ban}_${side}_${layout}/${ym}`;
    mkdirSync(dir, { recursive: true });
    const { from, to } = monthChunkRange(ym, `${ym}-01`, `${ym}-31`);
    const rows = await client.queryInvoices({ ban, from, to, invType, businessType: "1" });
    let monthDone = 0;
    for (const row of rows) {
      const out = `${dir}/${proofFileName(row)}`;
      if (existsSync(out)) { skipped++; continue; }
      const reason = proofUnavailableReason(row);
      if (reason) { console.log(`${ym}  ${row.invoiceNumber}  (no 證明聯: ${reason})`); unavailable++; continue; }
      try {
        writePrivateAtomic(out, await client.downloadInvoicePdf({ ban, rows: [row], layout, invType }));
        monthDone++;
      } catch (e) {
        console.log(`${ym}  ${row.invoiceNumber}  ERROR ${(e as Error).message.slice(0, 160)}`);
        failed++;
      }
    }
    done += monthDone;
    console.log(`${ym}  ${rows.length} invoice(s), ${monthDone} downloaded`);
  }
  console.log(`\nDONE: ${done} downloaded, ${skipped} already present, ${unavailable} without a 證明聯, ${failed} failed. Dir: ${OUTDIR}`);
  if (failed > 0) process.exitCode = 1;
} finally {
  await client.close();
}
