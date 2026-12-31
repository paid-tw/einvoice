# ezreceipt

`audit-allowances.ts` lists the 折讓單 that `@paid-tw/einvoice-ezreceipt` **0.2.5 and
earlier** may have filed wrongly. It is **read-only**: it can only call login and
`allowance/list`, and refuses any other path before the network.

This is an internal repo tool, not a published package. It needs only bun.

## What went wrong

Those versions paired allowance items with invoice lines by position, and sent each
line's whole tax. So they always credited the *first* lines of the invoice, at full tax,
even when a later line or only part of a line was returned.

## Run it

```bash
export EZRECEIPT_OP_ITEM="<your 1Password item>"   # fields: EZRECEIPT_APP_CODE, _APP_KEY, _ACC_NAME, _PASSWORD
bun run audit-allowances.ts                        # sandbox
bun run audit-allowances.ts --prod                 # production, every active allowance
bun run audit-allowances.ts --prod --from 2026-06-17 --to 2026-12-31
bun run audit-allowances.ts --prod --csv > audit.csv
```

Or set `EZRECEIPT_APPCODE`, `EZRECEIPT_APPKEY`, `EZRECEIPT_ACCNAME` and
`EZRECEIPT_PASSWORD` in the env. `EZRECEIPT_STID` selects a store for partner accounts.

⚠️ **Logging in invalidates the API account's previous token.** A service using the same
account through the SDK logs in again by itself, but one that was given a fixed token stops
working. To avoid the login, pass the current token as `EZRECEIPT_TOKEN`.

## Reading the result

| verdict | meaning |
|---|---|
| `wrong-tax` | The filed tax is off by NT$1 or more for the amount credited. |
| `likely-wrong-line` | The amount is not the credited line's price, but is another line's. |
| `check-line` | The first lines of a longer invoice were credited. That may be right; only your own records can tell. |

- The API does not record which item the caller meant, so a wrong line is never certain.
- `wrong-tax` looks at every allowance, including those issued from the web console.
- Voided allowances are left out. Tax differences under NT$1 count as rounding, and so do
  the few dollars by which one invoice line may absorb the rounding of the total.
- "probably not from the adapter" means the tax is right for a partial credit. Those
  versions always sent the whole line's tax, unless the caller set `itemTax`.
- Exit code 1 means the audit did not finish. It never reports on partial data.

To correct one, void the allowance and issue it again with a fixed version.
