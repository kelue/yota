# Test-only code signing keys

**These keys are public. Never use them to sign anything real, and never trust a certificate made from them.** They exist only so the tests can sign and verify Update check responses.

- `pkcs1/` has a private key in the PKCS#1 format (`BEGIN RSA PRIVATE KEY`) that `expo-updates codesigning:generate` writes, plus its public key and a self-signed certificate.
- `pkcs8/` has a private key in the PKCS#8 format (`BEGIN PRIVATE KEY`), plus its public key and a self-signed certificate.

They were made with OpenSSL:

```bash
openssl genrsa -traditional -out pkcs1/private-key.pem 2048
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out pkcs8/private-key.pem
openssl pkey -in <dir>/private-key.pem -pubout -out <dir>/public-key.pem
openssl req -new -x509 -key <dir>/private-key.pem -out <dir>/certificate.pem -days 36500 \
  -subj "/CN=yota TEST ONLY <dir> key, never trust" \
  -addext "keyUsage=critical,digitalSignature" -addext "extendedKeyUsage=critical,codeSigning" \
  -addext "basicConstraints=critical,CA:false"
```
