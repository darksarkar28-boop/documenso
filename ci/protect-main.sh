#!/usr/bin/env bash
set -euo pipefail

REPO="${DOCUMENSO_REPO:-darksarkar28-boop/documenso}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RULES_FILE="${SCRIPT_DIR}/main-rules.json"
RULESET_NAME="Protect main (Documenso Verification Gate)"

if ! command -v gh >/dev/null 2>&1; then
  echo "Error: GitHub CLI (gh) is required but not installed." >&2
  exit 1
fi

if [[ ! -f "${RULES_FILE}" ]]; then
  echo "Error: Ruleset file not found at ${RULES_FILE}" >&2
  exit 1
fi

echo "Checking existing rulesets on ${REPO}..."
EXISTING_ID="$(
  gh api "repos/${REPO}/rulesets" \
    --jq ".[] | select(.name == \"${RULESET_NAME}\") | .id" \
    | head -n 1
)"

if [[ -n "${EXISTING_ID}" ]]; then
  echo "Updating existing ruleset (id=${EXISTING_ID}) on ${REPO}..."
  gh api \
    --method PUT \
    -H "Accept: application/vnd.github+json" \
    "repos/${REPO}/rulesets/${EXISTING_ID}" \
    --input "${RULES_FILE}" \
    --jq '{id, name, enforcement, target}'
else
  echo "Creating new ruleset \"${RULESET_NAME}\" on ${REPO}..."
  gh api \
    --method POST \
    -H "Accept: application/vnd.github+json" \
    "repos/${REPO}/rulesets" \
    --input "${RULES_FILE}" \
    --jq '{id, name, enforcement, target}'
fi

echo "Done: main branch protection ruleset is active on ${REPO}."
