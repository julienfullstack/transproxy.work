# Build plan

## 1. Local-first records

Private record keeping should work without a TransProxy account or a central records database. The desktop prototype opens a passphrase-encrypted `.tpvault` file on the user's computer. The website uses the same file format in a browser vault. Its member screens require an invited adult account and are disabled in the public build. The waiting-list and contact forms use a separate, server-managed database.

**Implemented behind the member flags.** Member login uses email-bound, single-use invitations and revocable sessions. The browser stores one encrypted vault per member in IndexedDB. Unlocking requires a separate vault passphrase. Signing in leaves the vault locked. Signing out or switching accounts locks it and retains the encrypted records. Account recovery cannot replace the vault passphrase.

Members testing the hidden screens can edit Markdown notes with structured YAML fields, keep dated versions and attach photos or PDFs. Each photo has a choice to keep or remove identifying metadata. A full encrypted backup restores into an empty vault with the original passphrase. A readable ZIP contains the selected notes and linked attachments, excludes saved history and can be opened without a passphrase. The user previews the file list before exporting a readable ZIP or confirming an archive import into an existing vault. A conflicting import stops before replacing any files.

**Next browser milestones.**

1. Build surgery folders and appointment records on the existing record model. Keep care-team contacts and provider identities distinct, link appointments to the exact version of the patient's wishes, and record the date of care separately from the date of entry. Add private accounts of care experiences and a healing journal with photos, symptoms and fluid or drain measurements with charts.
2. Bring chosen-destination backups from the desktop prototype to the browser. Let the user explicitly save an encrypted snapshot to a local, removable or provider-synced folder, or send one to a chosen HTTPS PUT/WebDAV destination. Each snapshot is independent. Restoring or importing must preserve conflicting versions for review.
3. Add selected encrypted sharing packets and verifiable timestamps as described in section 4. End-to-end encrypted sync and server-managed encrypted storage remain optional hosted designs. Evaluate browser libsodium for authenticated encryption with separate recovery keys in sync mode, and per-record keys wrapped by versioned server keys for managed storage. Verify key rotation, ownership, recovery and interrupted operations for each mode.

**Before member access opens.** Keep member login and records disabled by default. Complete the [member activation checks](MEMBER_LOGIN.md#code-only-deployment-scope--2026-12-10), physical-phone backup and restore, a full idle-lock check, and independent security review. Moderator second-factor authentication remains planned. The [local records plan](LOCAL_RECORDS_PLAN.md#hidden-member-integration--2026-11-23) documents the implemented screens, file format and earlier verification.

## 2. Documentation-first foundation

Create the fresh repository and first commit containing README, AGPL-3.0 LICENSE, Git/Docker ignore rules, design decisions, scope, goals, build plan and TODO. Review the exact staged files for secrets/private material. Preserve safe environment examples, lockfiles, migrations and synthetic fixtures. Create the public remote and push the documentation commit as authorized.

## 3. Waiting-list launch and Figma

Reuse the actual old application's header/navigation/carousel/three-column/footer composition and typography in the new project; apply TransProxy naming and the requested dark blue/pink theme. Build the public landing page, source-backed founder section, labelled planned features and privacy information.

Build a dedicated TypeScript API and private Postgres waiting list. Accept the email and adult/consent confirmations, validate server-side, encrypt contacts before persistence, handle duplicates without exposing membership, reject invalid origins, rate-limit requests and avoid contact/request-body logging. Joining creates neither an account nor an invitation. Keep runtime keys outside the database/repository and document recovery needs.

Create editable desktop/mobile Figma screens for the launch and labelled planned member flows using synthetic data. Match the source layout, type and palette; inspect screenshots and editable hierarchy.

Run focused API checks and frontend/backend builds. Check the actual form on desktop and mobile with normal application styling. Have a separate reviewer compare the task-owned diff against the recorded request and preservation requirements.

Before deployment, list environment-variable changes. Create a new isolated Coolify project and separate frontend/API/Postgres resources on the existing server. Keep Postgres private, configure domain/CORS/TLS, deploy, then verify actual HTTPS pages/API and browser submission/persistence with synthetic data. Leave all old resources untouched. Record any domain-access blocker honestly.

## 4. Selected sharing, exports and timestamps

Port the desktop prototype's passphrase-encrypted sharing packet and RFC 3161 timestamp flow to the browser. Freeze the selected versions and attachments, preview the exact files, and send only a fingerprint of the salted file manifest to the user's chosen timestamp authority. Verify the signed response against the frozen files and the authority's trusted certificate chain. The timestamp establishes that those bytes existed by the signed time. A downloaded packet stays with its recipient.

Add read-only selected snapshots, recipient account invitations and expiring revocable links. Match key wrapping to encryption mode, keep end-to-end link secrets in fragments and avoid secret-bearing logs. Support printable/downloadable care, advocacy and legal packets tied to exact versions. Verify two-account isolation, unselected-field exclusion, expiry/revocation and export contents.

## 5. Reports, publication and respectful public exchange — planned

Add private reporting and a publication moderation queue, reviewed staff/provider identity matching, exact publication previews, correction/withdrawal and complaint follow-up. Build the public Shared Experiences, replies and emoji reactions with anonymous-by-default attribution choices.

Integrate Stream.io through a separate TransProxy policy permitting gore; never change Cruush's policy. Retain encrypted originals, screen selected metadata-stripped copies only with explicit submission, and keep incomplete checks pending. Put approved graphic images behind deliberate reveal controls.

Add anonymous surgery-result contributions from selected journal items, procedure/surgeon filters, default member access, explicit public opt-in and respectful guided feedback. Verify publication boundaries and contributor control with representative photo states.

## 6. Directories, reference, community and advocacy — planned

Build sourced provider imports and reviewed corrections, the NYC tri-state area first and expansion across the United States afterward. Separate systems, facilities, departments, clinicians and affiliation history. Add professional advocacy contacts and state/jurisdiction legal listings with sources and last-checked dates.

Build a source-cited healthcare encyclopedia and procedure guides with editions, revision history, permissioned illustrations and explicit review status. Commission and record the required clinical review rather than presenting unsourced generated content as reviewed guidance.

Add member channels, separately invited private support groups and bounded volunteer roles. Add external fundraiser cards, quick professional contact actions and the complaint composer with selected recipients/records and a final deliberate send step. No automated sending is authorized by this build plan alone.

## 7. Patterns and full-product release — planned

Implement reviewed public-report counts plus separate limited opt-ins from private records, incident deduplication, ambiguous-identity review, count bands and small-cohort/filter suppression. Explain contributions and evidence without automated findings of wrongdoing.

Verify complete mobile/desktop care-to-sharing/publication journeys, adult eligibility, invitations, group isolation, encryption modes/recovery, publication boundaries, moderation policy, backup restore, deletion/retention and operational access. List environment changes before any separately authorized deployment. Do not import old patient data or migrate existing encryption formats without a specific reviewed plan and authorization.

## 8. Future service design

Plan verified incapacity/death delivery, trusted and backup recipients, and authorized human advocates separately. Resolve event verification, disputes, revocation and jurisdiction-specific proxy appointment/operations before building or promising the service. A missed check-in must not automatically release records.

## Repository boundaries

Frontend lives at the root/`src/`, API in `server/`, numbered migrations in `server/sql/`, and source-controlled project documentation in `docs/`. Secret/local configuration uses ignored environment files; only safe examples enter Git. Private records, uploads, dumps, backups, logs, dependencies, generated builds and agent queues remain outside published source and Docker contexts.
