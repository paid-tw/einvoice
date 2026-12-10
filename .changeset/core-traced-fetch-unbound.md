---
"@paid-tw/einvoice": patch
---

`tracedFetch` now calls the fetch unbound. It used to call `ctx.fetch(url, init)`,
which runs the function with `this` set to the context object; Cloudflare Workers
rejects the global `fetch` called that way (`TypeError: Illegal invocation`), so
every adapter that routes through `tracedFetch` failed on Workers unless the
caller passed its own `fetch` wrapper in the config.
