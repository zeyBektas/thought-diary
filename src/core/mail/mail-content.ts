import type { MailMessage } from './mail-delivery';

export type RenderedMail = { subject: string; text: string; link: string };

const paths: Record<MailMessage['purpose'], string> = {
  EMAIL_VERIFICATION: '/verify-email',
  ORGANIZATION_INVITATION: '/invitations/accept',
};

// The web app origin, matching the CORS origin the API already trusts.
export function frontendOrigin(env: NodeJS.ProcessEnv = process.env) {
  const url = new URL(env.CORS_ORIGIN || 'http://localhost:3000');
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    throw new Error('CORS_ORIGIN must be an http(s) origin');
  return url.origin;
}

// Provider-neutral content shared by every delivery adapter, so adding a real
// provider never changes the verification or invitation workflow. The token is
// carried in the URL fragment, which browsers never send to servers or put in
// request logs; the web page reads it and posts it to the existing API.
export function renderMail(message: MailMessage, origin: string): RenderedMail {
  const link = `${origin}${paths[message.purpose]}#token=${encodeURIComponent(message.token)}`;
  const expires = message.expiresAt.toISOString();
  if (message.purpose === 'EMAIL_VERIFICATION')
    return {
      subject: 'Verify your Thought Diary email address',
      link,
      text: [
        'Confirm that this email address belongs to your Thought Diary account.',
        '',
        `Open this link while signed in: ${link}`,
        '',
        `The link expires at ${expires} and works once. If you did not request it, ignore this message.`,
      ].join('\n'),
    };
  const role = message.invitationType === 'COUNSELOR' ? 'counselor' : 'client';
  return {
    subject: `Invitation to join ${message.organizationName} on Thought Diary`,
    link,
    text: [
      `You have been invited to join ${message.organizationName} on Thought Diary as a ${role}.`,
      '',
      `Sign in with this email address, verify it, then open: ${link}`,
      '',
      `The invitation expires at ${expires}. If you were not expecting it, ignore this message.`,
    ].join('\n'),
  };
}
