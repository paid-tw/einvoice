---
"@paid-tw/einvoice-ezreceipt": minor
---

Fix results that disagreed with the live ezReceipt API (verified against `tryapi` in both output versions):

- `allowance`: items are matched to invoice lines by description instead of by position, so crediting only the second line no longer credits the first. An item that matches no line, or several, now throws `VALIDATION`; pass `providerOptions.soiIDs` to pick the lines. **Review allowances that credited only some lines of an invoice with earlier versions.**
- `allowance`: a partial credit now files the declared `amount.taxAmount`, split over the lines, instead of each invoice line's full tax. **The API accepted the wrong tax, so review partial allowances issued with earlier versions.**
- `issue`: `randomCode` is now populated (it was always empty) and `invoiceDate` is the date on the invoice, not the time of the call.
- `issue`: with no carrier, 統編 or donation, a paper 證明聯 (carrierType 10) is issued instead of throwing `VALIDATION`.
- `query` / `allowance` / `voidAllowance` / lookups by number: support v1.1 (data model) output, the default for accounts opened after 2024-07-01.
- `query`: `items[].unitPrice` is the unit price instead of the line total, and exchange invoices with a confirmed void or return report `VOIDED`.
- Throttled requests (HTTP 429 / code `-40`) carry `reason: "rate_limited"`.
- `listInvoices`: the `prop` value `"extID"`, which the API rejects, is corrected to `"buyerExtID"`.
