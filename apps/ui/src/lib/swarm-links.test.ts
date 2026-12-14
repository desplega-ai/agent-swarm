import { describe, expect, test } from "bun:test";
import {
  parseGithubShorthand,
  parseSwarmLink,
  parseSwarmLinkOrRef,
  type SwarmLink,
  type SwarmLinkOrigins,
  vcsRefOf,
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

describe("parseSwarmLink: VCS providers and their live-state refs", () => {
  const ref = (href: string) => {
    const link = parse(href);
    return link && { link, vcs: vcsRefOf(link) };
  };

  test("GitHub: a PR, an issue and a shorthand ref; commits and repos have no state", () => {
    expect(ref("https://github.com/o/r/pull/7")?.vcs).toEqual({
      provider: "github",
      repo: "o/r",
      kind: "pull",
      number: 7,
    });
    expect(ref("https://github.com/o/r/issues/8")?.vcs).toMatchObject({ kind: "issue", number: 8 });
    const shorthand = parseSwarmLinkOrRef("o/r#9", ORIGINS);
    expect(shorthand && vcsRefOf(shorthand)).toMatchObject({ kind: "ref", number: 9 });
    expect(ref("https://github.com/o/r/commit/abcdef1")?.vcs).toBeNull();
    expect(ref("https://github.com/o/r")?.vcs).toBeNull();
  });

  test("GitLab: an MR and an issue on any host, keyed by the project URL", () => {
    expect(ref("https://gitlab.example.com/g/sub/app/-/merge_requests/12/diffs")).toMatchObject({
      link: { provider: "gitlab", kind: "mr", label: "app!12" },
      vcs: {
        provider: "gitlab",
        repo: "https://gitlab.example.com/g/sub/app",
        kind: "pull",
        number: 12,
      },
    });
    expect(ref("https://gitlab.com/g/app/-/issues/3")).toMatchObject({
      link: { kind: "issue", label: "app#3" },
      vcs: { repo: "https://gitlab.com/g/app", kind: "issue", number: 3 },
    });
    expect(ref("https://gitlab.com/g/app/-/commit/abcdef12")?.vcs).toBeNull();
  });

  test("Bitbucket: a PR, an issue and a commit on bitbucket.org", () => {
    expect(ref("https://bitbucket.org/ws/app/pull-requests/4/overview")).toMatchObject({
      link: { provider: "bitbucket", kind: "pr", label: "app#4", title: "PR ws/app#4" },
      vcs: { provider: "bitbucket", repo: "ws/app", kind: "pull", number: 4 },
    });
    expect(ref("https://bitbucket.org/ws/app/issues/5/some-title")).toMatchObject({
      link: { kind: "issue" },
      vcs: { kind: "issue", number: 5 },
    });
    expect(ref("https://bitbucket.org/ws/app/commits/abcdef12")).toMatchObject({
      link: { kind: "commit", label: "app@abcdef1" },
      vcs: null,
    });
    expect(parse("https://bitbucket.org/ws/app/src/main")).toBeNull();
    expect(parse("https://bitbucket.org.evil.example/ws/app/pull-requests/4")).toBeNull();
  });

  test("Azure Repos: a PR on dev.azure.com and on a legacy visualstudio.com host", () => {
    expect(ref("https://dev.azure.com/org/proj/_git/app/pullrequest/77?_a=files")).toMatchObject({
      link: { provider: "azure-devops", kind: "pr", label: "app!77" },
      vcs: {
        provider: "azure-devops",
        repo: "https://dev.azure.com/org/proj/_git/app",
        kind: "pull",
        number: 77,
      },
    });
    expect(ref("https://acme.visualstudio.com/proj/_git/app/pullrequest/8")?.vcs).toMatchObject({
      repo: "https://acme.visualstudio.com/proj/_git/app",
      number: 8,
    });
    expect(parse("https://dev.azure.com/org/proj/_git/app")).toBeNull();
    expect(parse("https://example.com/org/proj/_git/app/pullrequest/8")).toBeNull();
  });
});
