# Sign-in through Amazon Cognito

Status (2026-12-02): both user pools exist in the study account (us-west-1):

| | Pool id | Hosted page |
|---|---|---|
| Prod | `us-west-1_NfmylVw2s` | `https://byu-ai-therapist.auth.us-west-1.amazoncognito.com` |
| Stage (test pool) | `us-west-1_JgZRfyTOw` | `https://byu-ai-therapist-stage.auth.us-west-1.amazoncognito.com` |

Decided by Nathan 2026-12-02: **stage keeps signing in through Squawk**
(docs/squawk-auth.md); **prod moves to Cognito**. The stage pool is a test pool
for this code, not stage's sign-in. Neither deployment has the `COGNITO_*`
variables yet: prod still runs the legacy login.

Decided by Nathan 2026-12-02: **staff sign in with a passkey**, not a password
and an authenticator code (see "Passkeys for staff"). Participants and demo
accounts keep signing in with a password.

What has run where:

- The sign-in flow and account mirroring ran end to end against the real stage
  pool on 2026-12-02, from a local copy of the app (see "Checked against a
  real pool"). Not on a deployed environment, and not with the narrow
  `iam-app-policy.json` identity.
- The passkey behaviour of the pool (the `amr` claim, the hosted "add a
  passkey" page, the passkey calls) was checked by hand against a real pool
  the same day. **The app's passkey code has only run against mocks**: it was
  written after that check.
- Neither real pool has the passkey settings yet:
  `scripts/cognito/enable-passkeys.sh` applies them and has not been run.
  Both pools have no users, so nothing has to be moved.

## Why

Prod sign-in must not depend on Nathan's personal infrastructure (Squawk runs
alongside his other projects). Cognito is a managed service in the study's own
AWS account, the same account that holds the study data. Decided 2026-11-21 to
25 on ai-therapist-387 and 393:

- Sign-in happens on Cognito's **hosted page**. A password is never typed into
  this app at sign-in.
- Staff (therapist, researcher, caseworker) sign in with a passkey (decided
  2026-12-02; until then the plan was a password and an authenticator-app
  code). Participants and demo accounts sign in with a password.
- No owner passkey. The Essentials tier includes passkeys and is free at this
  size (see Cost).
- Participants have no email on file, so there is no self-service password
  reset: study staff reset a password from User Management.
- One pool for stage and one for prod. Squawk comes out of the app once prod
  has run on Cognito (ai-therapist-400).
- One Cognito **group per role**. The app's `users` table still holds
  organisations, RBAC lookups and foreign keys.

## How it works

1. The browser goes to `GET /api/auth/cognito/start`. The server stores a PKCE
   verifier, a `state` and a `nonce` on the session and redirects to
   `{COGNITO_DOMAIN}/oauth2/authorize` (`response_type=code`,
   `scope=openid aws.cognito.signin.user.admin`, `code_challenge_method=S256`).
2. The person signs in on the hosted page (username first, then a passkey if
   the account has one, otherwise a password). Cognito redirects to
   `GET /api/auth/cognito/callback?code&state`.
3. The server checks `state` (single use, 10 minutes), exchanges the code at
   `{COGNITO_DOMAIN}/oauth2/token` with the verifier, and verifies the **ID
   token** in `src/server/services/cognito.service.ts`: RS256 signature against
   the pool's JWKS, `iss` = this pool, `aud` = this app client, `token_use` =
   `id`, lifetime, and the `nonce` from step 1. No JWT library. The same
   function reads how the person signed in from the token's `amr` claim.
4. The role is the one entry in the token's `cognito:groups` that names an app
   role. No role group, or more than one, refuses the sign-in (`no_role`): the
   app never guesses a role.
5. The local row is found by `users.cognito_sub` (migration 129), or on the
   first sign-in by username (`cognito:username`), and is then linked. A
   username whose row is linked to a different subject is refused
   (`no_account`). If the pool's role differs from `users.role`, the row is
   updated: the pool is the source of roles.
6. A staff role (therapist, researcher, caseworker) gets a session only from a
   passkey sign-in. A staff password sign-in is held for passkey setup, or
   refused: see "Passkeys for staff".
7. The session is established exactly as the legacy login does it: a fresh
   session id, consent and anonymous-session ownership carried over, account
   fields stamped. Staff land on `/admin`, everyone else on `/`.

Sign-out stays `POST /api/auth/logout`. With Cognito configured its answer
also carries `redirect`, the hosted page's `{COGNITO_DOMAIN}/logout` URL; the
browser goes there next, which ends the hosted page's own session and returns
to `/login`. Without that second step the next "sign in" on a shared computer
would silently reuse the last account.

The login page asks `/api/auth/cognito/config` and `/api/auth/squawk/config`
and picks a mode in `src/client/main/lib/signInMode.ts`. In Cognito mode it
shows no form: it hands the browser to `/api/auth/cognito/start`, or, when a
callback sent it back with `?error=`, shows the reason and a button to try
again (never an automatic redirect, which would loop). It also stays for
`?enrol=passkey` (the setup screen) and `?passkey=ready` (the passkey was
saved). The staff deep link from
a crisis page (`/admin#session=...`) is saved before the page leaves, exactly
as under Squawk.

Refusals redirect to `/login?error=<code>` with one of `state_mismatch`,
`sign_in_failed`, `invalid_token`, `no_role`, `no_account`, `server_error`,
`too_many_attempts`, and for staff `passkey_required`, `passkey_setup_needed`,
`setup_expired`. Sign-in starts and callbacks are limited to 300 per
address in 15 minutes (a campus can sit behind one address), the passkey setup
calls to 40.
Nothing Cognito sends is echoed into the URL.

With the `COGNITO_*` variables set, the legacy `POST /api/auth/login` answers
`410` before it looks at the local hash. With them unset (local dev, tests, CI)
nothing changes.

## Passkeys for staff

Decided by Nathan 2026-12-02, replacing the authenticator-app codes built on
2026-11-26 (ai-therapist-396). Built the same day against a mocked AWS client.
**The app code has never run against a real pool**; the pool behaviour it
relies on was checked by hand (see "Checked against a real pool").

The rule: under Cognito a staff account (therapist, researcher, caseworker:
`requiresSecondFactor()` in `src/shared/roles.ts` is the one place the list
lives) only ever gets an app session from a sign-in that used a passkey, for
a passkey that was set up through this app. A password alone never opens a
staff session. Participants and demo accounts sign in with a password, as
before.

How the app knows: the verified ID token's `amr` claim. `["pwd"]` is a
password, `["swk"]` a passkey on a phone or computer, `["hwk"]` a hardware
security key. `verifyIdToken()` reads it where it checks the token's other
claims, and `usedPasskey()` answers from that alone. A token with no `amr`, or
one that is not a list, is a password sign-in: for staff that fails closed.

### Why the password is replaced

A password sign-in still gives the browser a session on Cognito's hosted
page, and that session can open the hosted "add a passkey" page. So as long
as somebody knows a staff account's password, they can add their own passkey
to it. The app therefore makes the password stop existing: once a passkey is
saved it sets the pool password to a long random value that is never logged
or stored. Nobody can sign in with it, type it, or leak it.

### What the callback does

`decideSignIn()` in `src/server/routes/public/cognitoAuth.routes.ts`, after
the account and role are resolved. `users.cognito_passkey_enrolled_at`
(migration 137) records that a passkey was set up through this app.

| Role | Signed in with | Setup on record | Result |
|---|---|---|---|
| staff | passkey | yes | Session. |
| staff | password | no | No session. The sign-in is held for setup: `/login?enrol=passkey`. |
| staff | password | yes | Refused: `/login?error=passkey_required`. After setup nobody knows the password, so this is one set outside the app (the AWS console). |
| staff | passkey | no | Refused: `/login?error=passkey_setup_needed`. See below. |
| participant, demo | either | not read | Session, as before. |

If the setup record cannot be read (database down, migration 137 missing) a
staff sign-in is refused (`server_error`): staff are never let in because a
lookup failed.

The fourth row is stricter than "a passkey is enough", on purpose. The pool
has no admin call to delete a passkey, so after a reset the old device's
passkey still works at the pool until the owner's next setup deletes it. With
this row a reset locks the old passkey out of the app at once. It also covers
a setup whose way back to the app was lost, and a passkey added at the pool
by any other route. In each case the fix is the same: sign in with the
password ("Use password instead" on the hosted page), which starts a setup.

### Setup

1. A held sign-in is not a session. The browser session is replaced by a
   setup state that lasts 15 minutes and holds the access token of that
   sign-in, server-side only. `GET /api/auth/cognito/passkey/status` tells the
   page whether one is pending.
2. `/login?enrol=passkey` explains in one screen
   (`src/client/main/components/PasskeyEnrol.tsx`). "Continue" calls
   `POST /api/auth/cognito/passkey/begin`, which uses the held access token to
   **delete every passkey already on the account**
   (`ListWebAuthnCredentials`, `DeleteWebAuthnCredential`), then answers with
   the hosted page's
   `{COGNITO_DOMAIN}/passkeys/add?client_id=...&redirect_uri={APP_URL}/api/auth/cognito/passkey/done`.
   The delete is what makes a reset real.
3. The person adds a passkey on the hosted page, which sends the browser to
   `GET /api/auth/cognito/passkey/done`. The app does not trust
   `?result=success`: it asks the pool (`ListWebAuthnCredentials`, held token).
   - At least one passkey: the pool password is replaced with a random value
     (`AdminSetUserPassword`), `cognito_passkey_enrolled_at` is set, the
     pool's tokens for the account are revoked (`AdminUserGlobalSignOut`), the
     hold is cleared, `passkey_enrolled` is written to the account audit
     trail, and the browser goes to `/login?passkey=ready`. No session comes
     out of the setup: the person signs in with the new passkey.
   - None (they chose "Not now", or it failed): the hold stays and the browser
     goes back to `/login?enrol=passkey&setup=none`.
   - The pool or the database could not be reached: the hold stays,
     `/login?enrol=passkey&setup=failed`. "Continue" starts over.
   - No hold (expired, or never held): `/login?error=setup_expired`.
4. A hold ends early if, when it is next used, the account already has a
   setup on record, was deleted or renamed, or is no longer staff. A hold
   opened by someone else can therefore not delete the owner's new passkey or
   finish a second setup.
5. "Sign in with your passkey" on `/login?passkey=ready`, and "try again"
   after `passkey_required` or `passkey_setup_needed`, go through
   `GET /api/auth/cognito/restart`: the hosted page's sign-out first, then a
   fresh sign-in. Otherwise a browser the hosted page still remembers would be
   signed in the same way again without being asked.

The access token is the only Cognito token the app ever keeps, only for a held
staff sign-in, only in the server-side session, and it is dropped when the
setup finishes or expires. It is why sign-in requests the
`aws.cognito.signin.user.admin` scope: the two passkey calls are authorised by
that token, not by IAM, and have no admin equivalents.

Other ways into a session follow the same rule. With Cognito on, the invite
links (`/join/:token`, `/join-sandbox/:token`) create a staff account but do
not sign it in: the page goes to `/login` and the person signs in and sets up
a passkey like anyone else. Participant invites still sign the new participant
in.

### Reset (lost device, new device)

A researcher opens the account in User Management ("Reset passkey") and types
a new password for it. That is the whole reset. In
`accounts.service.ts`, **every password set under Cognito clears
`cognito_passkey_enrolled_at` before the pool is given the password**, so "has
a password someone knows" and "has a passkey on record" are never both true.
For a staff account it then revokes the pool's tokens and ends the account's
app sessions. The person signs in once with that password, the setup deletes
the old passkeys, and the password stops working again.

- The researcher passes the password on by whatever channel they trust. It
  works for one setup.
- A researcher can reset their own passkey the same way while still signed in
  (moving to a new laptop). It signs them out.
- If the pool refuses the new password outright, the setup record is put back
  and the passkey still stands. After any other pool failure the record stays
  cleared: set the password again.
- It is written to the account audit trail as `password_changed` and
  `passkey_reset` (`account_audit_log`, migrations 132 and 137) and logged at
  warn level with both usernames. The trail never holds a password, a token or
  an address. Researchers read it under "Recent account changes" in User
  Management (`GET /api/users/audit`).
- There are no backup codes and no second passkey kept in reserve: the reset
  is the recovery path.

### The only researcher lost their passkey

Nobody can sign in to User Management, so the reset is done from outside. With
the one-time Cognito admin rights used for `create-pool.sh`:

1. `scripts/cognito/create-first-researcher.sh <pool-id> <username> --reset`
   and type a new password. It sets the password for the existing pool user
   and revokes its tokens. It creates and deletes nothing.
2. In that environment's database:
   `UPDATE users SET cognito_passkey_enrolled_at = NULL WHERE username = '<username>';`
   and, if the lost device may still be signed in to the app,
   `DELETE FROM user_sessions WHERE sess->>'userId' = '<userid>';`
3. The researcher signs in with the new password ("Use password instead" on
   the hosted page). The app asks for a new passkey and deletes the old ones.

Until step 2 is done the app refuses the password (`passkey_required`): both
steps are needed, in either order.

### Role changes

- Participant or demo promoted to staff: nothing is on record, so the next
  password sign-in is held for setup.
- Staff demoted to participant: they keep signing in with their passkey.
  Their password is a random value nobody knows; if they need one, a
  researcher sets it in User Management (which also clears the passkey
  record, as every password set does).
- An account's app sessions end when it is deleted or its role changes, in
  every sign-in mode: a session otherwise keeps the role it was given for up
  to 24 hours.

### The authenticator-app code that was here

The enrolment built on 2026-11-26 is removed: the
`/api/auth/cognito/totp/*` routes, the `/login?enrol=totp` screen, the
"Reset authenticator app" button and `POST /api/users/:id/reset-authenticator`,
and the `AdminSetUserMFAPreference` call (also dropped from
`iam-app-policy.json`). Nothing was deployed on it and both pools have no
users, so no account has to be moved.

- `users.cognito_totp_enrolled_at` (migration 131) stays in the database and
  is no longer read or written. No migration drops it.
- The pools still allow authenticator-app codes (optional). If an account has
  one switched on in the pool, nothing breaks: Cognito asks for the code after
  the password and the app treats the result as a password sign-in. But
  Cognito refuses passkey sign-in for such an account, so a staff account
  must not have one.
- `account_audit_log` keeps the `authenticator_reset` action for rows already
  written.

### The security settings screen

Admin, MFA says, under Cognito, that the sign-in service handles sign-in:
staff sign in with a passkey and ask a researcher for a reset, everyone else
has a password a researcher can change. It offers nothing to set up. The app's
own `/api/mfa/setup/*`, `/disable` and `/regenerate-backup-codes` answer
`409 managed_by_cognito`: nothing reads the local secret under Cognito, and
confirming with the local password would be a second password check. The
Squawk passkey card is already hidden when Squawk is not configured.

### Known limits

- A new or just-reset staff account is protected by its password alone until
  its owner sets up a passkey, and whoever knows that password can do the
  setup. This is inherent to setup-at-first-sign-in; keep the window short:
  have new staff sign in when the account is made, and reset only on request.
- A researcher can set another staff account's password, which takes the
  account over after one setup. That is the researcher role's existing power
  over accounts; it leaves two audit rows and a warn-level log line, ends the
  target's sessions, and the target's own passkey stops working, so they
  notice.
- The app cannot see passkeys being added. Someone who holds a hosted-page
  session for a staff account that has a setup on record (from a password set
  in the AWS console, or a hosted session that outlived
  `AdminUserGlobalSignOut`, which is unverified, see below) could add a
  passkey at the hosted page directly and sign in with it. Comparing the
  pool's passkey ids with the ones present at setup would close this; it is
  not built.
- The local password hash (`users.password`) is not changed by a passkey
  setup. Nothing reads it under Cognito; after a rollback to the legacy login
  staff sign in with the last password that was set for them.
- A passkey lives on a device or in its vendor's sync (iCloud Keychain, Google
  Password Manager). Whether a synced passkey is acceptable for staff is a
  study decision this code does not make: `UserVerification=required` is all
  the pool enforces.

