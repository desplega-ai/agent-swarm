import { describe, expect, test } from "bun:test";
import {
  parseGithubShorthand,
  parseSwarmLink,
  parseSwarmLinkOrRef,
  type SwarmLink,
  type SwarmLinkOrigins,
} from "./swarm-links";

const ORIGINS: SwarmLinkOrigins = {
  dashboard: "https://swarm.example.com",
  configuredDashboard: "https://dash.example.com",
  agentFsLive: "https://fs.example.com",
  agentFsApi: "https://fs-api.example.com/agent-fs",
};
const PAGE_ID = "cfd9bc4bc838487ea7cde4708dfb4dc1";
const FILE = "https://fs.example.com/file/~/org-1/drive-1";

const parse = (href: string, origins: SwarmLinkOrigins = ORIGINS) => parseSwarmLink(href, origins);

describe("parseSwarmLink: dashboard", () => {
  test("a route with an id on the dashboard origin", () => {
    expect(parse(`https://swarm.example.com/pages/${PAGE_ID}`)).toEqual({
      type: "dashboard",
      route: "pages",
      id: PAGE_ID,
      path: `/pages/${PAGE_ID}`,
      href: `https://swarm.example.com/pages/${PAGE_ID}`,
    });
  });

  test("other hosts, unknown routes, and lists are plain links", () => {
    expect(parse(`https://other.example.com/pages/${PAGE_ID}`)).toBeNull();
    expect(parse("https://swarm.example.com/settings/general")).toBeNull();
    expect(parse("https://swarm.example.com/tasks")).toBeNull();
    expect(parse("https://swarm.example.com/workflows/new")).toBeNull();
    expect(parse(`//swarm.example.com/pages/${PAGE_ID}`)).toBeNull();
    expect(parse("mailto:someone@example.com")).toBeNull();
    expect(parse("javascript:alert(1)")).toBeNull();
  });
});

describe("parseSwarmLink: agent-fs", () => {
  test("a live UI file: the decoded name and path", () => {
    expect(parse(`${FILE}/research/My%20notes.md`)).toEqual({
      type: "file",
      name: "My notes.md",
      path: "/research/My notes.md",
      folder: false,
      href: `${FILE}/research/My%20notes.md`,
    });
  });

  test("dot segments and the drive root are plain links", () => {
    expect(parse(`${FILE}/docs/../../other/x.md`)).toBeNull();
    expect(parse(`${FILE}/%2e%2e/x.md`)).toBeNull();
    expect(parse(`${FILE}/`)).toBeNull();
  });
});

type GithubLink = Extract<SwarmLink, { type: "github" }>;
const github = (href: string) => parse(href) as GithubLink;

describe("parseSwarmLink: github", () => {
  test("a PR, with and without a sub-page or a hash", () => {
    expect(github("https://github.com/desplega-ai/agent-swarm/pull/2605")).toEqual({
      type: "github",
      kind: "pull",
      owner: "desplega-ai",
      repo: "agent-swarm",
      number: 2605,
      sha: null,
      href: "https://github.com/desplega-ai/agent-swarm/pull/2605",
    });
    expect(github("https://github.com/o/r/pull/7/files#diff-1")).toMatchObject({
      kind: "pull",
      number: 7,
    });
    expect(github("https://github.com/o/r/pull/7#pullrequestreview-9").href).toBe(
      "https://github.com/o/r/pull/7#pullrequestreview-9",
    );
  });

  test("other github.com pages and hosts are plain links", () => {
    expect(parse("https://github.com/o/r/tree/main/src")).toBeNull();
    expect(parse("https://github.com/o/r/pull/abc")).toBeNull();
    expect(parse("https://github.com/o/r/commit/xyz")).toBeNull();
    expect(parse("https://github.com/o")).toBeNull();
    expect(parse("https://github.com/orgs/desplega-ai")).toBeNull();
    expect(parse("https://github.com/settings/profile")).toBeNull();
    expect(parse("https://gist.github.com/o/r/pull/1")).toBeNull();
    expect(parse("https://github.com.evil.example/o/r/pull/1")).toBeNull();
    expect(parse("https://example.com/o/r/pull/1")).toBeNull();
  });
});

describe("parseGithubShorthand", () => {
  test.each(["0", "000000000"])("rejects issue number #%s", (number) => {
    const raw = `desplega-ai/agent-swarm#${number}`;
    expect(parseGithubShorthand(raw)).toBeNull();
    expect(parseSwarmLinkOrRef(raw, ORIGINS)).toBeNull();
  });

  test.each(["1", "001"])("accepts positive issue number #%s", (number) => {
    const raw = `desplega-ai/agent-swarm#${number}`;
    const expected = {
      type: "github",
      kind: "ref",
      owner: "desplega-ai",
      repo: "agent-swarm",
      number: Number(number),
      sha: null,
      href: `https://github.com/desplega-ai/agent-swarm/issues/${number}`,
    };
    expect(parseGithubShorthand(raw)).toEqual(expected);
    expect(parseSwarmLinkOrRef(raw, ORIGINS)).toEqual(expected);
  });
});

describe("GitHub Enterprise Server web base", () => {
  const GHES: SwarmLinkOrigins = { ...ORIGINS, github: "https://ghe.test" };

  test("only the configured host matches: github.com and other hosts stay plain links", () => {
    expect(parse("https://github.com/o/r/pull/7", GHES)).toBeNull();
    expect(parse("https://www.github.com/o/r/pull/7", GHES)).toBeNull();
    expect(parse("https://ghe.test:8443/o/r/pull/7", GHES)).toBeNull();
  });
});
