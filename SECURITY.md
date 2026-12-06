# Security policy

yota decides what code runs on your users' phones, so we take security reports seriously.

## Reporting a vulnerability

Report it privately through GitHub: open the repository's **Security** tab and choose **Report a vulnerability**. Please don't open a public issue.

Include what you found, how to reproduce it, and what an attacker could do with it. We'll acknowledge the report within a few days and keep you posted while we work on a fix.

## What's in scope

Anything that could let someone get an app to run code the operator didn't publish, or read things they shouldn't. For example:

- Signature bypasses, or responses that a code-signing client would accept without a valid signature
- Leaks of signing keys or Store credentials (logs, error messages, responses)
- Path traversal or arbitrary reads through proxied Asset delivery
- A Host writing to the Store, or reaching data from another App

## Supported versions

yota is pre-1.0. Only the latest release gets security fixes.
