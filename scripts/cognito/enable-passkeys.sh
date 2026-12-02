#!/usr/bin/env bash
# Turn passkey sign-in on for an EXISTING AI Therapist Cognito pool that was
# created by create-pool.sh before 2026-12-02 (both real pools were).
#
#   scripts/cognito/enable-passkeys.sh <pool-id> <client-id> <app-url>
#   e.g. scripts/cognito/enable-passkeys.sh us-west-1_AbCdEf123 1abc2def3ghi https://ai.byuisresearch.com
#
#   DRY_RUN=1 scripts/cognito/enable-passkeys.sh ...   reads, prints what it would send, changes nothing
#
# What it sets (the same four things create-pool.sh now gives a new pool; the
# reasons are in docs/cognito-auth.md, "Passkeys for staff"):
#
#   1. Pool sign-in policy: first factors PASSWORD and WEB_AUTHN.
#   2. Pool WebAuthn configuration: relying party = the pool's own hosted
#      domain host, user verification required.
#   3. App client: ALLOW_USER_AUTH added to its explicit auth flows.
#   4. App client: <app-url>/api/auth/cognito/passkey/done added to its
#      callback URLs.
#
# update-user-pool and update-user-pool-client RESET every setting they are
# not given. So this script reads the pool and the client first and sends
# every setting back, changed only in the four places above. If the pool or
# the client carries a setting this script does not know how to send back, it
# stops before changing anything rather than lose it.
#
# It prints the fields it touches before and after. Running it twice is safe.
# Run with the same one-time Cognito admin credentials as create-pool.sh. It
# refuses to run outside the study account.
#
# Status: written 2026-12-02 from the settings confirmed by hand on a real
# pool that day, then run against both real pools the same day.
set -euo pipefail

POOL_ID="${1:-}"
CLIENT_ID="${2:-}"
APP_URL="${3:-}"
EXPECTED_ACCOUNT="104181502887"

