import type { Page, Request } from "@playwright/test";
import { expect, test } from "../fixtures";

interface ConfigRow {
  id: string;
  key: string;
  value: string;
}

const FEEDBACK = "https://feedback.e2e.test/v1/feedback";
const KEYS = [
  "SWARM_ORG_ACQUISITION_SOURCE",
  "SWARM_ORG_ACQUISITION_DETAIL",
  "SWARM_ORG_ACQUISITION_ASSISTANT",
  "feedback_endpoint",
];

/** Stub the feedback proxy (CORS included) and collect what the dashboard posts to it. */
async function stubFeedback(page: Page): Promise<Array<Record<string, unknown>>> {
  const posts: Array<Record<string, unknown>> = [];
  const cors = {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "POST, OPTIONS",
    "access-control-allow-headers": "content-type",
  };
  await page.route(`${FEEDBACK}**`, async (route) => {
    const request: Request = route.request();
    if (request.method() === "POST") posts.push(request.postDataJSON());
    await route.fulfill({ status: request.method() === "OPTIONS" ? 204 : 200, headers: cors });
  });
  return posts;
}

/** Hold `method` requests to `path` on the API until the returned function runs. */
async function holdRequests(page: Page, method: string, path: string): Promise<() => void> {
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    (url) => url.pathname === path,
    async (route) => {
      if (route.request().method() === method) await released;
      await route.fallback();
    },
  );
  return release;
}

/**
 * Answer the next `count` page reads of the global config rows with 503 (CORS
 * included, so the app sees the status), then pass reads through. Returns how
 * many it failed.
 */
async function failConfigReads(page: Page, count: number): Promise<() => number> {
  let failed = 0;
  await page.route(
    (url) => url.pathname === "/api/config" && url.searchParams.get("scope") === "global",
    async (route) => {
      const request = route.request();
      if (request.method() !== "GET" || failed >= count) return route.fallback();
      failed += 1;
      await route.fulfill({
        status: 503,
        headers: {
          "access-control-allow-origin": request.headers().origin ?? "*",
          "access-control-allow-credentials": "true",
        },
        json: { error: "e2e: config read down" },
      });
    },
  );
  return () => failed;
}

/** A global config row's value, or "" when no row holds it. */
async function storedValue(
  api: { get<T>(path: string): Promise<T> },
  key: string,
): Promise<string> {
  const { configs } = await api.get<{ configs: ConfigRow[] }>("/api/config?scope=global");
  return configs.find((row) => row.key === key)?.value ?? "";
}

