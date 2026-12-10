# Local records build plan

Status: internal, unreleased. Nothing here is linked from the public site or deployed (DESIGN.md, “Internal backend only — 2026-11-11”).

## Where we are

The Codex prototype in `server/experimental/local-records/` is a Node app that runs on a laptop at `127.0.0.1`. It already does: a passphrase-encrypted `.tpvault` file (scrypt N=32768 → AES-256-GCM over a ZIP), Markdown + YAML records, PNG/JPEG/WebP/PDF attachments, saved-version history, readable ZIP export/import, encrypted backups to a chosen folder or HTTPS/WebDAV, selected sharing packets and RFC 3161 timestamps. Its automated checks cover the local format, backup/restore, HTTP harness and timestamp verification; see the dated verification section below.

It cannot run on a phone. Members will use TransProxy in a browser, mostly on phones, so the vault has to live in the browser too. The plan is to move the same format into the website piece by piece, keeping `.tpvault` files interchangeable with the Codex app so a backup made in one opens in the other.

## Pieces

1. **Browser vault storage** (done). `src/records/`: the `.tpvault` format in WebCrypto + scrypt, stored in IndexedDB. Unlock/lock, 15-minute idle lock, non-extractable session key, save conflict detection between tabs, persistent-storage request, encrypted backup download/restore. Interop tests against the Codex code. Not imported by any page.
2. **Record editing model** (done). `src/records/records.ts`: create/edit/delete records with kinds, self-reported event date, agreement status and saved history (`history/<id>/<sha256>.md`, same paths as the Codex app); stale edits and deletes refused by revision fingerprint; deleting removes the record's history and any attachment no other record links; readable ZIP export (all or chosen records) and import of readable ZIPs or other `.tpvault` files, stopping on any path that holds different bytes.
3. **Attachments** (done). `src/records/attachments.ts`: photos/PDFs from the camera or files, typed by file signature only (PDF, PNG, JPEG, WebP; no SVG/HTML), 15 MB each, 50 MB per vault. Per-file choice to keep or remove photo details: removal drops EXIF (camera, date taken, GPS), XMP, IPTC, comments and pictures appended after a JPEG, without re-encoding, and keeps a JPEG's rotation. The screen can warn when a photo carries a location. Linked attachments cannot be removed; deleting a record removes attachments nothing else links. Readable-export instructions now explain that exports preserve stored bytes: photo metadata depends on the choice when added, while imported files and PDFs may retain identifying metadata.
4. **Hidden member screens — after verified login.** Unlock, record list, editor and backup screens in the existing TransProxy design, reachable only behind an internal flag. Must be checked on phone and desktop before completion.
5. **Healing journal.** Healing stages, photos, symptoms, drain/fluid measurements and charts on top of pieces 2–4.
6. **Chosen backup and sync.** Encrypted copies to a chosen provider (WebDAV/HTTPS PUT first), restore with conflict review. No background sync.
7. **Selected sharing and timestamps.** Exact-preview sharing packets and RFC 3161 proofs, ported from the Codex app.
8. **Release.** Independent security review, then a separately approved launch.

Each piece requires its own tests and an in-browser check before it is called integrated. Library-test success alone does not verify IndexedDB persistence, idle locking, multi-tab behavior or the member UI.

## Storage options and release order — 2026-11-14

Julien: “Deploy and update transproxy repo stuff for local storage options”. Follow-up: “Dont deploy local storage yet we gotta build log in first”. The deployment request applies to Technosovereign, not this feature. Member login is the next prerequisite; the existing internal prototypes remain inactive. This is a documentation update, not a release or a new login implementation.

| Option | Existing implementation | Limits / next work |
| --- | --- | --- |
| Browser-local vault | `src/records/browserVault.ts` stores the encrypted `.tpvault` envelope in IndexedDB. Records are decrypted in memory while unlocked. | Internal library only, not connected to a public page. Browser/profile/origin-specific; clearing site data loses the local copy. Persistence requests are not a backup guarantee. |
| Local file vault | `server/experimental/local-records/` runs on loopback and saves an encrypted `.tpvault` file at a chosen path. | Developer-only desktop harness, not the mobile site or a deployed backend route. |
| Downloaded encrypted backup | Browser `exportBackup()` returns the encrypted envelope; `restoreBackup()` opens it with the passphrase into an empty vault slot. | The future screen must offer deliberate download and restore. Keep an independent backup; no server recovery is provided. |
| Chosen folder or provider | The desktop prototype can make encrypted copies to a chosen folder or conditional HTTPS PUT/WebDAV destination. | Browser provider/folder UI remains planned. No automatic uploads, live bidirectional sync, or guaranteed provider integration. |
| Readable export | Markdown/YAML and selected attachments in ordinary ZIPs, through the existing record model. | Deliberate plaintext export, not encrypted backup. Exported copies are outside vault protection and cannot be revoked. |

Use IndexedDB for the vault, not plaintext `localStorage` or `sessionStorage`. The storage wrapper leaves the vault slot name, revision, save time and ciphertext size outside encryption; do not describe all browser metadata as encrypted. The passphrase and decrypted records must not become analytics or hosted-account data.

