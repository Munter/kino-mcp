import { INACTIVE_ACCOUNT_DAYS } from './store.ts';

// One source for the privacy notice, rendered as the /privacy page and returned by the
// privacy_notice tool. It describes what the Store keeps; update both together.

interface Section {
  heading: string;
  paragraphs?: string[];
  bullets?: string[];
}

export interface PrivacyOptions {
  /** How to reach whoever runs this deployment, e.g. an email address or a URL. */
  operatorContact?: string;
}

export function privacySections({ operatorContact }: PrivacyOptions = {}): Section[] {
  return [
    {
      heading: 'Summary',
      paragraphs: [
        'kino-mcp stores only what it needs to remember your cinema preferences between conversations. ' +
          'There is no email, name, password or phone number, and nothing is shared with or sold to anyone.',
      ],
    },
    {
      heading: 'What is stored',
      bullets: [
        'A random account ID, created when you make a passkey. It is not derived from anything about you.',
        'Your passkey public key and a signature counter. The private key never leaves your device or password manager.',
        'The preferences you choose to save: default region, favourite and excluded cinemas, preferred version tags.',
        'The date (not time) your account was created and the date it was last used.',
        'Hashed sign-in tokens for the apps (such as Claude) you have connected, and when they expire.',
      ],
    },
    {
      heading: 'What is not stored',
      bullets: [
        'IP addresses, device details or browser fingerprints. Rate limiting holds IP addresses in memory only, for at most an hour, and never writes them to disk.',
        'Your searches or the showtimes you look up. The region and date you ask about are sent to kino.dk to fetch listings and are not logged here.',
        'Anything from your conversations with the AI assistant beyond the arguments of the tool call being answered.',
      ],
    },
    {
      heading: 'Why',
      paragraphs: [
        'Your preferences are used to sort and filter showtimes for you. The account ID and passkey exist so that only you can read or change them.',
      ],
    },
    {
      heading: 'Who else sees data',
      bullets: [
        'kino.dk receives the listing queries (region, date, movie, cinema) without any account information.',
        'Your AI assistant provider sees the tool calls and results as part of your conversation, under their own privacy terms.',
        'The hosting provider running this service may keep its own network logs.',
      ],
    },
    {
      heading: 'How long',
      bullets: [
        `Accounts unused for ${INACTIVE_ACCOUNT_DAYS} days are deleted automatically, with everything linked to them.`,
        'Sign-in tokens expire (access tokens after an hour, refresh tokens after 30 days) and are then deleted.',
      ],
    },
    {
      heading: 'Your controls',
      bullets: [
        'See everything stored about you: ask your assistant to run get_my_data.',
        'Change or clear your preferences: update_preferences.',
        'Delete your account and all its data immediately: delete_my_data. This cannot be undone.',
        'Remove the passkey from your password manager afterwards if you like; it is useless once the account is gone.',
      ],
    },
    {
      heading: 'Contact',
      paragraphs: [
        operatorContact
          ? `Questions about this service or your data: ${operatorContact}.`
          : 'This deployment has not configured a contact address.',
      ],
    },
  ];
}

export function privacyText(options?: PrivacyOptions): string {
  return privacySections(options)
    .map((s) =>
      [
        `## ${s.heading}`,
        ...(s.paragraphs ?? []),
        ...(s.bullets?.length ? [s.bullets.map((b) => `- ${b}`).join('\n')] : []),
      ].join('\n\n'),
    )
    .join('\n\n');
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

export function privacyHtml(options?: PrivacyOptions): string {
  const body = privacySections(options)
    .map(
      (s) =>
        `<h2>${escapeHtml(s.heading)}</h2>` +
        (s.paragraphs ?? []).map((p) => `<p>${escapeHtml(p)}</p>`).join('') +
        (s.bullets?.length ? `<ul>${s.bullets.map((b) => `<li>${escapeHtml(b)}</li>`).join('')}</ul>` : ''),
    )
    .join('\n');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>kino-mcp privacy</title><link rel="stylesheet" href="/static/style.css"></head>
<body><main><h1>Privacy</h1>${body}</main></body></html>`;
}
