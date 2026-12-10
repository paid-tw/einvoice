---
"@paid-tw/einvoice-ezpay": patch
---

`allowance()` now sends a non-negative per-line `ItemTaxAmt` that adds up to the
input's `amount.taxAmount`. Each line used to be rounded on its own
(`Math.round(amount * taxRate)`), which drifts from the summary on small or
split amounts: a 10-TWD allowance (10 + 0) went out as `ItemAmt` 10 +
`ItemTaxAmt` 1 against `TotalAmt` 10. It now uses largest-remainder (Hamilton)
allocation weighted by taxable line amount so every line stays `>= 0` and sums
to `amount.taxAmount`. A caller-supplied `providerOptions.extra.ItemTaxAmt` still
overrides it.
