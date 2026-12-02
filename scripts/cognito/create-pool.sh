#!/usr/bin/env bash
# Create one Amazon Cognito user pool for AI Therapist sign-in (ai-therapist-394).
#
#   scripts/cognito/create-pool.sh <stage|prod> <app-url> <domain-prefix>
#   e.g. scripts/cognito/create-pool.sh stage https://ai-therapist.nathanblatter.com byu-ai-therapist-stage
#
# Run it once per environment, with AWS credentials for the STUDY account that
# are allowed to administer Cognito (the app's own runtime policy,
# iam-app-policy.json, is deliberately too narrow to run this). It refuses to
# run if a pool with the same name already exists; it never modifies or
# deletes an existing pool. Settings and the reasons for them are in
# docs/cognito-auth.md. Keep stage and prod identical by changing this file,
# not the console.
#
# The passkey settings (sign-in policy, WebAuthn configuration, ALLOW_USER_AUTH,
# the second callback URL) were added on 2026-12-02 and have not been run from
# this script: the two existing pools were created before them and get the
# same settings from enable-passkeys.sh.
#
# Cost: the Essentials tier is free for the first 10,000 monthly active users
# per account (checked 2026-11-25). Check the pricing page again before running.
set -euo pipefail

ENV_NAME="${1:-}"
APP_URL="${2:-}"
DOMAIN_PREFIX="${3:-}"
REGION="${AWS_REGION:-us-west-1}"
EXPECTED_ACCOUNT="104181502887"

