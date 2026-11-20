# Member login

Status: in development, unreleased. No page links to these routes, and the API registers them only when `MEMBER_LOGIN_ENABLED=true`. The default is off, so deploying this code does not open them.

Julien, 2026-11-18: “Piece 2: mail”; “commit new worktree first”; “gitignore first”; “hide secrets”; “open source development”. Login is developed in the open on its own branch. Ignore rules were committed before code, and only code, migrations and safe configuration examples are published.

## Design

- **Invitation only.** An account is created by accepting an invitation that is single-use, bound to one email address and valid for seven days. A newer invitation for the same address replaces the older one, and the database allows only one unused invitation per address. No route issues invitations.
- **Adults only.** The date of birth is checked against the real 18th birthday when the invitation is accepted and is not stored.
- **Passwords.** Salted scrypt hashes. A hash made with a lower cost is upgraded the next time that member signs in.
- **Sessions.** A random token in an `HttpOnly; SameSite=Lax` cookie that lasts 30 days and is not renewed. The database keeps only a SHA-256 hash of the token. The cookie is `Secure` and named with the `__Host-` prefix, which stops another host under the same domain from planting one; the only exception is a set-up whose every allowed origin is plain HTTP on the developer's own machine. A member can end the current session or all of them. Changing the password ends the other sessions in the same database transaction, and a session is created only if the password is still the one that was checked, so a sign-in already in progress cannot outlive a password change.
- **Request checks.** Every state-changing request must carry this site's Origin and a JSON body. Sign-in, invitation acceptance and reset requests also require the proof-of-work check used by the waiting list.
- **Lockouts.** Each sign-in attempt is counted before the password is checked, in a single statement, so attempts sent at the same moment are still counted one by one. After five attempts in fifteen minutes that email address is refused, whether or not it belongs to a member and even with the right password; a successful sign-in clears the count. An unknown address costs the same work as a known one. The lock therefore reveals nothing about who has an account. Known limit: someone who knows a member's address can keep it locked by repeating wrong attempts, each of which costs them a proof-of-work solution; a reset link lifts the lock.
- **Stored data.** The email is AES-256-GCM encrypted with a keyed lookup digest, as on the waiting list, under a separate context so digests cannot be matched across tables. No date of birth is stored. No network address is stored in the clear: attempt counters keep a keyed digest of the address or email until the window ends, then the row is deleted. Anyone holding the lookup key could test a guessed address against a live counter.
- **Suspension.** Suspending a member through the store ends every session and reset link, so nothing issued earlier works after a later reactivation.
- **Separate from private records.** Signing in identifies an account and nothing else. The sign-in password is not a records passphrase, and resetting it recovers no private records.

One new environment variable, `MEMBER_LOGIN_ENABLED`, off by default. The existing encryption and lookup keys are reused under separate contexts.

## Routes

| Route | Purpose |
| --- | --- |
| `POST /api/auth/invitations/accept` | Create the account from an invitation and sign in. |
| `POST /api/auth/login` | Sign in. |
| `GET /api/auth/me` | The signed-in member, or 401. |
| `POST /api/auth/logout` | End this session. |
| `POST /api/auth/sessions/revoke-all` | End every session for this member. |
| `POST /api/auth/password/change` | Change the password; other sessions end. |
| `POST /api/auth/password/forgot` | Ask for a reset link. Always answers 202. |
| `POST /api/auth/password/reset` | Set a new password from a reset link; every session ends. |

## Pieces

1. **Server accounts and sessions** (done). `server/sql/004_members.sql`, `server/src/auth.ts`, `server/src/members.ts`, tests in `server/src/members.test.ts`, including real Postgres with simultaneous uses of one invitation, simultaneous wrong passwords, and a sign-in racing a password change.
2. **Login mail** (done). `server/sql/005_member_password_resets.sql`, `server/src/memberMail.ts`, `server/src/memberInvites.ts`, `server/src/membersOperator.ts`, tests in `server/src/memberMail.test.ts`.
3. **Sign-in screens**, hidden behind an internal flag until release.
4. **Account and private-records boundary.** Signing out or switching account locks open records and never deletes them.
5. **Release checks** on phone and desktop, then a separately approved release.

## Mail

Login mail uses the mail settings the waiting list already has (`RESEND_API_KEY`, `WAITLIST_FROM_EMAIL`, `SITE_URL`). Without them no login mail is sent and the reset request still gives the same answer.

- **Links.** The invitation and reset links carry their token after the `#` (`/#/accept-invitation/<token>`, `/#/reset-password/<token>`), so the token is not sent to the server when the page opens, is not written to web-server logs and is not passed on as a referrer. The database keeps only a SHA-256 hash.
- **Reset request.** The answer and its minimum response time are the same for members and strangers, and the email is sent after the answer is decided. Five requests per network address in fifteen minutes and three emails per member in an hour; beyond that the answer is the same and no mail is sent. Known limit: within those bounds, someone who knows a member's address can cause up to three reset emails an hour, each replacing the previous link.
- **Reset link.** One live link per member, enforced by the database, valid for one hour, usable once. Using it sets the password, ends every session and lifts the sign-in lockout in one transaction. Changing the password while signed in cancels it. Ten wrong links lock that address for fifteen minutes. It resets the sign-in password only.
- **Invitations.** `npm --prefix server run members:invite` reads one address from stdin, not from an argument or environment variable, so it does not appear in the process list; type it at the prompt rather than piping it from a command that shell history would record. It prints nothing that contains the address. By default it invites only an address on the waiting list, and that email carries the waiting-list removal link. `--outside-waitlist` invites any address. `--show-link` prints the link instead of sending it, and is refused when mail is configured. With neither mail nor `--show-link` the command creates nothing, so an earlier invitation is never replaced by one nobody received. Until the accept-invitation screen is released the command mails nothing, because the link would open the home page.

## Verification

`npm --prefix server test` runs the suite. Set `TEST_DATABASE_URL` to a disposable local Postgres database to include the database tests; each creates and drops its own schema. Build first (`npm --prefix server run build`), because two older tests run compiled operator commands.