### Passkeys end to end against a real pool (2026-12-02)

Run the same day the code was written: the app from this branch on a local
port, the stage pool with a temporary app client, a scratch database, and a
headless browser with a virtual platform authenticator (user verification on).
One run of each scenario, two for the first setup. A real phone or laptop
authenticator has not been used yet.

1. Confirmed: `scripts/cognito/enable-passkeys.sh` on both real pools. A
   diff of the full pool, client and MFA descriptions before and after showed
   only the sign-in policy, the WebAuthn configuration, `ExplicitAuthFlows`
   and `CallbackURLs` changed; the client secret did not. The pool settings
   the CLI has no parameter for (`AcrConfiguration`, `IssuerConfiguration`,
   `KeyConfiguration`) were unchanged by the update.
2. Confirmed: first staff sign-in with a password is held (no session,
   `/admin/api/*` answers 401), the setup screen leads to the hosted add
   page, and the hosted page returns to `/api/auth/cognito/passkey/done`
   with the app's session cookie. The setup is recorded, one `passkey_enrolled`
   audit row is written, and there is still no session.
3. Confirmed: `ListWebAuthnCredentials` and `DeleteWebAuthnCredential` from
   the server with the access token of a password sign-in. Not run: a
   password sign-in that also asked for an authenticator code.
