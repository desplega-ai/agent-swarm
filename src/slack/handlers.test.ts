import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import * as dbModule from "../be/db";
import * as siblingAwarenessModule from "../tasks/sibling-awareness";
import { finalizeSlackMessageReaction } from "./ack";
import { createAssistant } from "./assistant";
import * as slackEnrichModule from "./enrich";
import type { SlackFile } from "./files";
import {
  checkUserAccess,
  isBotMessage,
  isSwarmThreadRoot,
  isUserAllowed,
  LOOKUP_USER_TEAM,
  registerMessageHandler,
  type UserFilterConfig,
} from "./handlers";
import { buildAttachmentText, buildEffectiveText } from "./inbound-files";
import { SLACK_REACTION_CONFIG_KEYS } from "./reaction-shortcode";

describe("checkUserAccess", () => {
  describe("when filtering is disabled (empty config)", () => {
    const config: UserFilterConfig = {
      allowedEmailDomains: [],
      allowedUserIds: [],
    };

    test("allows any user regardless of email", () => {
      expect(checkUserAccess("U123", "user@example.com", config)).toBe(true);
    });
  });

  describe("when only user IDs are configured", () => {
    const config: UserFilterConfig = {
      allowedEmailDomains: [],
      allowedUserIds: ["U123", "U456"],
    };

    test("allows whitelisted user ID", () => {
      expect(checkUserAccess("U123", null, config)).toBe(true);
      expect(checkUserAccess("U456", "any@example.com", config)).toBe(true);
    });

    test("denies non-whitelisted user ID", () => {
      expect(checkUserAccess("U789", null, config)).toBe(false);
      expect(checkUserAccess("U999", "user@company.com", config)).toBe(false);
    });
  });

  describe("when only email domains are configured", () => {
    const config: UserFilterConfig = {
      allowedEmailDomains: ["company.com", "partner.org"],
      allowedUserIds: [],
    };

    test("allows user with allowed email domain", () => {
      expect(checkUserAccess("U123", "user@company.com", config)).toBe(true);
      expect(checkUserAccess("U456", "admin@partner.org", config)).toBe(true);
    });

    test("denies user with non-allowed email domain", () => {
      expect(checkUserAccess("U123", "user@other.com", config)).toBe(false);
      expect(checkUserAccess("U456", "user@competitor.org", config)).toBe(false);
    });

    test("denies user with null email", () => {
      expect(checkUserAccess("U123", null, config)).toBe(false);
    });

    test("denies user with invalid email format", () => {
      expect(checkUserAccess("U123", "invalid-email", config)).toBe(false);
      expect(checkUserAccess("U123", "no-at-sign", config)).toBe(false);
      expect(checkUserAccess("U123", "@no-local-part.com", config)).toBe(false);
    });
  });

  describe("when both user IDs and email domains are configured", () => {
    const config: UserFilterConfig = {
      allowedEmailDomains: ["company.com"],
      allowedUserIds: ["U123"],
    };

    test("allows non-whitelisted user with allowed email domain", () => {
      expect(checkUserAccess("U456", "user@company.com", config)).toBe(true);
    });

    test("denies non-whitelisted user with non-allowed email domain", () => {
      expect(checkUserAccess("U456", "user@other.com", config)).toBe(false);
    });
  });

  describe("edge cases", () => {
    test("handles email with multiple @ symbols", () => {
      const config: UserFilterConfig = {
        allowedEmailDomains: ["company.com"],
        allowedUserIds: [],
      };
      // The domain extraction takes everything after first @
      expect(checkUserAccess("U123", "user@fake@company.com", config)).toBe(false);
    });

    test("handles subdomain emails", () => {
      const config: UserFilterConfig = {
        allowedEmailDomains: ["company.com"],
        allowedUserIds: [],
      };
      // Subdomain should NOT match parent domain
      expect(checkUserAccess("U123", "user@sub.company.com", config)).toBe(false);
    });

    test("exact domain match required (not partial)", () => {
      const config: UserFilterConfig = {
        allowedEmailDomains: ["company.com"],
        allowedUserIds: [],
      };
      expect(checkUserAccess("U123", "user@mycompany.com", config)).toBe(false);
      expect(checkUserAccess("U123", "user@company.com.au", config)).toBe(false);
    });
  });
});

