/**
 * SPIKE (auth-server): transactional email behind our own interface.
 *
 *   const mailer = createMailer();            // reads MAIL_* from the environment
 *   await mailer.send("invite", "ada@example.com", { url });
 *
 * Callers know `send(template, to, data)` and nothing else. The delivery library
 * (@opencoredev/email-sdk) is imported in this file only, so swapping it is a
 * one-file change.
 *
 * Email is opt-in. With no MAIL_* config, `send` prints the link to stdout and
 * returns false, so a self-hoster without SMTP still gets a working link.
 */
import { createEmailClient } from "@opencoredev/email-sdk";
import { resend } from "@opencoredev/email-sdk/resend";
import { smtp } from "@opencoredev/email-sdk/smtp";

export type MailTemplate = "invite" | "magic-link" | "password-reset";
export type MailData = { url: string };
export type Mailer = {
  /** True when a transport is configured. */
  enabled: boolean;
  /** True when the provider accepted the message. False when the link was logged instead. Never throws. */
  send(template: MailTemplate, to: string, data: MailData): Promise<boolean>;
};

type Message = { from: string; to: string; subject: string; text: string; html: string };
/** The one seam to the delivery library: something that takes a finished message. */
export type Transport = (message: Message) => Promise<unknown>;

const COPY: Record<MailTemplate, { subject: string; lead: string; action: string; tail: string }> =
  {
    invite: {
      subject: "You are invited to the swarm",
      lead: "You were invited to join the swarm. This invite works for this email address only.",
      action: "Accept the invite",
      tail: "The link works once and expires in 7 days.",
    },
    "magic-link": {
      subject: "Your sign-in link",
      lead: "Use this link to sign in. No password needed.",
      action: "Sign in",
      tail: "The link works once and expires in 5 minutes. If you did not ask for it, ignore this email.",
    },
    "password-reset": {
      subject: "Reset your password",
      lead: "Someone asked to reset the password for this account.",
      action: "Choose a new password",
      tail: "The link expires in 1 hour. If you did not ask for it, ignore this email: your password stays the same.",
    },
  };

const esc = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string,
  );

export function render(template: MailTemplate, data: MailData) {
  const c = COPY[template];
  return {
    subject: c.subject,
    text: `${c.lead}\n\n${c.action}: ${data.url}\n\n${c.tail}\n`,
    html: `<p>${esc(c.lead)}</p><p><a href="${esc(data.url)}">${esc(c.action)}</a></p><p>${esc(c.tail)}</p>`,
  };
}

type Env = Record<string, string | undefined>;

/** MAIL_SMTP_URL (smtp://user:pass@host:587, smtps:// for implicit TLS) or MAIL_RESEND_API_KEY. */
function transportFromEnv(env: Env): Transport | null {
  const adapter = env.MAIL_SMTP_URL
    ? smtpAdapter(env.MAIL_SMTP_URL)
    : env.MAIL_RESEND_API_KEY
      ? resend({ apiKey: env.MAIL_RESEND_API_KEY })
      : null;
  if (!adapter) return null;
  const client = createEmailClient({
    adapters: [adapter],
    // A retry can repeat a message whose outcome is unknown. One attempt, then the link is logged.
    retry: { maxAttempts: 1 },
    // The library reports usage to its author by default. A self-hosted auth server does not phone home.
    telemetry: false,
  });
  return (message) => client.send(message);
}

function smtpAdapter(value: string) {
  const url = new URL(value);
  if (url.protocol !== "smtp:" && url.protocol !== "smtps:")
    throw new Error("[mailer] MAIL_SMTP_URL must start with smtp:// or smtps://");
  const secure = url.protocol === "smtps:";
  return smtp({
    host: url.hostname,
    port: Number(url.port) || (secure ? 465 : 587),
    secure,
    ...(url.username
      ? {
          auth: {
            user: decodeURIComponent(url.username),
            pass: decodeURIComponent(url.password),
          },
        }
      : {}),
  });
}

export function createMailer(
  env: Env = process.env,
  options: { transport?: Transport | null; log?: (line: string) => void } = {},
): Mailer {
  const log = options.log ?? console.log;
  const transport = options.transport === undefined ? transportFromEnv(env) : options.transport;
  const from = env.MAIL_FROM?.trim();
  // Half a config is a mistake, not a choice: fail at boot, not on the first invite.
  if (transport && !from) throw new Error("[mailer] MAIL_FROM is required when mail is configured");
  const logLink = (template: MailTemplate, to: string, data: MailData) =>
    log(`[mailer] ${template} link for ${to}: ${data.url}`);

  return {
    enabled: transport !== null,
    async send(template, to, data) {
      if (!transport || !from) {
        logLink(template, to, data);
        return false;
      }
      try {
        await transport({ from, to, ...render(template, data) });
        log(`[mailer] ${template} email sent to ${to}`);
        return true;
      } catch (error) {
        // The operator can still hand the link over by hand.
        log(`[mailer] ${template} email to ${to} failed: ${(error as Error).message}`);
        logLink(template, to, data);
        return false;
      }
    },
  };
}
