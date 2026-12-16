#!/usr/bin/env bash
# Commits a regenerated SDK to the branch regen/openapi and opens (or updates) its pull request.
# Run from the repo root after `codegen/generate.mjs`, the version bump, the build and the tests.
# Env: FORGEJO_TOKEN (org secret ACTIONS_BOT_TOKEN), FORGEJO_URL, REPOSITORY (owner/name), VERSION.
set -euo pipefail

: "${FORGEJO_TOKEN:?FORGEJO_TOKEN (ACTIONS_BOT_TOKEN) is not set}"
: "${FORGEJO_URL:?}" "${REPOSITORY:?}" "${VERSION:?}"
BRANCH=regen/openapi
API="${FORGEJO_URL%/}/api/v1"
AUTH="Authorization: token ${FORGEJO_TOKEN}"
CURL=(curl --retry 5 --retry-all-errors --retry-delay 2 --connect-timeout 10 -fsS)

git config user.name "Tillor SDK bot"
git config user.email "sdk-bot@tillor.eu"
git checkout -B "$BRANCH"
git add -A
git commit -q -m "✨ feat: regenerate from the Tillor OpenAPI spec (v${VERSION})"

REMOTE="${FORGEJO_URL%/}/${REPOSITORY}.git"
git -c "http.extraHeader=${AUTH}" push --force "$REMOTE" "HEAD:refs/heads/${BRANCH}"

SPEC_VERSION="$(jq -r '.info.version // "unknown"' openapi/openapi.json)"
CHANGED="$(git diff --stat HEAD~1 -- openapi/openapi.json | tail -1 || true)"
TITLE="✨ feat: regenerate from the Tillor OpenAPI spec (v${VERSION})"
BODY="$(cat <<MD
The nightly regeneration found a change in the live spec (https://tillor.eu/api/openapi.json, info.version ${SPEC_VERSION}) and rebuilt the SDK with the pinned generator. Build and smoke tests passed on this branch.

The version is bumped to **${VERSION}** (minor). Change it to a major bump before merging when the spec removed or renamed an operation, a field or an enum value.

Spec diff: ${CHANGED:-see Files changed}

Caveats: generated code only; review \`openapi/openapi.json\` for what changed. Merging does not publish: tag \`v${VERSION}\` on main to release.
MD
)"

OWNER="${REPOSITORY%/*}"
NUMBER="$("${CURL[@]}" -H "$AUTH" "${API}/repos/${REPOSITORY}/pulls?state=open&limit=50" \
  | jq -r --arg head "$BRANCH" '[.[] | select(.head.ref == $head)][0].number // empty')"
PAYLOAD="$(jq -n --arg title "$TITLE" --arg body "$BODY" --arg head "$BRANCH" '{title: $title, body: $body, head: $head, base: "main"}')"
if [ -n "$NUMBER" ]; then
  "${CURL[@]}" -X PATCH -H "$AUTH" -H "Content-Type: application/json" -d "$PAYLOAD" "${API}/repos/${REPOSITORY}/pulls/${NUMBER}" >/dev/null
  echo "Updated pull request #${NUMBER} in ${OWNER}"
else
  NUMBER="$("${CURL[@]}" -X POST -H "$AUTH" -H "Content-Type: application/json" -d "$PAYLOAD" "${API}/repos/${REPOSITORY}/pulls" | jq -r .number)"
  echo "Opened pull request #${NUMBER}"
fi