Before member screens or release, design and verify login, invitations, adult eligibility, session revocation and logout. Keep account identity separate from vault unlocking and specify account-switch/logout behavior before integrating storage, so one signed-in person cannot inherit another person's unlocked vault. Signing in must not silently upload, decrypt, migrate or erase local records. Password/account recovery must not be presented as recovery of an independently encrypted local vault.

After login, continue the existing hidden-screen, backup/restore, privacy and independent-review work. A completed login does not itself authorize local-storage deployment.

## Local maintenance and verification — 2026-11-16

- Import validation now checks the combined file collection before changing the caller's working files. A combined file-count or 50 MB limit failure leaves the existing collection unchanged; regression coverage exercises both failures.
- Readable archive instructions describe per-photo metadata choices and unchanged PDFs/imported files. Export itself does not strip metadata.
- Verified locally: all 17 records-library tests and all 10 desktop-prototype tests pass; the frontend production build passes.
- Verification commands: `npm run test:records`, `npm --prefix server/experimental/local-records test`, and `npm run build` from the repository root.
- Member login, member screens, real-browser lifecycle checks and independent security review remain outstanding. No UI integration, commit, push or deployment is part of this maintenance pass.

## Member login — 2026-11-18

Julien: “let's work on the next steps for local storage in transproxy.org”. Login is the prerequisite recorded on 2026-11-14, so it is built first, on its own branch: `feat/member-login-20261118` (worktree `transproxy-member-login-20261118`), created from the pushed main branch. Design, routes and pieces are in `docs/MEMBER_LOGIN.md` on that branch. Nothing from it is in this checkout, merged or deployed.

Login pieces 1 (server accounts, invitations, sessions) and 2 (invitation and password-reset mail, operator invite command) are built there. Piece 4, the account and vault boundary, comes before piece 4 of the records plan above: one vault slot per member; signing out or switching account locks the open vault and never deletes it; signing in never unlocks, uploads or migrates records; a password reset cannot recover a vault passphrase.

## Hidden member integration — 2026-11-23

The login branch now includes the existing browser libraries and the hidden
unlock, records, editor and backup screens from piece 4. Both
`VITE_MEMBER_LOGIN_ENABLED` and `VITE_LOCAL_RECORDS_ENABLED` must be `true` in a
local build; their defaults are off. The public header, navigation, content and
styles are unchanged. No feature release, commit or deployment is implied.

- A verified member gets one vault slot named by that member's UUID. Signing in
  neither creates nor unlocks a vault. Creation, unlocking and empty-slot restore
  require an explicit action and a separate passphrase. The earlier standalone
  default slot is left untouched; encrypted backup import is deliberate.
- The editor uses the existing kinds, event date, agreement status, Markdown
  body, attachment references and saved-history model. Other front-matter fields
  are preserved. Record text and history are displayed as text, never executed
  as HTML. Additions and a record save share one encrypted transaction.
- Each photo requires a keep/remove metadata choice. PDFs explicitly stay
  unchanged. Existing stored attachments can be deliberately downloaded.
- Encrypted backups download the stored `.tpvault` envelope. Readable ZIP export
  previews the exact selected records and linked attachment files, excludes
  history, and explicitly labels the download unencrypted. Imported archives
  are previewed before confirmation. A path conflict or size limit stops the
  entire import; nothing is silently overwritten.
- Record deletion requires explicit confirmation of the existing model's
  deletion of that record, its history and attachments unused by other current
  records. That model does not guarantee attachment retention for historical
  versions of other records. No whole-vault erase control is exposed.
- Source format, record model and attachment processing are reused unchanged.
  Browser storage now guards in-flight work against locks and overlapping saves,
  aborts pending IndexedDB writes on lock, and deep-copies editable snapshots.
  Stored format and encryption parameters are unchanged. The desktop format core
  is retained as a test fixture to keep interoperability checks self-contained.

Browser storage still exposes the slot name, revision, save time and ciphertext
size outside encryption. JavaScript can drop live references; this is not a
promise of physical memory erasure. Downloaded copies remain outside app control.
The private desktop prototype remains independent of member login.

Chosen-provider uploads/sync, the healing-specific journal controls and timestamp
UI are subsequent pieces. No provider credentials, automatic upload, background
sync or default sharing behavior were introduced by this integration.

## Integration verification — 2026-11-23

Hidden local screens and real member/vault boundary passed 17 records tests, 8 member-session tests, default/enabled production builds and ten browser lifecycle checks. Actual UI save/edit/history, backup download/restore, selected export/import, wrong-passphrase/reload, two-account isolation, stale-tab rejection, explicit deletion and cross-tab sign-out were checked using synthetic data. Original downloaded backups open in the desktop core. Phone/desktop viewports were inspected; physical handset testing remains unverified. Idle callback and 15-minute configuration were checked without waiting a full wall-clock interval. Independent scope/security code review passed. No commit, push or deployment; both internal frontend flags remain default off. Provider sync, healing-specific controls and timestamp UI remain later pieces.

## Code-only deployment scope — 2026-12-10

Julien authorized “Commit push deploy if reqdy”. The reviewed implementation is prepared for deployment with all member/local-record flags still off. No environment-variable changes or invitation mail are included. Member activation remains held: current public Terms explicitly cover the website and waiting list, while the member consent version remains unreleased. This code deployment does not open member access or make local records publicly available.
