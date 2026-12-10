export type ToolPageKey = 'reports' | 'correspondence' | 'records' | 'advocacy'

export type ToolCard = {
  title: string
  text: string
  items?: readonly string[]
}

export const PLANNED_TOOL_CARDS: Record<ToolPageKey, readonly ToolCard[]> = {
  reports: [
    {
      title: 'Private incident reports',
      text: 'Document concerns about staff, departments, hospitals and independent providers. Connect an incident to selected appointment notes, records and photos while keeping the private draft separate from any publication submission.',
      items: ['Incident and entry dates', 'People and organizations involved', 'Selected supporting records and images'],
    },
    {
      title: 'Publication and attribution choices',
      text: 'Preview the exact text, names and images before submitting a report for review. Choose anonymous attribution or a display name, request redactions, and manage corrections or withdrawal separately from the private original.',
    },
    {
      title: 'Complaint follow-up',
      text: 'Keep case numbers, acknowledgments, replies and follow-up together. Distinguish submission, acknowledgment, a substantive response and any corrective action communicated by the provider.',
    },
    {
      title: 'Patterns from reviewed reports',
      text: 'Explore reviewed public reports and separately opted-in limited contributions. Distinguish incidents from contributing accounts and limit revealing small-group breakdowns. Report patterns do not establish wrongdoing.',
    },
  ],
  correspondence: [
    {
      title: 'Original messages and attachments',
      text: 'Keep selected emails, letters and care messages with their dates, sources and attachments. Preserve the original material and distinguish quoted messages from your own notes about a conversation.',
    },
    {
      title: 'Linked care context',
      text: 'Connect correspondence to an appointment, complaint or the exact wishes version in effect. Keep explanations, promises, unanswered questions and later responses together without treating silence as agreement.',
    },
    {
      title: 'Selected correspondence sharing',
      text: 'Choose the exact messages and attachments for a read-only invitation or expiring, revocable link. Review the selected snapshot and recipient access before sharing.',
    },
    {
      title: 'Chronological packets and final review',
      text: 'Arrange selected correspondence by date for a care, advocacy or legal packet. For an outgoing complaint, review the recipients, message and chosen attachments before a deliberate send.',
    },
  ],
  records: [
    {
      title: 'Compare wishes and records',
      text: 'Place your recorded understanding alongside care plans, consent documents, operative records and later experience. Keep patient recollections, source documents and provider responses clearly identified.',
    },
    {
      title: 'Dates and revision history',
      text: 'Keep the date of care and the date you wrote the note. Link an appointment to the version you used and review conflicting edits. An optional independent timestamp would let you verify that a selected version existed by a particular time.',
    },
    {
      title: 'Selected snapshots and exports',
      text: 'Preview the notes you choose and their linked attachments before exporting a readable ZIP. Anyone with that ZIP could open the Markdown notes, photos and PDFs. Read-only links and printable packets are also planned. A recipient can keep a download after a link expires or is revoked.',
    },
    {
      title: 'Storage and recovery choices',
      text: 'Choose when and where to make an encrypted backup. Planned destinations include a folder on an external drive, a folder your own cloud service syncs, or your own WebDAV server. Each backup captures the vault as it was when you saved it.',
    },
  ],
  advocacy: [
    {
      title: 'Patient relations and escalation contacts',
      text: 'Find sourced hospital and department contacts for patient relations, advocacy and escalation. Listings would identify the organization, published contact details, sources and last-reviewed dates.',
    },
    {
      title: 'Queer- and trans-friendly legal help',
      text: 'Find legal-help listings by state, jurisdiction and legal need, with sourced experience and checked licensing information. Review a listing’s sources and freshness before contacting a professional.',
    },
    {
      title: 'Complaint packets and chosen recipients',
      text: 'Prepare a complaint with the selected hospital, recipients, exact message and supporting records. Review the complete packet before choosing to send, then keep case numbers, replies and follow-up together.',
    },
    {
      title: 'Member support and fundraiser links',
      text: 'Use member channels and separately invited private groups for support. Volunteer roles would stay limited to assigned groups; sharing private records remains a separate choice.',
      items: [
        'Threads, reactions, pinned resources and notification controls',
        'Leaving, muting, blocking and reporting',
        'Optional external fundraiser links, with explicit inclusion on anonymous posts because a destination may reveal identity',
      ],
    },
  ],
}

export type StorageOption = {
  title: string
  summary: string
  details: readonly { label: string; text: string }[]
}

export const STORAGE_OPTIONS: readonly StorageOption[] = [
  {
    title: 'Local-only encrypted vault',
    summary: 'Your notes, photos and PDFs would stay together in a vault on your phone or computer. Saving a record would keep it on that device.',
    details: [
      { label: 'Where it lives', text: 'In this browser, with a full encrypted backup you can download as a .tpvault file. The planned desktop option would open the same file directly on your computer.' },
      { label: 'Who can read', text: 'You would unlock the vault with its own passphrase. Anyone using the unlocked vault could read it. Signing out or switching accounts would lock it again.' },
      { label: 'Recovery and sharing', text: 'Restore a backup with your vault passphrase. An account password reset cannot recover it. Share selected notes as files. Sharing by link would require a hosted option.' },
    ],
  },
  {
    title: 'End-to-end encrypted sync',
    summary: 'A planned way to sync encrypted records while keeping their unlock keys with you and your authorized devices.',
    details: [
      { label: 'Where it lives', text: 'Encrypted copies on the server and your authorized devices, with content encrypted before upload.' },
      { label: 'Who can read', text: 'You and recipients you deliberately grant the necessary access. The design would keep record-content unlock keys off the server; account and delivery metadata would still be processed by the service.' },
      { label: 'Recovery and sharing', text: 'Recovery would depend on retained unlock or recovery material. Selected sharing would need recipient access appropriate to this mode; resetting an account password alone would not recover a lost vault key.' },
    ],
  },
  {
    title: 'Server-managed encrypted storage',
    summary: 'A planned hosted vault whose encryption and authorized access are managed by the service.',
    details: [
      { label: 'Where it lives', text: 'Encrypted records in hosted storage, with access managed through your account and chosen sharing permissions.' },
      { label: 'Who can read', text: 'You, chosen recipients and authorized operators when permitted for service administration or support. This mode would not keep record content inaccessible to the service.' },
      { label: 'Recovery and sharing', text: 'The service would manage the recovery process and access for chosen recipients. Review its recovery and retention terms before selecting this mode.' },
    ],
  },
]

export const STORAGE_CURRENT_NOTE = 'Available today: waiting-list emails and privacy/contact request details are encrypted before storage in our private database. This is server-managed encryption; authorized operators can access information for service administration. The member vault options described here are planned.'

export const LOCAL_STORAGE_NOTE = 'Clearing site data, ending a private browsing session, or losing your device can erase your only copy. Your browser can also remove stored data to free up space. Keep a backup somewhere you can reach without this device, and keep your vault passphrase safe.'
