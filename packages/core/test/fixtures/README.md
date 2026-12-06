# Test fixtures

## `expo-export/`

A small synthetic `expo export` output. It has the same layout as the real thing, but none of the files are real:

- `metadata.json` lists a bundle per Platform and the Assets each Platform uses, in the format `expo export` writes.
- `_expo/static/js/{ios,android}/entry-<md5>.hbc` are the bundles. They start with the Hermes bytecode magic number and are otherwise plain text. They are not runnable.
- `assets/<md5>` are a 1×1 PNG and a stand-in font that starts with the TrueType version tag. Like `expo export`, each Asset file is named by the MD5 hex of its bytes and has no extension. Its extension is in `metadata.json`.

If you change a file, rename it to the MD5 of its new bytes and update `metadata.json`. Tests compute every expected hash and key from the bytes on disk with `node:crypto`, so they don't need editing.