4. Confirmed: the 68-character random password is accepted, and the starting
   password is refused by the hosted page afterwards.
5. Confirmed: "Sign in with your passkey" on the ready screen (through
   `/api/auth/cognito/restart`) offers the passkey and opens a staff session.
6. Confirmed, and it matters: after `AdminUserGlobalSignOut` the hosted page's
   own session cookie still signs the browser in silently, as a **password**
   sign-in. The callback refuses it (`passkey_required`), so rule 4 is doing
   real work and is not only defence in depth. Opening `/login` directly
   after a setup, without the button, shows that refusal; "Try signing in
   again" recovers.
7. Confirmed: a second browser that signed in with the starting password
   first and waited cannot add a passkey once the owner has finished. Its app
   hold is over (`enrol_expired`), and the hosted `/passkeys/add` sends it
   straight back with `result=application_error`. It did not get a session.
8. Confirmed: reset. A researcher sets a new password in User Management;
   the setup record is cleared, the staff member's app session ends, their old
   passkey is refused (`passkey_setup_needed`), and a sign-in with the new
   password goes through setup again and ends in a passkey session. Audit
   rows: `password_changed`, `passkey_reset`, `passkey_enrolled`.
9. Confirmed: a participant signs in with a password and sees no setup.

Still open:

1. A real device authenticator, and `hwk` for a hardware security key
   (documented, not seen).
