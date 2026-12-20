#!/usr/bin/env bash
set -euo pipefail

REPO="${DOCUMENSO_REPO:-darksarkar28-boop/documenso}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GUIDE_FILE="${SCRIPT_DIR}/standing-guide-issue.md"
ISSUE_TITLE="Standing Engineering & Verification Governance Guide"

if ! command -v gh >/dev/null 2>&1; then
  echo "Error: GitHub CLI (gh) is required but not installed." >&2
  exit 1
fi

if [[ ! -f "${GUIDE_FILE}" ]]; then
  echo "Error: Guide markdown file not found at ${GUIDE_FILE}" >&2
  exit 1
fi

echo "Checking for existing standing governance issue on ${REPO}..."
EXISTING_NUMBER="$(
  gh issue list \
    --repo "${REPO}" \
    --state open \
    --search "\"${ISSUE_TITLE}\" in:title" \
    --json number,title \
    --jq ".[] | select(.title == \"${ISSUE_TITLE}\") | .number" \
    | head -n 1
)"

if [[ -n "${EXISTING_NUMBER}" ]]; then
  echo "Updating existing standing governance issue #${EXISTING_NUMBER} on ${REPO}..."
  gh issue edit "${EXISTING_NUMBER}" \
    --repo "${REPO}" \
    --title "${ISSUE_TITLE}" \
    --body-file "${GUIDE_FILE}"
  echo "Updated: https://github.com/${REPO}/issues/${EXISTING_NUMBER}"
else
  echo "Creating standing governance issue on ${REPO}..."
  gh issue create \
    --repo "${REPO}" \
    --title "${ISSUE_TITLE}" \
    --body-file "${GUIDE_FILE}"
fi