if [[ "$ENV_NAME" != "stage" && "$ENV_NAME" != "prod" ]] || [[ ! "$APP_URL" =~ ^https://[^/]+$ ]] || [[ ! "$DOMAIN_PREFIX" =~ ^[a-z0-9-]+$ ]]; then
  echo "usage: $0 <stage|prod> <https://app-origin, no trailing slash> <domain-prefix>" >&2
  exit 2
fi

export AWS_PAGER=""
ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"
if [[ "$ACCOUNT" != "$EXPECTED_ACCOUNT" ]]; then
  echo "refusing: these credentials are for account $ACCOUNT, not the study account $EXPECTED_ACCOUNT" >&2
  exit 1
fi

POOL_NAME="ai-therapist-$ENV_NAME"
EXISTING="$(aws cognito-idp list-user-pools --region "$REGION" --max-results 60 \
  --query "UserPools[?Name=='$POOL_NAME'].Id" --output text)"
if [[ -n "$EXISTING" ]]; then
  echo "refusing: a pool named $POOL_NAME already exists ($EXISTING)" >&2
  exit 1
fi

echo "==> creating user pool $POOL_NAME in $REGION"
# - Essentials tier: the lowest tier with the hosted managed login.
# - Admin-created accounts only: no self-sign-up. The app links a pool account
#   to its local row by username on the first sign-in, which is only safe when
#   nobody can register a username themselves.
# - Password policy mirrors src/server/utils/passwordPolicy.ts (12 characters,
#   no character-class rules) so the app and the pool accept the same passwords.
# - Usernames are case-sensitive because the app's are.
# - Recovery is admin-only: participants have no email on file.
# - Sign-in policy: a password or a passkey as the first factor. Staff sign in
#   with a passkey, everyone else with a password; the app decides who must
#   use which (docs/cognito-auth.md "Passkeys for staff").
POOL_ID="$(aws cognito-idp create-user-pool --region "$REGION" \
  --pool-name "$POOL_NAME" \
  --user-pool-tier ESSENTIALS \
  --deletion-protection ACTIVE \
  --admin-create-user-config AllowAdminCreateUserOnly=true \
  --username-configuration CaseSensitive=true \
  --policies '{"PasswordPolicy":{"MinimumLength":12,"RequireUppercase":false,"RequireLowercase":false,"RequireNumbers":false,"RequireSymbols":false,"TemporaryPasswordValidityDays":7},"SignInPolicy":{"AllowedFirstAuthFactors":["PASSWORD","WEB_AUTHN"]}}' \
  --account-recovery-setting 'RecoveryMechanisms=[{Priority=1,Name=admin_only}]' \
  --user-pool-tags "project=ai-therapist,env=$ENV_NAME" \
  --query UserPool.Id --output text)"
echo "    pool id: $POOL_ID"

echo "==> role groups"
for ROLE in therapist researcher participant demo caseworker; do
  aws cognito-idp create-group --region "$REGION" --user-pool-id "$POOL_ID" \
    --group-name "$ROLE" --description "AI Therapist role: $ROLE" >/dev/null
done

DOMAIN_HOST="$DOMAIN_PREFIX.auth.$REGION.amazoncognito.com"
echo "==> hosted sign-in domain $DOMAIN_HOST"
aws cognito-idp create-user-pool-domain --region "$REGION" --user-pool-id "$POOL_ID" \
  --domain "$DOMAIN_PREFIX" --managed-login-version 2 >/dev/null

echo "==> passkeys on, authenticator-app codes available and optional"
# After the domain exists: a passkey is bound to the hosted page's own host
# (the relying party), and the device must verify the person (fingerprint,
# face or screen lock), so a passkey is never "something you have" alone.
# Authenticator-app codes stay available and optional; the app no longer
# enrols them, and an account with one switched on cannot use a passkey.
aws cognito-idp set-user-pool-mfa-config --region "$REGION" --user-pool-id "$POOL_ID" \
  --software-token-mfa-configuration Enabled=true \
  --mfa-configuration OPTIONAL \
  --web-authn-configuration "RelyingPartyId=$DOMAIN_HOST,UserVerification=required" >/dev/null

echo "==> app client"
# A server-side client with a secret: only this app's backend exchanges codes.
# Sign-in is the hosted page's authorization-code flow and nothing else.
# ALLOW_USER_AUTH is what lets the hosted page offer a passkey; no direct
# password flow (USER_PASSWORD_AUTH, USER_SRP_AUTH) is allowed.
# aws.cognito.signin.user.admin lets the backend list and delete the passkeys
# of the staff member who just signed in (there are no admin calls for that).
# Two callback URLs: the sign-in callback, and where the hosted "add a
# passkey" page sends the browser back to.
CLIENT_JSON="$(aws cognito-idp create-user-pool-client --region "$REGION" --user-pool-id "$POOL_ID" \
  --client-name "ai-therapist-$ENV_NAME-web" \
  --generate-secret \
  --supported-identity-providers COGNITO \
  --allowed-o-auth-flows-user-pool-client \
  --allowed-o-auth-flows code \
  --explicit-auth-flows ALLOW_REFRESH_TOKEN_AUTH ALLOW_USER_AUTH \
  --allowed-o-auth-scopes openid aws.cognito.signin.user.admin \
  --callback-urls "$APP_URL/api/auth/cognito/callback" "$APP_URL/api/auth/cognito/passkey/done" \
  --logout-urls "$APP_URL/login" \
  --prevent-user-existence-errors ENABLED \
  --enable-token-revocation \
  --id-token-validity 60 --access-token-validity 60 --refresh-token-validity 1 \
  --token-validity-units AccessToken=minutes,IdToken=minutes,RefreshToken=days \
  --output json)"
CLIENT_ID="$(printf '%s' "$CLIENT_JSON" | python3 -c 'import json,sys; print(json.load(sys.stdin)["UserPoolClient"]["ClientId"])')"

echo "==> default look for the hosted page"
aws cognito-idp create-managed-login-branding --region "$REGION" --user-pool-id "$POOL_ID" \
  --client-id "$CLIENT_ID" --use-cognito-provided-values >/dev/null

cat <<OUT

Done. Add these to the $ENV_NAME deployment's .env (never to the repo or CI):

COGNITO_USER_POOL_ID=$POOL_ID
COGNITO_CLIENT_ID=$CLIENT_ID
COGNITO_DOMAIN=https://$DOMAIN_HOST
COGNITO_CLIENT_SECRET=<read it with the command below; it is not printed here>

  aws cognito-idp describe-user-pool-client --region $REGION --user-pool-id $POOL_ID \\
    --client-id $CLIENT_ID --query UserPoolClient.ClientSecret --output text

Pool ARN, for iam-app-policy.json:
  arn:aws:cognito-idp:$REGION:$ACCOUNT:userpool/$POOL_ID
OUT
