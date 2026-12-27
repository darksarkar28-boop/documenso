#!/usr/bin/env bash
set -euo pipefail

# Run from the repository root. Never mount the working tree or private env
# files into the generator. Keep the generated sources outside the repository.
: "${RUNNER_TEMP:?Use a fresh temporary directory for generated SDKs}"
out="$RUNNER_TEMP/studio-grant-clients"
mkdir -m 700 "$out"
out=$(realpath "$out")
cp sdk/v1/{openapi.json,contract.proto,README.md} "$out/"
protoc -I sdk/v1 --descriptor_set_out="$out/contract.pb" sdk/v1/contract.proto
test -s "$out/contract.pb"

for target in typescript-fetch python go java; do
  docker run --rm --network=none --user "$(id -u):$(id -g)" -e HOME=/tmp -e JAVA_TOOL_OPTIONS=-Duser.home=/tmp \
    -v "$PWD/sdk/v1:/spec:ro" -v "$out:/clients" openapitools/openapi-generator-cli:v7.17.0 \
    generate -i /spec/openapi.json -g "$target" -o "/clients/$target" \
    --additional-properties=hideGenerationTimestamp=true
done

# Check the operation in implementation sources, independently of generated docs.
grep -rEq --include='*.ts' 'getGrantContract\(' "$out/typescript-fetch"
grep -rEq --include='*.py' 'def get_grant_contract\(' "$out/python"
grep -rEq --include='*.go' 'GetGrantContract\(' "$out/go"
grep -rEq --include='*.java' 'getGrantContract\(' "$out/java"
PYTHONPYCACHEPREFIX="$RUNNER_TEMP/python-cache" python3 -m compileall -q "$out/python"
find "$out/go" -name '*.go' -exec gofmt -l {} + >/dev/null
cat >"$RUNNER_TEMP/client-check.json" <<'JSON'
{
  "compilerOptions": {
    "noEmit": true, "target": "ES2022", "module": "ESNext",
    "moduleResolution": "Bundler", "lib": ["ES2022", "DOM", "DOM.Iterable"],
    "skipLibCheck": true, "types": []
  },
  "include": ["studio-grant-clients/typescript-fetch/**/*.ts"]
}
JSON
node_modules/.bin/tsc -p "$RUNNER_TEMP/client-check.json"
echo 'Generated four discovery clients and compiled the protobuf descriptor.'
