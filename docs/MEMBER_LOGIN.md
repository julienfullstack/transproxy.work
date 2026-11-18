# Member login

Status: in development, unreleased. No page links to these routes and nothing here is deployed.

Julien, 2026-11-18: “Piece 2: mail”; “commit new worktree first”; “gitignore first”; “hide secrets”; “open source development”. Login is developed in the open on its own branch. Ignore rules are committed before code, every commit is checked for secrets first, and only code, migrations and safe configuration examples are published.

## Design

- **Invitation only.** An account is created by accepting an invitation that is single-use, bound to one email address and valid for seven days. A newer invitation for the same address replaces the older one. No route issues invitations.
- **Adults only.** The date of birth is checked against the real 18th birthday when the invitation is accepted and is not stored.
- **Passwords.** Salted scrypt hashes. A hash made with a lower cost is upgraded the next time that member signs in.
- **Sessions.** A random token in an `HttpOnly; SameSite=Lax; Secure` cookie that lasts 30 days and is not renewed. The database keeps only a SHA-256 hash of the token. A member can end the current session or all of them; changing the password ends the others.
- **Request checks.** Every state-changing request must carry this site's Origin and a JSON body. Sign-in and invitation acceptance also require the proof-of-work check used by the waiting list.
- **Lockouts.** Five wrong passwords lock that email address for fifteen minutes, whether or not it belongs to a member, and an unknown address costs the same work as a known one. The lock therefore reveals nothing about who has an account.
- **Stored data.** The email is AES-256-GCM encrypted with a keyed lookup digest, as on the waiting list, under a separate context so digests cannot be matched across tables. Attempt counters are keyed digests. No IP address or date of birth is stored.
- **Separate from private records.** Signing in identifies an account and nothing else. The sign-in password is not a records passphrase, and resetting it recovers no private records.

No new environment variables. The existing encryption and lookup keys are reused under separate contexts.

## Routes

| Route | Purpose |
| --- | --- |
| `POST /api/auth/invitations/accept` | Create the account from an invitation and sign in. |
| `POST /api/auth/login` | Sign in. |
| `GET /api/auth/me` | The signed-in member, or 401. |
| `POST /api/auth/logout` | End this session. |
| `POST /api/auth/sessions/revoke-all` | End every session for this member. |
| `POST /api/auth/password/change` | Change the password; other sessions end. |

## Pieces

1. **Server accounts and sessions** (done). `server/sql/004_members.sql`, `server/src/auth.ts`, `server/src/members.ts`, tests in `server/src/members.test.ts`, including real Postgres with concurrent uses of one invitation.
2. **Login mail.** Invitation email, password-reset link and an operator command to invite an address.
3. **Sign-in screens**, hidden behind an internal flag until release.
4. **Account and private-records boundary.** Signing out or switching account locks open records and never deletes them.
5. **Release checks** on phone and desktop, then a separately approved release.

## Verification

`npm --prefix server test` runs the suite. Set `TEST_DATABASE_URL` to a disposable local Postgres database to include the database tests; each creates and drops its own schema. Build first (`npm --prefix server run build`), because two older tests run compiled operator commands.
