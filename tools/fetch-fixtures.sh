#!/bin/sh
# Optional: fetch third-party KeePass test databases (GPL-licensed data, so not shipped in this repo) and the expected values.
# Needs Python with pykeepass to regenerate expected.json:  pip install pykeepass
set -e
mkdir -p test/fixtures && cd test/fixtures
for f in test3.kdbx test3.key test4.kdbx test4.key test4_aes.kdbx test4_aeskdf.kdbx test4_argon2id.kdbx test4_chacha20.kdbx test4_hex.kdbx test4_hex.key test4_keyx.kdbx test4_keyx.keyx test4_transformed.kdbx test4_aes_uncompressed.kdbx test4_chacha20_uncompressed.kdbx test3_transformed.kdbx; do
  curl -fsSLO "https://github.com/libkeepass/pykeepass/raw/master/tests/$f"
done
echo "Downloaded. Rebuild expected.json with pykeepass (see test/vault.test.mjs for the shape)."
