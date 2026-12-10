import { expect, test } from "bun:test";
import { createMailer, render, type Transport } from "./index";

const url = "https://auth.example.test/invite/abc";

test("no mail config: the link is logged and nothing is sent", async () => {
  const lines: string[] = [];
  const mailer = createMailer({}, { log: (l) => lines.push(l) });
  expect(mailer.enabled).toBe(false);
  expect(await mailer.send("invite", "ada@example.test", { url })).toBe(false);
  expect(lines).toEqual([`[mailer] invite link for ada@example.test: ${url}`]);
});

test("configured: one message to the one address, link in text and html", async () => {
  const sent: Parameters<Transport>[0][] = [];
  const mailer = createMailer(
    { MAIL_FROM: "Swarm <no-reply@example.test>" },
    { transport: async (m) => void sent.push(m), log: () => {} },
  );
  expect(await mailer.send("magic-link", "ada@example.test", { url })).toBe(true);
  expect(sent).toHaveLength(1);
  expect(sent[0]?.to).toBe("ada@example.test");
  expect(sent[0]?.from).toBe("Swarm <no-reply@example.test>");
  expect(sent[0]?.text).toContain(url);
  expect(sent[0]?.html).toContain(`href="${url}"`);
});

test("a failed send falls back to the logged link and does not throw", async () => {
  const lines: string[] = [];
  const mailer = createMailer(
    { MAIL_FROM: "no-reply@example.test" },
    {
      transport: async () => {
        throw new Error("connection refused");
      },
      log: (l) => lines.push(l),
    },
  );
  expect(await mailer.send("password-reset", "ada@example.test", { url })).toBe(false);
  expect(lines.join("\n")).toContain("connection refused");
  expect(lines.at(-1)).toBe(`[mailer] password-reset link for ada@example.test: ${url}`);
});

test("a transport without MAIL_FROM fails at boot", () => {
  expect(() => createMailer({ MAIL_SMTP_URL: "smtp://localhost:1025" })).toThrow("MAIL_FROM");
  expect(() => createMailer({ MAIL_FROM: "a@b.test", MAIL_SMTP_URL: "http://x" })).toThrow(
    "smtp://",
  );
});

test("html escapes the link", () => {
  expect(render("invite", { url: 'https://x.test/?a="><b>' }).html).not.toContain('"><b>');
});