test.describe("how did you hear about us", () => {
  test.describe.configure({ mode: "serial" });

  test.beforeEach(async ({ api, seed }) => {
    test.skip(!seed, "remote run without seed");
    await api.put("/api/config", {
      scope: "global",
      key: "feedback_endpoint",
      value: FEEDBACK,
      isSecret: false,
    });
  });

  test.afterEach(async ({ api, seed }) => {
    if (!seed) return;
    const { configs } = await api.get<{ configs: ConfigRow[] }>("/api/config?scope=global");
    for (const row of configs.filter((entry) => KEYS.includes(entry.key))) {
      await api.delete(`/api/config/${row.id}`);
    }
  });

  test("the Home card asks once setup is done, stores a pick, and posts it to the feedback channel", async ({
    page,
    api,
    clean,
  }) => {
    const posts = await stubFeedback(page);
    // A pick made before the user ID resolves stored the answer and never posted it.
    const releaseUsers = await holdRequests(page, "GET", "/api/users");
    let usersReleased = false;
    setTimeout(() => {
      usersReleased = true;
      releaseUsers();
    }, 2_000);
    await page.goto("/");
    const card = page.getByRole("region", { name: "One quick question" });
    await expect(card).toBeVisible();
    expect(usersReleased).toBe(true);
    await card.getByRole("radio", { name: "GitHub" }).click();
    await expect(card).toBeHidden();

    const { configs } = await api.get<{ configs: ConfigRow[] }>("/api/config?scope=global");
    expect(configs.find((row) => row.key === "SWARM_ORG_ACQUISITION_SOURCE")?.value).toBe("github");
    await expect.poll(() => posts.length).toBe(1);
    expect(posts[0]).toMatchObject({
      acquisition_source: "github",
      message: "[acquisition] source=github surface=home_card",
      newsletter_consent: false,
    });
    await clean.assertClean();
  });

  test("the Home card's Other takes optional Where? text, then stores and posts both", async ({
    page,
    api,
    clean,
  }) => {
    const posts = await stubFeedback(page);
    await page.goto("/");
    const card = page.getByRole("region", { name: "One quick question" });
    await card.getByRole("radio", { name: "Other" }).click();
    // Other waits for Send, so the text box is still there.
    const where = card.getByLabel("Where? (optional)");
    await expect(where).toHaveAttribute("maxlength", "120");
    await where.fill("A friend's Discord");
    await card.getByRole("button", { name: "Send" }).click();
    await expect(card).toBeHidden();

    const { configs } = await api.get<{ configs: ConfigRow[] }>("/api/config?scope=global");
    expect(configs.find((row) => row.key === "SWARM_ORG_ACQUISITION_SOURCE")?.value).toBe("other");
    expect(configs.find((row) => row.key === "SWARM_ORG_ACQUISITION_DETAIL")?.value).toBe(
      "A friend's Discord",
    );
    await expect
      .poll(() => posts.at(-1)?.message)
      .toBe("[acquisition] source=other surface=home_card\nA friend's Discord");
    await clean.assertClean();
  });

  test("the Home card's AI assistant asks Which one? and What did you ask?, then stores and posts both", async ({
    page,
    api,
    clean,
  }) => {
    const posts = await stubFeedback(page);
    await page.goto("/");
    const card = page.getByRole("region", { name: "One quick question" });
    await card.getByRole("radio", { name: "An AI assistant" }).click();
    await card.getByRole("radio", { name: "Claude Code", exact: true }).click();
    const asked = card.getByLabel("What did you ask? (optional)");
    await expect(asked).toHaveAttribute("maxlength", "200");
    // One note: the AI fields' note replaces the card's generic footer.
    await expect(card.getByText(/goes to the Agent Swarm team/)).toHaveCount(1);
    await expect(card.getByText("this text included, goes to the Agent Swarm team")).toBeVisible();
    await asked.fill("open source agent orchestration");
    await card.getByRole("button", { name: "Send" }).click();
    await expect(card).toBeHidden();

    const { configs } = await api.get<{ configs: ConfigRow[] }>("/api/config?scope=global");
    const stored = (key: string) => configs.find((row) => row.key === key)?.value;
    expect(stored("SWARM_ORG_ACQUISITION_SOURCE")).toBe("ai_assistant");
    expect(stored("SWARM_ORG_ACQUISITION_ASSISTANT")).toBe("claude_code");
    expect(stored("SWARM_ORG_ACQUISITION_DETAIL")).toBe("open source agent orchestration");
    await expect.poll(() => posts.length).toBe(1);
    expect(posts[0]).toMatchObject({
      acquisition_source: "ai_assistant",
      message:
        "[acquisition] source=ai_assistant assistant=claude_code surface=home_card\nopen source agent orchestration",
    });
    await clean.assertClean();
  });

  test("a failed Where? write keeps the Home card, and Send again stores both and posts once", async ({
    page,
    api,
  }) => {
    const posts = await stubFeedback(page);
    let detailDown = true;
    await page.route(
      (url) => url.pathname === "/api/config",
      async (route) => {
        const request = route.request();
        if (
          detailDown &&
          request.method() === "PUT" &&
          request.postDataJSON()?.key === "SWARM_ORG_ACQUISITION_DETAIL"
        ) {
          await route.fulfill({ status: 503, json: { error: "e2e: detail write down" } });
          return;
        }
        await route.fallback();
      },
    );
    await page.goto("/");
    const card = page.getByRole("region", { name: "One quick question" });
    await card.getByRole("radio", { name: "Other" }).click();
    const where = card.getByLabel("Where? (optional)");
    await where.fill("A friend's Discord");
    const failed = page.waitForResponse(
      (response) => response.status() === 503 && new URL(response.url()).pathname === "/api/config",
    );
    await card.getByRole("button", { name: "Send" }).click();
    await failed;

    // Nothing is stored or posted, and the typed text waits for a retry.
    await expect(card.getByRole("button", { name: "Send" })).toBeEnabled();
    await expect(where).toHaveValue("A friend's Discord");
    let { configs } = await api.get<{ configs: ConfigRow[] }>("/api/config?scope=global");
    expect(configs.some((row) => row.key.startsWith("SWARM_ORG_ACQUISITION_"))).toBe(false);
    expect(posts).toEqual([]);

    detailDown = false;
    await card.getByRole("button", { name: "Send" }).click();
    await expect(card).toBeHidden();
    ({ configs } = await api.get<{ configs: ConfigRow[] }>("/api/config?scope=global"));
    expect(configs.find((row) => row.key === "SWARM_ORG_ACQUISITION_SOURCE")?.value).toBe("other");
    expect(configs.find((row) => row.key === "SWARM_ORG_ACQUISITION_DETAIL")?.value).toBe(
      "A friend's Discord",
    );
    await expect.poll(() => posts.length).toBe(1);
    expect(posts[0]?.message).toBe(
      "[acquisition] source=other surface=home_card\nA friend's Discord",
    );
    // No clean.assertClean(): the stubbed 503 is the point of this test.
  });

  test("the feedback popup stops a paste at 120 characters in Where? and at 150 in the colleague text", async ({
    page,
    api,
    swarm,
    clean,
  }) => {
    const posts = await stubFeedback(page);
    // The fixture stores a fresh dismissal to keep the popup shut; this test wants it open.
    await page.addInitScript(() => {
      for (const key of Object.keys(localStorage)) {
        if (key.startsWith("swarm:feedback-popup:")) localStorage.removeItem(key);
      }
    });
    // A completed workflow run is one of the popup's triggers.
    await page.route(`${swarm.apiUrl}/status`, async (route) => {
      const response = await route.fetch({ maxRetries: 2 });
      const body = await response.json();
      body.instance = { ...(body.instance ?? {}), workflow_runs_completed: 1 };
      await route.fulfill({ response, json: body });
    });
    await page.goto("/");
    const popup = page.locator("[data-feedback-popup]");
    await popup.getByRole("button", { name: "9 out of 10" }).click();
    await popup.getByRole("radio", { name: "Other" }).last().click();
    // insertText is a paste's input path: the browser applies maxlength to it.
    const where = popup.getByRole("textbox", { name: "Where?" });
    await where.focus();
    await page.keyboard.insertText("x".repeat(121));
    await expect(where).toHaveValue("x".repeat(120));
    const colleague = popup.getByRole("textbox", { name: "What would you tell a colleague?" });
    await colleague.focus();
    await page.keyboard.insertText("y".repeat(151));
    await expect(colleague).toHaveValue("y".repeat(150));
    await expect(popup.getByText("150/150")).toBeVisible();
    await popup.getByRole("button", { name: "Submit" }).click();
    await expect
      .poll(() => posts.map((post) => post.message))
      .toEqual(
        expect.arrayContaining([
          `[acquisition] source=other surface=feedback\n${"x".repeat(120)}`,
          "y".repeat(150),
        ]),
      );
    // The popup saves after it posts, the source last: a late save would outlive this test's cleanup.
    await expect.poll(() => storedValue(api, "SWARM_ORG_ACQUISITION_SOURCE")).toBe("other");
    await clean.assertClean();
  });

  test("the feedback popup asks Which one? after An AI assistant and posts the prompt up to 200 characters", async ({
    page,
    api,
    swarm,
    clean,
  }) => {
    const posts = await stubFeedback(page);
    await page.addInitScript(() => {
      for (const key of Object.keys(localStorage)) {
        if (key.startsWith("swarm:feedback-popup:")) localStorage.removeItem(key);
      }
    });
    await page.route(`${swarm.apiUrl}/status`, async (route) => {
      const response = await route.fetch({ maxRetries: 2 });
      const body = await response.json();
      body.instance = { ...(body.instance ?? {}), workflow_runs_completed: 1 };
      await route.fulfill({ response, json: body });
    });
    await page.goto("/");
    const popup = page.locator("[data-feedback-popup]");
    await popup.getByRole("button", { name: "9 out of 10" }).click();
    await popup.getByRole("radio", { name: "An AI assistant" }).click();
    await popup.getByRole("radio", { name: "Perplexity", exact: true }).click();
    // One note: the popup's footer already says Submit sends these answers.
    await expect(popup.getByText(/goes to the Agent Swarm team/)).toHaveCount(0);
    await expect(popup.getByText(/Submit sends these answers to Desplega/)).toBeVisible();
    const asked = popup.getByRole("textbox", { name: "What did you ask?" });
    await asked.focus();
    await page.keyboard.insertText("p".repeat(201));
    await expect(asked).toHaveValue("p".repeat(200));
    await popup.getByRole("button", { name: "Submit" }).click();
    await expect
      .poll(() => posts.map((post) => post.message))
      .toContain(
        `[acquisition] source=ai_assistant assistant=perplexity surface=feedback\n${"p".repeat(200)}`,
      );
    await expect.poll(() => storedValue(api, "SWARM_ORG_ACQUISITION_SOURCE")).toBe("ai_assistant");
    await clean.assertClean();
  });

  test("the setup step lists Grok, not Cursor or Copilot, and stores An AI assistant with its assistant and prompt, and posts them", async ({
    page,
    api,
    clean,
  }) => {
    const posts = await stubFeedback(page);
    await page.goto("/setup?step=source");
    await page.getByRole("radio", { name: /^An AI assistant/ }).check({ force: true });
    await expect(page.getByRole("radio", { name: "Cursor", exact: true })).toHaveCount(0);
    await expect(page.getByRole("radio", { name: "GitHub Copilot", exact: true })).toHaveCount(0);
    await page.getByRole("radio", { name: "Grok", exact: true }).click();
    // One note: the AI fields' note replaces the step's generic footer.
    await expect(page.getByText(/goes to the Agent Swarm team/)).toHaveCount(1);
    await expect(page.getByText(/this text included, goes to the Agent Swarm team/)).toBeVisible();
    const asked = page.getByLabel("What did you ask? (optional)");
    await asked.fill("tools to run many coding agents");
    await asked.blur();

    await expect
      .poll(() => posts.at(-1)?.message)
      .toBe(
        "[acquisition] source=ai_assistant assistant=grok surface=setup\ntools to run many coding agents",
      );
    const { configs } = await api.get<{ configs: ConfigRow[] }>("/api/config?scope=global");
    const stored = (key: string) => configs.find((row) => row.key === key)?.value;
    expect(stored("SWARM_ORG_ACQUISITION_SOURCE")).toBe("ai_assistant");
    expect(stored("SWARM_ORG_ACQUISITION_ASSISTANT")).toBe("grok");
    expect(stored("SWARM_ORG_ACQUISITION_DETAIL")).toBe("tools to run many coding agents");
    await clean.assertClean();
  });

  test("the setup step stores Other with its text and posts both", async ({ page, api, clean }) => {
    const posts = await stubFeedback(page);
    const releaseUsers = await holdRequests(page, "GET", "/api/users");
    await page.goto("/setup?step=source");
    await expect(page.getByRole("heading", { name: "How did you hear about us?" })).toBeVisible();
    const other = page.getByRole("radio", { name: /^Other/ });
    // No pick until the user ID resolves: the post needs it.
    await expect(other).toBeDisabled();
    releaseUsers();
    await expect(other).toBeEnabled();
    await other.check({ force: true });
    const where = page.getByLabel("Where? (optional)");
    await where.fill("A friend's Discord");
    await where.blur();

    await expect
      .poll(async () => {
        const { configs } = await api.get<{ configs: ConfigRow[] }>("/api/config?scope=global");
        return configs.find((row) => row.key === "SWARM_ORG_ACQUISITION_DETAIL")?.value;
      })
      .toBe("A friend's Discord");
    const onboarding = await api.get<{ state: { steps: { source: { status: string } } } }>(
      "/api/onboarding",
    );
    expect(onboarding.state.steps.source.status).toBe("done");
    await expect
      .poll(() => posts.at(-1)?.message)
      .toBe("[acquisition] source=other surface=setup\nA friend's Discord");
    expect(posts.at(-1)).toMatchObject({ acquisition_source: "other" });
    await clean.assertClean();
  });

  test("an edit to a stored Other waits for the user ID, then stores and posts", async ({
    page,
    api,
    clean,
  }) => {
    const posts = await stubFeedback(page);
    for (const [key, value] of [
      ["SWARM_ORG_ACQUISITION_SOURCE", "other"],
      ["SWARM_ORG_ACQUISITION_DETAIL", "A podcast"],
    ]) {
      await api.put("/api/config", { scope: "global", key, value, isSecret: false });
    }
    const releaseUsers = await holdRequests(page, "GET", "/api/users");
    await page.goto("/setup?step=source");
    const where = page.getByLabel("Where? (optional)");
    await expect(where).toHaveValue("A podcast");
    // An edit saved before the user ID resolves stored the text and never posted it.
    await expect(where).toBeDisabled();
    releaseUsers();
    await expect(where).toBeEnabled();
    await where.fill("A friend's Discord");
    await where.blur();

    await expect
      .poll(() => posts.at(-1)?.message)
      .toBe("[acquisition] source=other surface=setup\nA friend's Discord");
    const { configs } = await api.get<{ configs: ConfigRow[] }>("/api/config?scope=global");
    expect(configs.find((row) => row.key === "SWARM_ORG_ACQUISITION_DETAIL")?.value).toBe(
      "A friend's Discord",
    );
    await clean.assertClean();
  });

  test("the API still accepts the dropped Cursor and Copilot assistants and rejects an unknown one", async ({
    api,
  }) => {
    for (const value of ["cursor", "copilot"]) {
      await api.put("/api/config", {
        scope: "global",
        key: "SWARM_ORG_ACQUISITION_ASSISTANT",
        value,
        isSecret: false,
      });
      expect(await storedValue(api, "SWARM_ORG_ACQUISITION_ASSISTANT")).toBe(value);
    }
    await expect(
      api.put("/api/config", {
        scope: "global",
        key: "SWARM_ORG_ACQUISITION_ASSISTANT",
        value: "bard",
        isSecret: false,
      }),
    ).rejects.toThrow("PUT /api/config failed: 400");
    expect(await storedValue(api, "SWARM_ORG_ACQUISITION_ASSISTANT")).toBe("copilot");
  });

  for (const legacy of ["cursor", "copilot"]) {
    test(`a prompt-only edit keeps a stored ${legacy} assistant, shown as Other`, async ({
      page,
      api,
      clean,
    }) => {
      const posts = await stubFeedback(page);
      for (const [key, value] of [
        ["SWARM_ORG_ACQUISITION_SOURCE", "ai_assistant"],
        ["SWARM_ORG_ACQUISITION_ASSISTANT", legacy],
      ]) {
        await api.put("/api/config", { scope: "global", key, value, isSecret: false });
      }
      await page.goto("/setup?step=source");
      const which = page.getByRole("radiogroup", { name: "Which one?" });
      await expect(which.getByRole("radio", { name: "Other" })).toHaveAttribute(
        "aria-checked",
        "true",
      );
      const asked = page.getByLabel("What did you ask? (optional)");
      await expect(asked).toBeEnabled();
      await asked.fill("agents that open pull requests");
      await asked.blur();

      await expect
        .poll(() => storedValue(api, "SWARM_ORG_ACQUISITION_DETAIL"))
        .toBe("agents that open pull requests");
      expect(await storedValue(api, "SWARM_ORG_ACQUISITION_ASSISTANT")).toBe(legacy);
      await expect
        .poll(() => posts.at(-1)?.message)
        .toBe(
          `[acquisition] source=ai_assistant assistant=${legacy} surface=setup\nagents that open pull requests`,
        );
      await clean.assertClean();
    });
  }

  test("a prompt save still in flight does not survive a switch to Other", async ({
    page,
    api,
  }) => {
    const posts = await stubFeedback(page);
    await api.put("/api/config", {
      scope: "global",
      key: "SWARM_ORG_ACQUISITION_SOURCE",
      value: "ai_assistant",
      isSecret: false,
    });
    await page.goto("/setup?step=source");
    const asked = page.getByLabel("What did you ask? (optional)");
    await expect(asked).toBeEnabled();
    const releaseSave = await holdRequests(page, "PUT", "/api/config");
    try {
      const held = page.waitForRequest(
        (request) =>
          request.method() === "PUT" && new URL(request.url()).pathname === "/api/config",
      );
      await asked.fill("open source agent orchestration");
      await asked.blur();
      await held;
      await page
        .getByRole("radiogroup", { name: "How did you hear about us?" })
        .getByRole("radio", { name: /^Other/ })
        .check({ force: true });
      // The refetch after the held save fails (first try plus two retries), so the
      // switch must not compare with the stale rows that still lack the prompt.
      const failedReads = await failConfigReads(page, 3);
      releaseSave();

      await expect
        .poll(() => posts.at(-1)?.message, { timeout: 15000 })
        .toBe("[acquisition] source=other surface=setup");
      expect(failedReads()).toBe(3);
      expect(await storedValue(api, "SWARM_ORG_ACQUISITION_SOURCE")).toBe("other");
      expect(await storedValue(api, "SWARM_ORG_ACQUISITION_DETAIL")).toBe("");
      await page.reload();
      await expect(page.getByLabel("Where? (optional)")).toHaveValue("");
      // No clean.assertClean(): the three stubbed 503 reads are the point of this test.
    } finally {
      releaseSave();
      await page.unrouteAll({ behavior: "ignoreErrors" });
    }
  });

  test("a Grok save still in flight does not survive a switch to GitHub", async ({ page, api }) => {
    const posts = await stubFeedback(page);
    await api.put("/api/config", {
      scope: "global",
      key: "SWARM_ORG_ACQUISITION_SOURCE",
      value: "ai_assistant",
      isSecret: false,
    });
    await page.goto("/setup?step=source");
    await expect(page.getByLabel("What did you ask? (optional)")).toBeEnabled();
    const releaseSave = await holdRequests(page, "PUT", "/api/config");
    try {
      const held = page.waitForRequest(
        (request) =>
          request.method() === "PUT" && new URL(request.url()).pathname === "/api/config",
      );
      await page.getByRole("radio", { name: "Grok", exact: true }).click();
      await held;
      await page
        .getByRole("radiogroup", { name: "How did you hear about us?" })
        .getByRole("radio", { name: /^GitHub/ })
        .check({ force: true });
      // The refetch after the held save fails (first try plus two retries), so the
      // switch must not compare with the stale rows that still lack Grok.
      const failedReads = await failConfigReads(page, 3);
      releaseSave();

      await expect
        .poll(() => posts.at(-1)?.message, { timeout: 15000 })
        .toBe("[acquisition] source=github surface=setup");
      expect(failedReads()).toBe(3);
      expect(await storedValue(api, "SWARM_ORG_ACQUISITION_SOURCE")).toBe("github");
      expect(await storedValue(api, "SWARM_ORG_ACQUISITION_ASSISTANT")).toBe("");
      expect(await storedValue(api, "SWARM_ORG_ACQUISITION_DETAIL")).toBe("");
      // No clean.assertClean(): the three stubbed 503 reads are the point of this test.
    } finally {
      releaseSave();
      await page.unrouteAll({ behavior: "ignoreErrors" });
    }
  });

  test("a switch to Other clears a prompt stored elsewhere after an earlier clear", async ({
    page,
    api,
  }) => {
    const posts = await stubFeedback(page);
    const storeGrok = async (prompt: string) => {
      for (const [key, value] of [
        ["SWARM_ORG_ACQUISITION_SOURCE", "ai_assistant"],
        ["SWARM_ORG_ACQUISITION_DETAIL", prompt],
        ["SWARM_ORG_ACQUISITION_ASSISTANT", "grok"],
      ]) {
        await api.put("/api/config", { scope: "global", key, value, isSecret: false });
      }
    };
    await storeGrok("first");
    await page.goto("/setup?step=source");
    await expect(page.getByLabel("What did you ask? (optional)")).toHaveValue("first");
    const group = page.getByRole("radiogroup", { name: "How did you hear about us?" });
    await group.getByRole("radio", { name: /^GitHub/ }).check({ force: true });
    await expect
      .poll(() => posts.at(-1)?.message)
      .toBe("[acquisition] source=github surface=setup");
    expect(await storedValue(api, "SWARM_ORG_ACQUISITION_DETAIL")).toBe("");

    // Another surface stores a new Grok answer; a successful refetch brings it in.
    await storeGrok("new AI prompt");
    await page.waitForTimeout(2400);
    const refetch = page.waitForResponse(
      (response) =>
        response.request().method() === "GET" &&
        new URL(response.url()).pathname === "/api/config" &&
        new URL(response.url()).searchParams.get("scope") === "global" &&
        response.ok(),
      { timeout: 5000 },
    );
    await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
    const { configs } = (await (await refetch).json()) as { configs: ConfigRow[] };
    expect(configs.find((row) => row.key === "SWARM_ORG_ACQUISITION_DETAIL")?.value).toBe(
      "new AI prompt",
    );
    await page.waitForTimeout(350);

    await group.getByRole("radio", { name: /^Other/ }).check({ force: true });
    await expect.poll(() => posts.at(-1)?.message).toBe("[acquisition] source=other surface=setup");
    const stored = await Promise.all(
      [
        "SWARM_ORG_ACQUISITION_SOURCE",
        "SWARM_ORG_ACQUISITION_DETAIL",
        "SWARM_ORG_ACQUISITION_ASSISTANT",
      ].map((key) => storedValue(api, key)),
    );
    await page.reload();
    const where = await page.getByLabel("Where? (optional)").inputValue();
    expect({ stored, where }).toEqual({ stored: ["other", "", ""], where: "" });
  });

  test("a save in flight holds Skip, so a skipped step never stores an answer", async ({
    page,
    api,
    clean,
  }) => {
    await stubFeedback(page);
    // Earlier tests complete the step; show it unanswered so Skip renders.
    await page.route("**/api/onboarding", async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const response = await route.fetch({ maxRetries: 2 });
      const data = await response.json();
      data.state.steps.source = { status: "todo", at: null, method: null, errorClass: null };
      await route.fulfill({ response, json: data });
    });
    const releaseSave = await holdRequests(page, "PUT", "/api/config");
    try {
      await page.goto("/setup?step=source");
      const skip = page.getByRole("button", { name: /^Skip/ });
      await expect(skip).toBeVisible();
      await expect(skip).not.toHaveAttribute("aria-disabled", "true");

      await page.getByRole("radio", { name: "GitHub" }).check({ force: true });
      await expect(skip).toHaveAttribute("aria-disabled", "true");
      releaseSave();
      await expect
        .poll(async () => {
          const { configs } = await api.get<{ configs: ConfigRow[] }>("/api/config?scope=global");
          return configs.find((row) => row.key === "SWARM_ORG_ACQUISITION_SOURCE")?.value;
        })
        .toBe("github");
      await clean.assertClean();
    } finally {
      // The setup page refetches `/api/onboarding` after the save, so the handler
      // above can still be reading a response body when the test ends. Playwright
      // then throws "Response has been disposed" from the handler and fails an
      // otherwise green test. Drop the routes and let in-flight handlers finish
      // without reporting errors.
      releaseSave();
      await page.unrouteAll({ behavior: "ignoreErrors" });
    }
  });
});