2. The held access token after `AdminSetUserPassword` and before
   `AdminUserGlobalSignOut` (only a retry after a half-finished setup depends
   on it).
3. The calls in `iam-app-policy.json` with that policy alone. The runs above
   used a key with full Cognito rights, and prod is planned to run on that
   same key (decided 2026-12-02), so this only matters if a narrow key is
   made later.
4. `create-pool.sh` with the passkey settings (no pool has been created since
   they were added) and `create-first-researcher.sh`, with and without
   `--reset`.
5. Anything on a deployed environment.

## Account changes

Built 2026-11-25 (ai-therapist-396) against a mocked AWS client; run against
the real stage pool on 2026-12-02 (see "Checked against a real pool").

Every flow that creates, re-passwords, re-roles or deletes an account goes
through `src/server/services/accounts.service.ts` (User Management, invite
links, the sandbox link, the Qualtrics join, `POST /api/auth/register`). With
the `COGNITO_*` variables set it writes the local row first and then the pool,
through `src/server/services/cognitoAdmin.service.ts` (the official
`@aws-sdk/client-cognito-identity-provider` client, default AWS credential
chain, region and pool id from `cognito.service.ts`). A pool user is addressed
by its **username**, which is the local username.

| Change | Pool calls | If the pool call fails |
|---|---|---|
| Create | `AdminCreateUser` (invitation suppressed, no email attribute), `AdminSetUserPassword` (`Permanent`), `AdminAddUserToGroup` (the role) | The local row is removed again. A user that was created but did not get its password or group is deleted from the pool (`AdminDeleteUser`). A username the pool already has answers "Username already exists" and that pool user is not touched. |
| Password | `AdminSetUserPassword` (`Permanent`), after `cognito_passkey_enrolled_at` is cleared; for a staff account then `AdminUserGlobalSignOut` and its app sessions end (this is the passkey reset) | Surfaced (`502`, or `400` when the pool refused the password itself). The local change stands. |
| Passkey setup finished | `AdminSetUserPassword` (`Permanent`, a random value), `AdminUserGlobalSignOut` | The setup is not recorded and the sign-in stays held; the person presses "Continue" again. |
| Role | `AdminListGroupsForUser`, `AdminAddUserToGroup` (new role), `AdminRemoveUserFromGroup` (every other role group) | Surfaced (`502`). The local change stands. Stopping half-way leaves the account in two role groups, which sign-in refuses; saving the role again finishes it. |
| Delete | `AdminDeleteUser` | Surfaced (`502`): the local row is gone but the pool user still holds its password and its username. A user the pool never had is not an error. |
| Rename | none | Refused before anything is written: a pool username cannot change. |

