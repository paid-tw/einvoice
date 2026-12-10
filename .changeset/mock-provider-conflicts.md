---
"@paid-tw/einvoice": minor
---

`MockProvider` now raises the conflicts real adapters raise, with their
normalized `reason`, so code tested against the mock sees the same failures it
will see in production:

- issuing a second invoice for an `orderId` it has already used rejects with
  `CONFLICT` / `duplicate_order` (it used to issue a new invoice and repoint the
  `orderId` lookup at it);
- a second `void()` carries `reason: "already_voided"`;
- voiding an invoice that has an active allowance rejects with `CONFLICT` /
  `void_blocked_by_allowance` (it used to succeed); voiding the last active
  allowance restores the invoice status to `ISSUED`.

Tests that re-issue the same `orderId` on one mock instance need a fresh
`orderId` or a fresh `MockProvider`.