describe("isUserAllowed", () => {
  const usersInfo = mock(async () => ({ ok: true, user: {} }));
  const authTest = mock(async () => ({ ok: true, team_id: "T_OURS" }));
  const client = { auth: { test: authTest }, users: { info: usersInfo } } as never;
  let enrichSpy: ReturnType<typeof spyOn<typeof slackEnrichModule, "enrichSlackUserEmail">>;
  let logSpy: ReturnType<typeof spyOn<typeof console, "log">>;

  // isUserAllowed reads SLACK_ALLOWED_* on each call, so each case gets a wrapper that
  // applies its own env for the duration of the call and then restores the old values.
  const ENV_KEYS = ["SLACK_ALLOWED_EMAIL_DOMAINS", "SLACK_ALLOWED_USER_IDS"] as const;
  async function loadIsUserAllowed(env: {
    SLACK_ALLOWED_EMAIL_DOMAINS?: string;
    SLACK_ALLOWED_USER_IDS?: string;
  }): Promise<typeof isUserAllowed> {
    return async (...args) => {
      const saved = ENV_KEYS.map((key) => [key, process.env[key]] as const);
      try {
        for (const key of ENV_KEYS) {
          if (env[key] === undefined) delete process.env[key];
          else process.env[key] = env[key];
        }
        return await isUserAllowed(...args);
      } finally {
        for (const [key, value] of saved) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    };
  }

  beforeEach(() => {
    usersInfo.mockClear();
    enrichSpy = spyOn(slackEnrichModule, "enrichSlackUserEmail");
    logSpy = spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    enrichSpy.mockRestore();
    logSpy.mockRestore();
  });

  const loggedLines = () => logSpy.mock.calls.map((call) => String(call[0]));

  describe("filtering off (neither env var set)", () => {
    test("allows everyone without an email lookup", async () => {
      const allowed = await loadIsUserAllowed({});
      expect(await allowed(client, "U_ANY")).toBe(true);
      expect(enrichSpy).not.toHaveBeenCalled();
      expect(usersInfo).not.toHaveBeenCalled();
    });

    test("treats blank and comma-only values as unset", async () => {
      const allowed = await loadIsUserAllowed({
        SLACK_ALLOWED_EMAIL_DOMAINS: " , ",
        SLACK_ALLOWED_USER_IDS: ",",
      });
      expect(await allowed(client, "U_ANY")).toBe(true);
      expect(enrichSpy).not.toHaveBeenCalled();
    });
  });

  describe("user IDs only", () => {
    const env = { SLACK_ALLOWED_USER_IDS: " U_LISTED , U_SECOND ," };

    test("allows trimmed allowlisted IDs without an email lookup", async () => {
      const allowed = await loadIsUserAllowed(env);
      expect(await allowed(client, "U_LISTED")).toBe(true);
      expect(await allowed(client, "U_SECOND")).toBe(true);
      expect(enrichSpy).not.toHaveBeenCalled();
      expect(usersInfo).not.toHaveBeenCalled();
    });

    test("denies an unlisted ID without an email lookup", async () => {
      enrichSpy.mockResolvedValue("person@company.com");
      const allowed = await loadIsUserAllowed(env);
      expect(await allowed(client, "U_OTHER")).toBe(false);
      expect(enrichSpy).not.toHaveBeenCalled();
      expect(usersInfo).not.toHaveBeenCalled();
    });
  });

  describe("email domains only", () => {
    const env = { SLACK_ALLOWED_EMAIL_DOMAINS: " Company.COM , other.org " };

    test("allows trimmed, case-insensitive domains after one lookup", async () => {
      const allowed = await loadIsUserAllowed(env);
      enrichSpy.mockResolvedValue("person@company.com");
      expect(await allowed(client, "U_A")).toBe(true);
      enrichSpy.mockResolvedValue("person@Other.Org");
      expect(await allowed(client, "U_B")).toBe(true);
      expect(enrichSpy).toHaveBeenCalledTimes(2);
      expect(enrichSpy).toHaveBeenNthCalledWith(1, client, "U_A");
      expect(enrichSpy).toHaveBeenNthCalledWith(2, client, "U_B");
      expect(loggedLines()).toEqual([]);
    });

    test("denies and logs a domain that is not allowed, or a sender from another team", async () => {
      enrichSpy.mockResolvedValue("person@evil.com");
      const allowed = await loadIsUserAllowed(env);
      expect(await allowed(client, "U_OTHER")).toBe(false);

      // An allowed domain admits a sender from this team, never one from another team.
      slackEnrichModule.resetSlackTeamIdCacheForTesting();
      enrichSpy.mockResolvedValue("person@company.com");
      expect(await allowed(client, "U_SAME", "T_OURS")).toBe(true);
      expect(await allowed(client, "U_PARTNER", "T_PARTNER")).toBe(false);

      // An event with no `user_team` (Work Object details) reads the team from users.info.
      const teams: Record<string, { team_id?: string; enterprise_user?: object }> = {
        U_SAME: { team_id: "T_OURS" },
        U_PARTNER: { team_id: "T_PARTNER" },
        U_GRID: { team_id: "T_WS2", enterprise_user: { enterprise_id: "E_ORG" } },
        U_GUEST: { team_id: "T_GUEST", enterprise_user: { enterprise_id: "E_GUEST" } },
      };
      usersInfo.mockImplementation((async ({ user }: { user: string }) => {
        if (!teams[user]) throw new Error("users.info failed");
        return { ok: true, user: teams[user] };
      }) as never);
      try {
        expect(await allowed(client, "U_SAME", LOOKUP_USER_TEAM)).toBe(true);
        expect(await allowed(client, "U_PARTNER", LOOKUP_USER_TEAM)).toBe(false);
        expect(await allowed(client, "U_GONE", LOOKUP_USER_TEAM)).toBe(false);

        // auth.test failed: our team is unknown, so no team matches it.
        slackEnrichModule.resetSlackTeamIdCacheForTesting();
        authTest.mockImplementationOnce(async () => {
          throw new Error("auth.test failed");
        });
        expect(await allowed(client, "U_SAME", LOOKUP_USER_TEAM)).toBe(false);

        // Org-wide install: auth.test may name the org, and senders carry a workspace id,
        // so the sender's org decides.
        slackEnrichModule.resetSlackTeamIdCacheForTesting();
        authTest.mockImplementationOnce(async () => ({
          ok: true,
          team_id: "E_ORG",
          enterprise_id: "E_ORG",
          is_enterprise_install: true,
        }));
        expect(await allowed(client, "U_GRID", "T_WS2")).toBe(true);
        expect(await allowed(client, "U_GRID", LOOKUP_USER_TEAM)).toBe(true);
        expect(await allowed(client, "U_GUEST", "T_GUEST")).toBe(false);
      } finally {
        usersInfo.mockImplementation(async () => ({ ok: true, user: {} }));
        slackEnrichModule.resetSlackTeamIdCacheForTesting();
      }
      expect(loggedLines()).toEqual([
        '[Slack] User U_OTHER email domain "evil.com" not in allowed list',
        "[Slack] User U_PARTNER is from another Slack team, denying email-domain access",
        "[Slack] User U_PARTNER is from another Slack team, denying email-domain access",
        "[Slack] User U_GONE has no readable Slack team, denying email-domain access",
        "[Slack] User U_SAME: our own Slack team is unknown, denying email-domain access",
        "[Slack] User U_GUEST is from another Slack team, denying email-domain access",
      ]);
    });
  });

  describe("user IDs and email domains", () => {
    const env = {
      SLACK_ALLOWED_EMAIL_DOMAINS: "company.com",
      SLACK_ALLOWED_USER_IDS: "U_LISTED",
    };

    test("allows an allowlisted ID without an email lookup", async () => {
      const allowed = await loadIsUserAllowed(env);
      expect(await allowed(client, "U_LISTED")).toBe(true);
      expect(enrichSpy).not.toHaveBeenCalled();
      expect(usersInfo).not.toHaveBeenCalled();
    });

    test("allows an unlisted ID whose email domain is allowed", async () => {
      enrichSpy.mockResolvedValue("person@Company.com");
      const allowed = await loadIsUserAllowed(env);
      expect(await allowed(client, "U_OTHER")).toBe(true);
      expect(enrichSpy).toHaveBeenCalledTimes(1);
      expect(enrichSpy).toHaveBeenCalledWith(client, "U_OTHER");
      expect(loggedLines()).toEqual([]);
    });

    test("denies and logs a user with no email", async () => {
      enrichSpy.mockResolvedValue(null);
      const allowed = await loadIsUserAllowed(env);
      expect(await allowed(client, "U_OTHER")).toBe(false);
      expect(loggedLines()).toEqual(["[Slack] User U_OTHER has no email, denying access"]);
    });
  });
});

// Helper to create a minimal SlackFile for testing
function makeFile(overrides: Partial<SlackFile> = {}): SlackFile {
  return {
    id: "F0TEST123",
    name: "test_file.txt",
    mimetype: "text/plain",
    filetype: "txt",
    size: 1024,
    url_private: "https://files.slack.com/private",
    url_private_download: "https://files.slack.com/download",
    ...overrides,
  };
}

describe("buildAttachmentText", () => {
  test("formats a single file", () => {
    const files = [
      makeFile({ id: "F001", name: "voice.m4a", mimetype: "audio/mp4", size: 156000 }),
    ];
    expect(buildAttachmentText(files)).toBe("[File: voice.m4a (audio/mp4, 152.3 KB) id=F001]");
  });
});

describe("buildEffectiveText", () => {
  test("returns text as-is when no files", () => {
    expect(buildEffectiveText("hello world")).toBe("hello world");
    expect(buildEffectiveText("hello world", undefined)).toBe("hello world");
    expect(buildEffectiveText("hello world", [])).toBe("hello world");
  });

  test("returns attachment text when no text", () => {
    const files = [makeFile({ id: "F001", name: "voice.m4a", mimetype: "audio/mp4", size: 1024 })];
    const result = buildEffectiveText(undefined, files);
    expect(result).toBe("[File: voice.m4a (audio/mp4, 1.0 KB) id=F001]");
  });

  test("combines text and files when both present", () => {
    const files = [
      makeFile({ id: "F001", name: "screenshot.png", mimetype: "image/png", size: 2048 }),
    ];
    const result = buildEffectiveText("<@UBOT> fix this bug", files);
    expect(result).toContain("<@UBOT> fix this bug");
    expect(result).toContain("[File: screenshot.png (image/png,");
    expect(result).toContain("\n\n");
  });
});

describe("isBotMessage", () => {
  describe("detects bot messages", () => {
    test("returns true for subtype bot_message", () => {
      expect(isBotMessage({ subtype: "bot_message" })).toBe(true);
    });

    test("returns true when bot_id is present", () => {
      expect(isBotMessage({ bot_id: "B0123456" })).toBe(true);
    });
  });

  describe("detects bot messages by user ID", () => {
    test("returns true when user matches botUserId", () => {
      expect(isBotMessage({ user: "UBOT123" }, "UBOT123")).toBe(true);
    });

    test("returns false when botUserId is null", () => {
      expect(isBotMessage({ user: "UBOT123" }, null)).toBe(false);
    });
  });

  describe("allows human messages", () => {
    test("returns false for regular user message (no subtype, no bot_id)", () => {
      expect(isBotMessage({})).toBe(false);
    });

    test("returns false for human user when botUserId is known", () => {
      expect(isBotMessage({ user: "UHUMAN789" }, "UBOT123")).toBe(false);
    });
  });
});

describe("isSwarmThreadRoot", () => {
  test("matches our bot by user ID (non-persona post)", () => {
    expect(isSwarmThreadRoot({ user: "UBOT123" }, "UBOT123", "B_SWARM")).toBe(true);
  });

  test("matches our bot by bot_id (persona post omits user)", () => {
    // Posts with username/icon_emoji override carry bot_id but no user field.
    expect(isSwarmThreadRoot({ bot_id: "B_SWARM" }, "UBOT123", "B_SWARM")).toBe(true);
  });

  test("does NOT match a different bot in the workspace", () => {
    // A thread started by some OTHER bot must not be treated as swarm-started.
    expect(isSwarmThreadRoot({ bot_id: "B_OTHER", user: "UOTHER" }, "UBOT123", "B_SWARM")).toBe(
      false,
    );
  });

  test("does NOT match a human-started thread", () => {
    expect(isSwarmThreadRoot({ user: "UHUMAN456" }, "UBOT123", "B_SWARM")).toBe(false);
  });

  test("returns false when our bot identity is unknown", () => {
    expect(isSwarmThreadRoot({ bot_id: "B_SWARM", user: "UBOT123" }, null, null)).toBe(false);
  });

  test("falls back to bot_id when bot user ID is unknown but bot_id is", () => {
    expect(isSwarmThreadRoot({ bot_id: "B_SWARM" }, null, "B_SWARM")).toBe(true);
  });
});

describe("Slack accepted-message acknowledgements", () => {
  const previousEnv = {
    ADDITIVE_SLACK: process.env.ADDITIVE_SLACK,
    SLACK_RENDER_V2: process.env.SLACK_RENDER_V2,
    SLACK_THREAD_STEERING: process.env.SLACK_THREAD_STEERING,
    STEERING_ENABLED: process.env.STEERING_ENABLED,
  };

  const lead = {
    id: "11111111-2222-3333-4444-555555555555",
    name: "Test Lead",
    isLead: true,
    status: "idle",
  };
  const completedTask = {
    id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    agentId: lead.id,
    status: "completed",
  };

  const createTaskSpy = spyOn(siblingAwarenessModule, "createTaskWithSiblingAwareness");
  const getAgentByIdSpy = spyOn(dbModule, "getAgentById");
  const getAgentWorkingOnThreadSpy = spyOn(dbModule, "getAgentWorkingOnThread");
  const getAllAgentsSpy = spyOn(dbModule, "getAllAgents");
  const getLatestLeadTaskInThreadSpy = spyOn(dbModule, "getLatestLeadTaskInThread");
  const getMostRecentTaskInThreadSpy = spyOn(dbModule, "getMostRecentTaskInThread");
  const resolveSlackUserIdSpy = spyOn(slackEnrichModule, "resolveSlackUserId");

  const reactionsAdd = mock(async () => ({ ok: true }));
  const client = {
    auth: {
      test: async () => ({ user_id: "U_SWARM_BOT", bot_id: "B_SWARM_BOT" }),
    },
    conversations: {
      replies: async () => ({ messages: [], ok: true }),
    },
    reactions: { add: reactionsAdd },
  };

  let messageHandler: ((args: Record<string, unknown>) => Promise<void>) | undefined;
  let assistantMessageHandler: ((args: Record<string, unknown>) => Promise<void>) | undefined;

  beforeAll(() => {
    process.env.ADDITIVE_SLACK = "false";
    process.env.SLACK_RENDER_V2 = "false";
    process.env.SLACK_THREAD_STEERING = "lead";
    process.env.STEERING_ENABLED = "true";

    registerMessageHandler({
      event: (eventType: string, handler: (args: Record<string, unknown>) => Promise<void>) => {
        if (eventType === "message") messageHandler = handler;
      },
    } as never);
    assistantMessageHandler = (
      createAssistant() as never as {
        userMessage: Array<(args: Record<string, unknown>) => Promise<void>>;
      }
    ).userMessage[0];
  });

  beforeEach(() => {
    createTaskSpy.mockClear();
    getAgentByIdSpy.mockClear();
    getAgentWorkingOnThreadSpy.mockClear();
    getAllAgentsSpy.mockClear();
    getLatestLeadTaskInThreadSpy.mockClear();
    getMostRecentTaskInThreadSpy.mockClear();
    resolveSlackUserIdSpy.mockClear();
    reactionsAdd.mockClear();

    createTaskSpy.mockImplementation(() => ({ id: "new-follow-up-task" }) as never);
    getAgentByIdSpy.mockImplementation(() => lead as never);
    getAgentWorkingOnThreadSpy.mockImplementation(() => lead as never);
    getAllAgentsSpy.mockImplementation(() => [lead] as never);
    getLatestLeadTaskInThreadSpy.mockImplementation(() => completedTask as never);
    getMostRecentTaskInThreadSpy.mockImplementation(() => completedTask as never);
    resolveSlackUserIdSpy.mockImplementation(async () => undefined);

    for (const key of Object.values(SLACK_REACTION_CONFIG_KEYS)) delete process.env[key];
  });

  afterEach(() => {
    for (const key of Object.values(SLACK_REACTION_CONFIG_KEYS)) delete process.env[key];
  });

  afterAll(() => {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    mock.restore();
  });

  test("thread reply to the Lead opts out of the latest task's outputSchema", async () => {
    await messageHandler!({
      event: {
        type: "message",
        channel: "D_THREAD_SCHEMA_TEST",
        thread_ts: "2100000001.000001",
        ts: "2100000001.000002",
        text: "<@U_SWARM_BOT> status?",
        user: "U_HUMAN",
      },
      body: { event_id: "evt_thread_schema_optout_001" },
      client,
      say: mock(async () => {}),
    });

    expect(createTaskSpy).toHaveBeenCalledTimes(1);
    expect(createTaskSpy.mock.calls[0]![1]).toMatchObject({
      parentTaskId: completedTask.id,
      inheritParentOutputSchema: false,
    });
  });

  test("direct steering wires its timestamp, reaction, and early exit", async () => {
    const source = await Bun.file(new URL("handlers.ts", import.meta.url)).text();
    expect(source).toContain("messageTimestamps: [msg.ts]");
    expect(source).toMatch(/if \(steering\) \{[\s\S]*?reactionName\("steered"\)[\s\S]*?continue;/);
  });

  test("assistant thread reply opts out of the latest task's outputSchema", async () => {
    await assistantMessageHandler!({
      message: {
        channel: "D_ASSISTANT_SCHEMA_TEST",
        thread_ts: "2200000001.000001",
        ts: "2200000001.000002",
        text: "status?",
        user: "U_HUMAN",
      },
      body: { event_id: "evt_assistant_schema_optout_001" },
      client,
      say: mock(async () => {}),
      setStatus: mock(async () => {}),
      setTitle: mock(async () => {}),
      getThreadContext: mock(async () => ({})),
    });

    expect(createTaskSpy).toHaveBeenCalledTimes(1);
    expect(createTaskSpy.mock.calls[0]![1]).toMatchObject({
      parentTaskId: completedTask.id,
      inheritParentOutputSchema: false,
    });
  });

  test("finalization removes every acceptance-stage name, tolerating no_reaction and message_not_found, before adding the outcome", async () => {
    const remove = mock(async ({ name }: { name: string }) => {
      if (name !== "zap")
        throw { data: { error: name === "eyes" ? "no_reaction" : "message_not_found" } };
    });
    const add = mock(async () => {});

    await finalizeSlackMessageReaction(
      { reactions: { add, remove } } as never,
      "D_THREAD_ACK_TEST",
      "2100000000.000004",
      "white_check_mark",
    );

    expect(remove.mock.calls.map(([call]) => call.name).sort()).toEqual(
      ["eyes", "heavy_plus_sign", "zap", "speech_balloon"].sort(),
    );
    expect(add).toHaveBeenCalledWith({
      channel: "D_THREAD_ACK_TEST",
      name: "white_check_mark",
      timestamp: "2100000000.000004",
    });
  });
});