The new user's subject is stored in `users.cognito_sub` at creation (read from
the `AdminCreateUser` answer, else `AdminGetUser`). If it cannot be read or
stored the account is still kept: the first sign-in links it by username.

Things to know:

- **One provider only.** With both `COGNITO_*` and `SQUAWK_*` set, account
  changes go to the pool and Squawk is not written (the login page makes the
  same choice). Do not run that way on purpose.
- **Accounts that are not in the pool.** An account that existed before the
  pool has no pool user (its password cannot be copied: only a hash is
  stored). Setting a new password for it, from User Management or by the
  person themselves while still signed in, creates the pool user with that
  password and the row's role, and links the row. A role change alone for
  such an account answers `502` "This account is not in the sign-in service
  yet. Set a new password for it to move it there." (the local change stands).
- **Accounts that never go to the pool.** Magic-link demo accounts
  (`createDemoUser`), the sandbox link's seeded caseload (`sandboxSeed.ts`) and
  the red-team harness participant (`harnessRunner.service.ts`) are inserted
  straight into `users` with a throwaway hash and are never signed in with a
  password. They get no pool user. The demo sweep deletes rows directly, which
  is right for the same reason.
- **Passwords.** The app's rule (`src/server/utils/passwordPolicy.ts`, 12 to
  256 characters, no character classes) matches the pool policy the script
  sets (minimum 12, no classes) and Cognito's own maximum of 256. A password
  the pool still refuses comes back as "The sign-in service did not accept
  this password. Choose a different one." A password is never written to a
  log: errors from the password call carry AWS's error name only.
- **The local hash is still written** (`users.password`), as under Squawk. No
  sign-in reads it while `COGNITO_*` is set; it is what the rollback in
  ai-therapist-398 falls back to.
- **Permissions.** Every call above is in `scripts/cognito/iam-app-policy.json`.

### Unconfirmed until the first stage run

Written before a pool existed. Results of the 2026-12-02 run are under
"Checked against a real pool".

1. `AdminCreateUser` with only `Username` and `MessageAction=SUPPRESS` is
   accepted (no email, no temporary password supplied), and its answer carries
   the `sub` attribute.
2. `AdminSetUserPassword` with `Permanent=true` moves the new user from
   `FORCE_CHANGE_PASSWORD` to `CONFIRMED`, and the hosted page then signs it in
   without asking for a new password.
3. A password containing spaces. Cognito's API reference gives the password
   type the pattern `[\S]+` (no whitespace), while its password-policy page
   counts the space as an allowed special character. The app allows spaces. If
   the pool refuses them the person gets the clean error above; decide then
   whether the app's rule should say so up front.
