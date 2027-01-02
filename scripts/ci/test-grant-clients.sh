#!/usr/bin/env bash
set -euo pipefail
: "${RUNNER_TEMP:?Use a temporary directory containing generated clients}"
out="$RUNNER_TEMP/studio-grant-clients"
build=$(mktemp -d "$RUNNER_TEMP/wire.XXXXXXXX")
trap 'rm -rf "$build"' EXIT
repo=$PWD
# Compile the generated source from this build, never a published SDK.
node_modules/.bin/tsc --skipLibCheck --target ES2022 --module CommonJS --moduleResolution Node \
  --outDir "$build/ts" "$out/typescript-fetch/index.ts"
(cd "$out/go" && GOPROXY=off go build -o "$build/discovery" "$repo/sdk/v1/examples/discovery.go")
javac -cp "$out/java/target/classes:$out/java/target/lib/*" -d "$build" sdk/v1/examples/Discovery.java
python3 -m pip install --disable-pip-version-check --only-binary=:all: --target "$build/python" -r "$out/python/requirements.txt"
node_modules/.bin/dotenv -e .env -- node --import tsx scripts/ci/verify-grant-clients.ts "$build" "$out" --disposable
