---
"@paid-tw/einvoice-ecpay": patch
---

`query` reports `uploadStatus: "UPLOADED"` only when `IIS_Turnkey_Status` is `C`. An empty or undocumented value with `IIS_Upload_Status: "1"` now leaves `uploadStatus` out instead of counting as a confirmed upload.
