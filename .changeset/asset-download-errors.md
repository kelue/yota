---
"@yotajs/core": patch
"@yotajs/cli": patch
---

`verifyUpdateCheck` and `yota verify` now report a network failure while downloading an Asset as a VerificationError that names the Asset key and the URL it was fetched from, without the query string. Before, it surfaced as fetch's bare `TypeError`, and `yota verify` blamed the manifest URL even though the Update check had succeeded.
