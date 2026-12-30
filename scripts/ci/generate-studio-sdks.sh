#!/usr/bin/env bash
set -euo pipefail

# Run from the repository root. Never mount the working tree or private env
# files into the generator. Keep the generated sources outside the repository.
: "${RUNNER_TEMP:?Use a fresh temporary directory for generated SDKs}"
out="$RUNNER_TEMP/studio-grant-clients"
mkdir -m 700 "$out"
out=$(realpath "$out")
cp sdk/v1/{openapi.json,contract.proto,README.md} "$out/"
node sdk/v1/build-openapi.mjs "$out/management.json"
protoc -I sdk/v1 --descriptor_set_out="$out/contract.pb" sdk/v1/contract.proto
test -s "$out/contract.pb"

for target in typescript-fetch python go java; do
  docker run --rm --network=none --user "$(id -u):$(id -g)" -e HOME=/tmp -e JAVA_TOOL_OPTIONS=-Duser.home=/tmp \
    -v "$PWD/sdk/v1:/spec:ro" -v "$out:/clients" openapitools/openapi-generator-cli:v7.17.0 \
    generate -i /clients/management.json -g "$target" -o "/clients/$target" \
    --additional-properties=hideGenerationTimestamp=true
done

# Check the operation in implementation sources, independently of generated docs.
for operation in getGrantContract listGrants createGrant getGrant updateGrant deleteGrant watchGrant; do
  python_name=$(printf '%s' "$operation" | sed -E 's/([A-Z])/_\L\1/g')
  grep -rFq --include='*.ts' "$operation(" "$out/typescript-fetch"
  grep -rFq --include='*.py' "def $python_name(" "$out/python"
  grep -rFq --include='*.go' "${operation^}(" "$out/go"
  grep -rFq --include='*.java' "$operation(" "$out/java"
done

# A source-name grep is not enough for Java: it can pass even when the
# generated client does not compile against its declared transport/runtime
# dependencies.  Build the generated client from the exact spec used above.
# Keep this outside the generator container so Maven can resolve the pinned
# dependencies without giving the generator access to the repository network.
if ! command -v mvn >/dev/null; then
  echo 'Maven is required to compile the generated Java SDK' >&2
  exit 1
fi
mvn -q -f "$out/java/pom.xml" -DskipTests package
test -f "$out/java/target"/openapi-java-client-*.jar
PYTHONPYCACHEPREFIX="$RUNNER_TEMP/python-cache" python3 -m compileall -q "$out/python"
# Compile the generated packages, rather than only checking formatting.  This
# catches missing imports and generator/runtime incompatibilities before a
# client is published or downloaded by an integrator.
(cd "$out/go" && GOPROXY=off go build ./...)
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