4. The maximum password length is 256 (the API reference and the developer
   guide both say so, read 2026-11-25; the SDK's types do not state it).
5. The exception names this code reads: `UsernameExistsException`,
   `UserNotFoundException`, `InvalidPasswordException`,
   `PasswordHistoryPolicyViolationException`, `InvalidParameterException`.
6. `AdminAddUserToGroup` for a group the user is already in, and
   `AdminRemoveUserFromGroup` for the old role, behave as assumed (the code
   lists the groups first and skips an add that is not needed).
7. Usernames: the app allows whatever the join forms allow; confirm the pool
   accepts the same characters and treats case as the app does
   (`CaseSensitive=true` in the script).
8. Deleting a pool user while that person is signed in: the app session keeps
   working until it expires (it is the app's own session); confirm the hosted
   page refuses the next sign-in.
9. The app's AWS identity with only `iam-app-policy.json` attached can make
   every call in the table.

## Checked against a real pool (2026-12-02)

### Passkeys, by hand

Checked by hand on 2026-12-02 against a real pool (managed login v2,
Essentials tier, MFA optional, authorization code with PKCE, scopes `openid`
and `aws.cognito.signin.user.admin`), before the app's passkey code was
written. The app has not run against these yet.

- Pool settings needed: `SignInPolicy.AllowedFirstAuthFactors` =
  `PASSWORD`, `WEB_AUTHN` (set with `update-user-pool`, which resets every
  setting it is not given again); `set-user-pool-mfa-config` with
  `WebAuthnConfiguration` `RelyingPartyId` = the pool's hosted domain host and
  `UserVerification=required`; and `ALLOW_USER_AUTH` in the app client's
  explicit auth flows, next to `ALLOW_REFRESH_TOKEN_AUTH`.
- The ID token and the access token both carry `amr`: `["pwd"]` after a
  password sign-in, `["swk"]` after a passkey on a platform authenticator.
  `acr` is `urn:cognito:loa:1` for a password and `urn:cognito:loa:3` for a
  passkey. (`hwk` for a hardware key is documented, not seen.)
- The hosted page asks for the username first. An account with no passkey goes
  straight to the password page. An account with one gets "Sign in with a
  passkey" and a "Use password instead" option.
- Adding a passkey:
  `GET {COGNITO_DOMAIN}/passkeys/add?client_id=<id>&redirect_uri=<uri>` in a
  browser that still has the hosted page's session cookie from a sign-in.
  `redirect_uri` must be one of the client's registered callback URLs
  (anything else shows "Invalid request"). After "Add passkey" the browser is
  sent to `<redirect_uri>?result=success`; "Not now" sends it to
  `<redirect_uri>` with no parameters. A `state` parameter is not echoed back.
- `ListWebAuthnCredentials` and `DeleteWebAuthnCredential` work with the
  signed-in user's access token (scope `aws.cognito.signin.user.admin`). They
  are user-token calls, not IAM ones, and have no admin variants. A credential
  has `CredentialId`, `FriendlyCredentialName`, `CreatedAt`.
- `AdminSetUserPassword` (permanent) to a random value makes the old password
  fail on the hosted page ("Incorrect username or password"), and passkey
  sign-in keeps working afterwards.
- `AdminUserGlobalSignOut` revokes the access token at once.
- Cognito refuses passkey sign-in for an account that has an authenticator app
  (TOTP) active.

### The app, locally

The app (main at a64e262, **before the passkey change**) ran locally on a
scratch database with the `COGNITO_*` variables pointing at the stage pool and
a temporary app client whose callback was `http://localhost:3099`; a headless
browser drove the real hosted page. The pool calls used the `nathan` user's
setup rights, so item 9 of the account list (the narrow policy) is still open.
Test accounts, the temporary client and the database were removed afterwards.
One run of each.

That run also exercised the authenticator-app enrolment (setup, the code at
the next sign-in, a reset), all of which worked and all of which has since
been removed. What it showed that still matters: the client accepts both
scopes, the access token from the code exchange works for user-token calls
made from the server, and the ID token carries `auth_time`.

Account list:

1. Confirmed: username only with `SUPPRESS` is accepted; the answer has `sub`.
2. Confirmed: an account created through User Management signs in on the
   hosted page with its password and is not asked to change it.
3. Confirmed: passwords containing spaces are accepted, at creation and reset,
   and sign in.
4. Confirmed: 256 characters accepted, 257 refused.
5. Confirmed, all names as assumed. A 257-character password arrives as
   `InvalidParameterException`, which the password calls already read as a
   refused password.
6. Confirmed.
7. Usernames are case-sensitive (the same name in capitals is a separate
   user). Dot, underscore and `@` are accepted. **A username containing a
   space is refused** (`InvalidParameterException`): the app answers with its
   generic sync error and removes the local row again.
8. Confirmed: the deleted account's app session ended at once (the app ends
   sessions on delete) and the hosted page refused its next sign-in.
9. Open: needs the app's own identity with only `iam-app-policy.json`.

Also seen: a held staff sign-in has no app session (`/api/auth/status` says
not authenticated; the hold mechanism is unchanged); a participant lands on
`/` with no setup; the legacy `POST /api/auth/login` answers 410.

## Configuration

`.env` (see `.env.example`):

| Variable | Value |
|---|---|
| `COGNITO_USER_POOL_ID` | the pool id, e.g. `us-west-1_AbCdEf123`; the region is read from it |
| `COGNITO_CLIENT_ID` | the app client id |
| `COGNITO_CLIENT_SECRET` | only if the app client has a secret |
| `COGNITO_DOMAIN` | the hosted-page origin, `https://<prefix>.auth.us-west-1.amazoncognito.com` |
| `APP_URL` | this deployment's public origin (falls back to `CORS_ORIGIN`) |
| `COGNITO_AWS_ACCESS_KEY_ID`, `COGNITO_AWS_SECRET_ACCESS_KEY` | optional key pair for the pool calls only; see Creating a pool |

Pool side, per app client: callback URLs `{APP_URL}/api/auth/cognito/callback`
and `{APP_URL}/api/auth/cognito/passkey/done`, sign-out URL `{APP_URL}/login`,
authorization-code grant, scopes `openid` and `aws.cognito.signin.user.admin`,
explicit auth flows `ALLOW_REFRESH_TOKEN_AUTH` and `ALLOW_USER_AUTH`.
Pool: self-sign-up **off** (the first-sign-in match by username relies on it),
sign-in by username, first factors `PASSWORD` and `WEB_AUTHN`, WebAuthn
relying party = the hosted domain's host with user verification required,
groups `therapist`, `researcher`, `participant`, `demo`, `caseworker`.

No variable was added for passkeys: the passkey callback is derived from
`APP_URL`, like the sign-in callback.

Do not set `COGNITO_*` and `SQUAWK_*` together. Never put either in CI.

## Creating a pool

`scripts/cognito/create-pool.sh <stage|prod> <app-url> <domain-prefix>` creates
one pool with the settings above, its five role groups, the hosted sign-in
domain and the app client, then prints the `.env` values. It refuses to run
outside the study account or when a pool of that name exists, and never changes
an existing pool. Change the script, not the console, so stage and prod stay
the same.

The script was run on 2026-12-02 for both pools, **before the passkey settings
were added to it**, and needed no changes then. With the passkey settings it
has not been run. The study's `nathan` IAM user has had
`AmazonCognitoPowerUser` since that day (granted by Prof. Gaskin); remove it
once prod runs on Cognito.

`scripts/cognito/enable-passkeys.sh <pool-id> <client-id> <app-url>` gives a
pool made by the earlier script the same passkey settings (both real pools
need it, once each). `update-user-pool` and `update-user-pool-client` reset
whatever they are not given, so it reads the pool and the client and sends
every setting back, changed in four places only; if it meets a setting it does
not know how to send back it stops before changing anything. It prints the
fields it touches before and after. `DRY_RUN=1` in front prints the three
requests and changes nothing: do that first.

Two sets of AWS permissions are involved, both granted by Nathan:

- **One-time setup**: whoever runs the script needs to administer Cognito in
  the study account (for example the AWS-managed `AmazonCognitoPowerUser`
  policy, attached for the setup and removed afterwards).
- **The running app**: `scripts/cognito/iam-app-policy.json`, limited to the
  user-management calls the app makes and to that environment's pool ARN. One
  copy per environment, each naming only its own pool.
  The app uses `COGNITO_AWS_ACCESS_KEY_ID` and
  `COGNITO_AWS_SECRET_ACCESS_KEY` when both are set, otherwise the AWS SDK's
  default chain. On stage the key pair is required: the compose file passes
  variables to the container one by one and does not pass `AWS_ACCESS_KEY_ID`.

`scripts/cognito/create-first-researcher.sh <pool-id> <username>` creates the
first researcher in a new pool (nobody can reach User Management before one
exists). It asks for the password on the terminal. Its password step failed
when tried by hand on 2026-12-02 (the CLI would not read the JSON from
standard input) and now uses a private temporary file; the script as a whole
has still not been run. With `--reset` it sets a new password for an existing
researcher instead: see "The only researcher lost their passkey".

## Cutover runbook

Written 2026-11-26, before any pool existed; the passkey steps added
2026-12-02. Every step marked (Nathan) is an IAM, account or prod decision
that only he makes. As of 2026-12-02 both pools exist (stage step 2, prod
step 3's script run) and the stage steps 3 to 10 are **not planned**: stage
stays on Squawk. They are kept for reference.

Both existing pools still need, once each:
`DRY_RUN=1 scripts/cognito/enable-passkeys.sh <pool-id> <client-id> <app-url>`,
read what it would send, then the same without `DRY_RUN=1`.

### Stage (ai-therapist-394, 398)

1. (Nathan) Give the IAM identity that will run the setup Cognito admin rights
   in the study account, for the setup only (for example attach
   `AmazonCognitoPowerUser` to the `nathan` user, and remove it afterwards).
2. Check the pricing page again, then run
   `scripts/cognito/create-pool.sh stage https://ai-therapist.nathanblatter.com <domain-prefix>`.
   Note the pool id, client id, domain and pool ARN it prints. This is the
   first run of the script: expect to fix an option or two.
3. (Nathan) Create an IAM user for the app's pool calls, attach
   `scripts/cognito/iam-app-policy.json` with the stage pool ARN filled in,
   and make an access key for it.
4. Pick the first researcher: an existing researcher row in stage's `users`
   table. Run `scripts/cognito/create-first-researcher.sh <pool-id> <username>`
   and type a new password for it.
5. In `~/deploy/Ai-therapist/.env` add the four `COGNITO_*` values, the client
   secret, and `COGNITO_AWS_ACCESS_KEY_ID` / `COGNITO_AWS_SECRET_ACCESS_KEY`
   from step 3. **Remove or comment out every `SQUAWK_*` line** (the two must
   not be set together). Redeploy stage through the pipeline (re-run the
   Deploy workflow on `main`; do not restart the container by hand).
6. Sign in as the first researcher. Expected: hosted page, password, then the
   app's "Set up your passkey" screen, the hosted "add a passkey" page, then
   "Your passkey is saved" and a sign-in with the passkey that lands on
   `/admin`. Sign out, sign in again: the hosted page offers the passkey, and
   "Use password instead" with the old password fails.
7. Work the "Still open" list under "Passkeys end to end against a real pool" and
   what is still open in the account list, and record each result here.
8. Move the other stage accounts: in User Management set a new password for
   each one that should keep working. Demo and sandbox-seeded accounts are
   never signed in with a password and need nothing.
9. Rehearse the rollback: comment out the `COGNITO_*` lines, restore the
   `SQUAWK_*` lines, redeploy, confirm Squawk sign-in works, then switch back.
10. (Nathan) Remove the setup rights from step 1.

Migrations 129 (`users.cognito_sub`) and 131
(`users.cognito_totp_enrolled_at`, no longer used) are already on stage.
Migration 137 (`users.cognito_passkey_enrolled_at`, two audit actions) is on
no database yet and is needed before any Cognito sign-in by staff.

At the moment of the switch (step 5), end every existing app session, so
nobody carries a pre-Cognito session, or a staff session that never passed the
passkey rule, across the cutover:
`TRUNCATE user_sessions;` on the stage database. Everyone signs in again.

### Prod (ai-therapist-399), after stage has run on Cognito

Prod has three accounts (one researcher, two participants) and runs the
legacy login today. Each promotion to prod needs Nathan's go-ahead.

1. Nobody to warn: the two participant accounts on prod are Nathan's own
   (`nathanblatter`) and `redteam_participant` (checked 2026-12-02).
2. Take a manual RDS snapshot (`ai-therapist-pre-cognito-YYYYMMDD`), wait for
   `available`, and apply migrations 129 and 137 to `ai_therapist_prod`, plus
   132 first if it does not have it (137 widens 132's list of audit actions).
   131 is not needed.
3. (Nathan) Setup rights as on stage, then
   `scripts/cognito/create-pool.sh prod https://ai.byuisresearch.com <domain-prefix>`.
   Done 2026-12-02 with the earlier script, so instead:
   `scripts/cognito/enable-passkeys.sh us-west-1_NfmylVw2s <client-id> https://ai.byuisresearch.com`
   (`DRY_RUN=1` first).
4. (Nathan) An identity for the app with `iam-app-policy.json` naming the prod
   pool: either the instance's existing identity or a key pair set as
   `COGNITO_AWS_*` in `/opt/ai-therapist/.env`.
5. `scripts/cognito/create-first-researcher.sh <prod-pool-id> <researcher username>`.
6. Promote the Cognito code to prod (`git push origin main:prod`) with the
   `COGNITO_*` variables still unset: nothing changes yet.
7. Add the `COGNITO_*` values to `/opt/ai-therapist/.env` and redeploy through
   the pipeline. From this moment the legacy login answers 410. In the same
   step run `TRUNCATE user_sessions;` on prod (Nathan's go-ahead: it signs
   everyone out), so no pre-Cognito session outlives the switch.
8. Sign in as the researcher with the password from step 5, set up the
   passkey, sign in with it, then set a new password for each participant in
   User Management (this creates their pool accounts) and pass the passwords
   on by the channel agreed in step 1.
9. Confirm `https://ai.byuisresearch.com/health/deep` is 200 and one
   participant sign-in works.

Rollback at any point after step 7: remove the `COGNITO_*` lines and redeploy.
The legacy login works again against the local password hashes, which every
password change above also updated (a passkey setup does not touch the local
hash, so the researcher's legacy password is the one they had before).

## Not built yet

- A bulk move of the accounts that exist before a pool does. One at a time
  works: a new password moves an account (see Account changes). The first
  researcher account in a new pool has to be created by hand, because nobody
  can sign in to User Management before it exists (ai-therapist-398, 399).
- A passkey for participants who want one: nothing offers it, by decision. A
  participant whose token says a passkey was used is signed in like any other.
- A check that the passkeys in the pool are the ones present when the setup
  finished (see Known limits).
- A run of the passkey code against a real pool.
- Rollback rehearsal on stage (ai-therapist-398). The intended rollback is to
  remove the `COGNITO_*` variables and redeploy; the legacy login works again
  because the local hashes are untouched.

## Cost

Checked 2026-11-25 against the AWS pricing page: the Essentials tier (the
default for new pools, and the lowest tier with the hosted managed login and
passkeys) is free for the first 10,000 monthly active users per account. The
study has 3 prod accounts. The Plus tier has no free allowance and is not used.
