/** Sends email through Resend (https://resend.com/docs/api-reference/emails/send-email). */
import type { MailConfig } from './env.js';

export interface Mail {
  to: string;
  subject: string;
  text: string;
  /** Address of a page that turns these emails off; mail apps show it as a button. */
  unsubscribe?: string;
}

export async function sendMail(config: MailConfig, mail: Mail): Promise<void> {
  const res = await fetch(`${config.apiUrl}/emails`, {
    method: 'POST',
    headers: { authorization: `Bearer ${config.apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      from: config.from,
      to: [mail.to],
      subject: mail.subject.replace(/\s+/g, ' ').slice(0, 200),
      text: mail.text,
      ...(mail.unsubscribe
        ? {
            headers: {
              'List-Unsubscribe': `<${mail.unsubscribe}>`,
              'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
            },
          }
        : {}),
    }),
    signal: AbortSignal.timeout(10_000),
  });
  // The answer may repeat the address, so it stays out of the logs.
  if (!res.ok) throw new Error(`the mail service answered ${res.status}`);
  await res.body?.cancel();
}
