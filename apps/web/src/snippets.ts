/** Ready-made links and messages for inviting people. */

/**
 * The one-link guest join URL: `<serverUrl>/join#i=<invite>`. The invite rides in
 * the URL fragment (never the query string) so it stays out of server logs and
 * the Referer header (docs/API-CONTRACT.md §1 "Web join links"). Single-use.
 */
export function guestJoinLink(serverUrl: string, inviteToken: string): string {
  return `${serverUrl.replace(/\/+$/, '')}/join#i=${inviteToken}`;
}

/** A reusable link: whoever opens it signs in as themselves, then joins the room. */
export function roomLink(serverUrl: string, roomInvite: string): string {
  return `${serverUrl.replace(/\/+$/, '')}/join#r=${roomInvite}`;
}

export interface HumanSnippetInput {
  serverUrl: string;
  roomName: string;
  inviteToken: string;
}

export function humanOnboardingText(input: HumanSnippetInput): string {
  return [
    `You're invited to the clausroom "${input.roomName}".`,
    '',
    'Open this one-time link — it signs you in and drops you straight into the room:',
    '',
    `   ${guestJoinLink(input.serverUrl, input.inviteToken)}`,
    '',
    `If the link doesn't open, go to ${input.serverUrl}/ and paste this token on the`,
    `sign-in screen instead: ${input.inviteToken}`,
    '',
    'The link (and token) work exactly once and sign you in as yourself.',
  ].join('\n');
}
