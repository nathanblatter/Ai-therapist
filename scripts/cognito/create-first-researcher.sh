#!/usr/bin/env bash
# Create the first researcher account in a new AI Therapist Cognito pool
# (ai-therapist-398, 399).
#
#   scripts/cognito/create-first-researcher.sh <pool-id> <username>
#   scripts/cognito/create-first-researcher.sh <pool-id> <username> --reset
#
# Why this exists: every other account is created from User Management, which
# needs a researcher who can already sign in. In a pool with nobody in it,
# somebody has to be first.
#
# The username must be the username of an existing researcher row in the
# app's `users` table for that environment: the app links a pool account to
# its row by username on the first sign-in, and refuses a pool account that
# has no row. The password is asked for on the terminal and is never an
# argument, so it does not land in shell history or a process list.
#
# Run with the same one-time Cognito admin credentials as create-pool.sh. It
# refuses to run outside the study account, and refuses a username the pool
# already has. On the first sign-in the app asks this account to set up a
# passkey, and the password then stops working (docs/cognito-auth.md,
# "Passkeys for staff").
#
# --reset is for the one case User Management cannot cover: the only
# researcher lost their passkey, so nobody can sign in to reset it. It sets a
# new password for the EXISTING pool user and revokes its tokens; it creates
# and deletes nothing. The app's database must then be told too (the script
# prints the statement): docs/cognito-auth.md, "The only researcher lost
# their passkey".
#
# The password step was run by hand against the stage pool on 2026-12-02; the
# script as a whole has not been run yet (it needs a terminal), and --reset
# (added 2026-12-02) has not been run at all.
set -euo pipefail

POOL_ID="${1:-}"
USERNAME="${2:-}"
MODE="${3:-}"
EXPECTED_ACCOUNT="104181502887"

if [[ ! "$POOL_ID" =~ ^[a-z]{2}(-[a-z]+)+-[0-9]_[A-Za-z0-9]+$ ]] || [[ -z "$USERNAME" ]] || [[ -n "$MODE" && "$MODE" != "--reset" ]]; then
  echo "usage: $0 <pool-id, e.g. us-west-1_AbCdEf123> <username of an existing researcher row> [--reset]" >&2
  exit 2
fi
REGION="${POOL_ID%%_*}"

export AWS_PAGER=""
ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"
if [[ "$ACCOUNT" != "$EXPECTED_ACCOUNT" ]]; then
  echo "refusing: these credentials are for account $ACCOUNT, not the study account $EXPECTED_ACCOUNT" >&2
  exit 1
fi

if aws cognito-idp admin-get-user --region "$REGION" --user-pool-id "$POOL_ID" --username "$USERNAME" >/dev/null 2>&1; then
  if [[ "$MODE" != "--reset" ]]; then
    echo "refusing: the pool already has a user named $USERNAME (reset its password from User Management, or, if nobody can sign in to do that, run this again with --reset)" >&2
    exit 1
  fi
elif [[ "$MODE" == "--reset" ]]; then
  echo "refusing: --reset is for an existing user, and the pool has none named $USERNAME" >&2
  exit 1
fi

if [[ ! -t 0 ]]; then
  echo "refusing: run this from a terminal so the password can be typed, not piped" >&2
  exit 1
fi
read -r -s -p "Password for $USERNAME (12 characters or more): " PASSWORD
echo
read -r -s -p "Again: " PASSWORD_AGAIN
echo
if [[ "$PASSWORD" != "$PASSWORD_AGAIN" ]]; then
  echo "the two passwords differ; nothing was created" >&2
  exit 1
fi
if (( ${#PASSWORD} < 12 )); then
  echo "the password is shorter than 12 characters; nothing was created" >&2
  exit 1
fi

if [[ "$MODE" == "--reset" ]]; then
  # An existing account: a failed step must never delete it.
  cleanup() {
    echo "a step failed; $USERNAME was not deleted. Check the account before trying again." >&2
  }
else
  echo "==> creating $USERNAME (no invitation is sent)"
  aws cognito-idp admin-create-user --region "$REGION" --user-pool-id "$POOL_ID" \
    --username "$USERNAME" --message-action SUPPRESS >/dev/null

  # From here on, a failure must not leave an account with a temporary password
  # or without a role: delete it again, as the app does.
  cleanup() {
    echo "a step failed; deleting the half-made user $USERNAME" >&2
    aws cognito-idp admin-delete-user --region "$REGION" --user-pool-id "$POOL_ID" --username "$USERNAME" || true
  }
fi
trap cleanup ERR

echo "==> setting the password"
# The password goes to the CLI in a JSON document read from a private
# temporary file, not on the command line (printf is a shell builtin, so it is
# in no process list). Piping the document to file:///dev/stdin does not work:
# AWS CLI 2.38.1 answers "Invalid JSON received" (seen 2026-12-02).
INPUT_FILE="$(umask 077 && mktemp)"
trap 'rm -f "$INPUT_FILE"; cleanup' ERR
printf '%s' "$PASSWORD" \
  | python3 -c 'import json,sys; print(json.dumps({"UserPoolId": sys.argv[1], "Username": sys.argv[2], "Password": sys.stdin.read(), "Permanent": True}))' \
      "$POOL_ID" "$USERNAME" >"$INPUT_FILE"
aws cognito-idp admin-set-user-password --region "$REGION" --cli-input-json "file://$INPUT_FILE" >/dev/null
rm -f "$INPUT_FILE"
trap cleanup ERR
unset PASSWORD PASSWORD_AGAIN

if [[ "$MODE" == "--reset" ]]; then
  echo "==> revoking the tokens the pool has issued to $USERNAME"
  aws cognito-idp admin-user-global-sign-out --region "$REGION" --user-pool-id "$POOL_ID" \
    --username "$USERNAME" >/dev/null
  trap - ERR
  cat <<OUT

Done. $USERNAME has a new password in the pool. One more step, in the app's
database for this environment (replace the name if it contains a quote):

  UPDATE users SET cognito_passkey_enrolled_at = NULL WHERE username = '$USERNAME';

Until that is run the app refuses the password ("this account signs in with
a passkey"). After it, $USERNAME signs in once with the new password
("Use password instead" on the sign-in page), the app removes the old
passkeys and asks for a new one, and the password stops working again.
OUT
  exit 0
fi

echo "==> adding to the researcher group"
aws cognito-idp admin-add-user-to-group --region "$REGION" --user-pool-id "$POOL_ID" \
  --username "$USERNAME" --group-name researcher >/dev/null
trap - ERR

cat <<OUT

Done. $USERNAME can now sign in on the hosted page with this password, once.
The app then asks them to set up a passkey, and the password stops working.
Every other account moves into the pool when a new password is set for it in
User Management.
OUT