if [[ ! "$POOL_ID" =~ ^[a-z]{2}(-[a-z]+)+-[0-9]_[A-Za-z0-9]+$ ]] || [[ ! "$CLIENT_ID" =~ ^[A-Za-z0-9]+$ ]] || [[ ! "$APP_URL" =~ ^https://[^/]+$ ]]; then
  echo "usage: $0 <pool-id, e.g. us-west-1_AbCdEf123> <app-client-id> <https://app-origin, no trailing slash>" >&2
  exit 2
fi
REGION="${POOL_ID%%_*}"
DONE_URL="$APP_URL/api/auth/cognito/passkey/done"

export AWS_PAGER=""
ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"
if [[ "$ACCOUNT" != "$EXPECTED_ACCOUNT" ]]; then
  echo "refusing: these credentials are for account $ACCOUNT, not the study account $EXPECTED_ACCOUNT" >&2
  exit 1
fi

# Everything read from AWS and everything sent to it lives in a private
# directory (the client description holds the client secret) and is removed
# on the way out. The secret is never printed and never sent back.
WORK="$(umask 077 && mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

read_state() {
  aws cognito-idp describe-user-pool --region "$REGION" --user-pool-id "$POOL_ID" --output json >"$WORK/pool.json"
  aws cognito-idp get-user-pool-mfa-config --region "$REGION" --user-pool-id "$POOL_ID" --output json >"$WORK/mfa.json"
  aws cognito-idp describe-user-pool-client --region "$REGION" --user-pool-id "$POOL_ID" \
    --client-id "$CLIENT_ID" --output json >"$WORK/client.json"
}

# Prints the touched fields. With "plan" it also writes the three request
# documents, and fails if a setting would be lost.
inspect() {
  python3 - "$1" "$WORK" "$DONE_URL" "$REGION" <<'PY'
import json, sys

mode, work, done_url, region = sys.argv[1:5]
pool = json.load(open(f"{work}/pool.json"))["UserPool"]
mfa = json.load(open(f"{work}/mfa.json"))
client = json.load(open(f"{work}/client.json"))["UserPoolClient"]

# ── the hosted domain: a passkey's relying party ──────────────────────────
if pool.get("CustomDomain"):
    rp_id = pool["CustomDomain"]
elif pool.get("Domain"):
    rp_id = f'{pool["Domain"]}.auth.{region}.amazoncognito.com'
else:
    sys.exit("refusing: the pool has no hosted sign-in domain, so a passkey has nothing to be bound to")

print(f"  pool {pool['Id']} ({pool.get('Name')})")
print("    Policies.SignInPolicy:       ", json.dumps(pool.get("Policies", {}).get("SignInPolicy")))
print("    WebAuthnConfiguration:       ", json.dumps(mfa.get("WebAuthnConfiguration")))
print("    MfaConfiguration:            ", json.dumps(mfa.get("MfaConfiguration")))
print("    SoftwareTokenMfaConfiguration:", json.dumps(mfa.get("SoftwareTokenMfaConfiguration")))
print(f"  app client {client['ClientId']} ({client.get('ClientName')})")
print("    ExplicitAuthFlows:           ", json.dumps(client.get("ExplicitAuthFlows")))
print("    CallbackURLs:                ", json.dumps(client.get("CallbackURLs")))
if mode != "plan":
    sys.exit(0)

# ── update-user-pool: every setting it accepts, as the pool has it now ────
POOL_SENT_BACK = [
    "Policies", "DeletionProtection", "LambdaConfig", "AutoVerifiedAttributes",
    "SmsVerificationMessage", "EmailVerificationMessage", "EmailVerificationSubject",
    "VerificationMessageTemplate", "SmsAuthenticationMessage", "UserAttributeUpdateSettings",
    "MfaConfiguration", "DeviceConfiguration", "EmailConfiguration", "SmsConfiguration",
    "UserPoolTags", "AdminCreateUserConfig", "UserPoolAddOns", "AccountRecoverySetting",
    "UserPoolTier",
]
# Describe-only fields: fixed at creation, or status the pool reports.
POOL_NOT_SETTINGS = {
    "Id", "Name", "Status", "LastModifiedDate", "CreationDate", "SchemaAttributes",
    "UsernameAttributes", "AliasAttributes", "UsernameConfiguration", "EstimatedNumberOfUsers",
    "Domain", "CustomDomain", "Arn", "SmsConfigurationFailure", "EmailConfigurationFailure",
}
# Settings update-user-pool has no parameter for in this CLI (2.38). Checked on
# a real pool 2026-12-02: an update that omits them leaves them as they were.
# That was only observed for the values a new pool gets, so anything else stops
# the script here.
POOL_KEPT_BY_AWS = {
    "AcrConfiguration": {f"Level{n}": {"AcrValue": f"urn:cognito:loa:{n}"} for n in (1, 2, 3, 4)},
    "IssuerConfiguration": {"Type": "ORIGINAL"},
    "KeyConfiguration": {"KeyType": "AWS_OWNED_KEY"},
}
changed = sorted(k for k, v in POOL_KEPT_BY_AWS.items() if k in pool and pool[k] != v)
if changed:
    sys.exit(f"refusing: the pool has non-default settings this script cannot send back: {', '.join(changed)}")
unknown = sorted(set(pool) - set(POOL_SENT_BACK) - POOL_NOT_SETTINGS - set(POOL_KEPT_BY_AWS))
if unknown:
    sys.exit(f"refusing: the pool has settings this script does not know how to keep: {', '.join(unknown)}")

pool_update = {"UserPoolId": pool["Id"], "PoolName": pool["Name"]}
for key in POOL_SENT_BACK:
    if key in pool and pool[key] not in (None, {}, []):
        pool_update[key] = json.loads(json.dumps(pool[key]))
# The mfa-config read is the authority on this one (describe can omit "OFF").
pool_update["MfaConfiguration"] = mfa.get("MfaConfiguration") or pool.get("MfaConfiguration") or "OFF"
# A deprecated twin of Policies.PasswordPolicy.TemporaryPasswordValidityDays
# that describe still returns; the API refuses a request carrying both.
acu = pool_update.get("AdminCreateUserConfig")
if acu and "TemporaryPasswordValidityDays" in pool_update.get("Policies", {}).get("PasswordPolicy", {}):
    acu.pop("UnusedAccountValidityDays", None)
policies = pool_update.setdefault("Policies", {})
factors = list((policies.get("SignInPolicy") or {}).get("AllowedFirstAuthFactors") or ["PASSWORD"])
for factor in ("PASSWORD", "WEB_AUTHN"):
    if factor not in factors:
        factors.append(factor)
policies["SignInPolicy"] = {"AllowedFirstAuthFactors": factors}

# ── set-user-pool-mfa-config: what is there, plus WebAuthn ────────────────
mfa_update = {"UserPoolId": pool["Id"], "MfaConfiguration": pool_update["MfaConfiguration"]}
MFA_SENT_BACK = ["SmsMfaConfiguration", "SoftwareTokenMfaConfiguration", "EmailMfaConfiguration"]
unknown = sorted(set(mfa) - set(MFA_SENT_BACK) - {"MfaConfiguration", "WebAuthnConfiguration"})
if unknown:
    sys.exit(f"refusing: the pool's MFA configuration has settings this script does not know how to keep: {', '.join(unknown)}")
for key in MFA_SENT_BACK:
    if mfa.get(key):
        mfa_update[key] = mfa[key]
mfa_update["WebAuthnConfiguration"] = {"RelyingPartyId": rp_id, "UserVerification": "required"}

# ── update-user-pool-client: every setting, as the client has it now ──────
CLIENT_SENT_BACK = [
    "ClientName", "RefreshTokenValidity", "AccessTokenValidity", "IdTokenValidity",
    "TokenValidityUnits", "ReadAttributes", "WriteAttributes", "ExplicitAuthFlows",
    "SupportedIdentityProviders", "CallbackURLs", "LogoutURLs", "DefaultRedirectURI",
    "AllowedOAuthFlows", "AllowedOAuthScopes", "AllowedOAuthFlowsUserPoolClient",
    "AnalyticsConfiguration", "PreventUserExistenceErrors", "EnableTokenRevocation",
    "EnablePropagateAdditionalUserContextData", "AuthSessionValidity", "RefreshTokenRotation",
]
CLIENT_NOT_SETTINGS = {"UserPoolId", "ClientId", "ClientSecret", "LastModifiedDate", "CreationDate"}
unknown = sorted(set(client) - set(CLIENT_SENT_BACK) - CLIENT_NOT_SETTINGS)
if unknown:
    sys.exit(f"refusing: the app client has settings this script does not know how to keep: {', '.join(unknown)}")
if client.get("UserPoolId") != pool["Id"]:
    sys.exit("refusing: that app client belongs to another pool")

client_update = {"UserPoolId": pool["Id"], "ClientId": client["ClientId"]}
for key in CLIENT_SENT_BACK:
    if key in client and client[key] is not None:
        client_update[key] = json.loads(json.dumps(client[key]))
flows = client_update.setdefault("ExplicitAuthFlows", [])
if "ALLOW_USER_AUTH" not in flows:
    flows.append("ALLOW_USER_AUTH")
callbacks = client_update.setdefault("CallbackURLs", [])
if done_url not in callbacks:
    callbacks.append(done_url)

for name, doc in (("pool-update", pool_update), ("mfa-update", mfa_update), ("client-update", client_update)):
    with open(f"{work}/{name}.json", "w") as f:
        json.dump(doc, f, indent=2, sort_keys=True)
PY
}

echo "==> before"
read_state
inspect plan

if [[ "${DRY_RUN:-}" == "1" ]]; then
  echo
  echo "==> DRY_RUN=1: nothing was changed. These are the three requests it would send:"
  for NAME in pool-update mfa-update client-update; do
    echo "--- $NAME"
    cat "$WORK/$NAME.json"
    echo
  done
  exit 0
fi

echo "==> pool: sign-in policy (every other pool setting sent back unchanged)"
aws cognito-idp update-user-pool --region "$REGION" --cli-input-json "file://$WORK/pool-update.json" >/dev/null

echo "==> pool: WebAuthn configuration"
aws cognito-idp set-user-pool-mfa-config --region "$REGION" --cli-input-json "file://$WORK/mfa-update.json" >/dev/null

echo "==> app client: ALLOW_USER_AUTH and the passkey callback URL (every other client setting sent back unchanged)"
aws cognito-idp update-user-pool-client --region "$REGION" --cli-input-json "file://$WORK/client-update.json" >/dev/null

echo "==> after"
read_state
inspect show

cat <<OUT

Done. Compare "before" and "after" above: only the sign-in policy, the WebAuthn
configuration, ExplicitAuthFlows and CallbackURLs should differ. Nothing in
the deployment's .env changes.
OUT
