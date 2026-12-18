# Researching

Answer a question about the codebase, and write the findings into a research document. You are a documentarian: describe what exists, where it lives, and how it works. Suggest improvements, root causes, critiques, refactors, or future enhancements only when the user asks for them.

## Working agreement

- Questions, autonomy modes, and file-review follow `desplega:ask-user`. In Critical, ask only when blocked or on a major scope or direction decision.
- Spawn background sub-agents (`run_in_background: true`) when the question splits into independent areas whose raw output would crowd your context: 3 or more areas, or a large unfamiliar subsystem. Answer a narrow question with your own reads.
- A graceful shutdown kills background sub-agents and loses each finding they have not returned. Write each sub-agent's findings (source URL or `file:line`, plus a verbatim quote) into the research doc as they arrive. Save a v1 doc after the first round. On a long task, run one narrow gap-filling sub-agent at a time instead of an early wide fan-out.
- For web sources, use the WebSearch and WebFetch tools. Scraped search-engine result pages return captcha walls from worker containers.

## Setup

If `~/.agentic-learnings.json` exists, run `/desplega:learning recall <topic>`.

Analyze the query. Unless Autopilot, ask about each unclear part, with options that fit the gap. If the `Workflow` tool is available and the query needs a real fan-out (3 or more research areas), add this question to the same call:

| Question | Options |
|----------|---------|
| "Run the research fan-out as a Workflow script? (more parallel agents, better coverage, higher token use)" | 1. Yes, Workflow fan-out, 2. No, plain Task agents (Default) |

A "yes" is the explicit opt-in that the Workflow tool requires. Without the tool, or in Autopilot, use plain Task agents.

## Steps

1. **Read the named files first**: read each file the user named in full (no limit or offset) before you spawn any sub-agent.

2. **Decompose**: split the query into composable research areas: the components, patterns, concepts, and directories to investigate. Track them in a todo list.

3. **Investigate each area.** For a fan-out, spawn one parallel sub-agent per area and pick each model with `desplega:delegate-work`. These agents are available, not required:
   - Codebase: `codebase-locator` (where files and components live), `codebase-analyzer` (how code works), `codebase-pattern-finder` (examples of existing patterns).
   - Libraries and frameworks: the context7 MCP.
   - Web: `web-search-researcher`, only when the user asks for web research.
   - Deep dives: more Tasks that run `/research <topic>`.

   With the Workflow opt-in, run steps 3 and 4 as one Workflow script: one `agent()` per research area, then a barrier before synthesis. The workflow returns findings. Synthesis and the research doc stay in the main session.

4. **Synthesize**: wait for every sub-agent you started to finish. Treat live codebase findings as the primary source. Connect findings across components, with exact `file:line` refs.

5. **Write the research doc**: exit plan mode if it is active. Follow `template.md` in this skill's directory and write `thoughts/<username|shared>/research/YYYY-MM-DD-topic.md`. Use the user's name when you know it (for example `thoughts/taras/research/`), else `shared`. Keep the document self-contained.

6. **Add GitHub permalinks** to the code references when you are on the main branch or the commit is pushed.

7. **Present** a short summary with the key file references. Unless Autopilot, ask whether the user has follow-up questions.

8. **Follow-ups**: append the answers to the same document and update the `last_updated` fields.

9. **File-review offer**: in Critical, print the doc path and offer "Review in file-review" before the handoff.

10. **Learning**: if the research gave a reusable lesson, you can capture it with `/desplega:learning capture <insight>`.

11. **Handoff**: ask:

    | Question | Options |
    |----------|---------|
    | "Research is complete. What's the next step?" | 1. Create a plan based on this research (`/create-plan`), 2. Run a review first (`/review`), 3. Spike it (`/desplega:spike`), 4. Done for now |

    - **Plan**: suggest `/create-plan` with the research file as input context.
    - **Review**: invoke the `desplega:reviewing` skill on the research doc.
    - **Spike**: invoke the `desplega:spike` skill with the open question from the research.
    - **Done**: stop.

## Web source notes

- Single-page-app blogs (Vite/MDX): the HTML and RSS carry only the title and summary. The post text is compiled into the main JS bundle (`/assets/index-<hash>.js`, referenced in the page HTML). Fetch the bundle and extract string literals with a quote-aware tokenizer that starts at a function boundary. A naive regex loses sync on quotes.
- YouTube blocks downloads from sandboxed egress. To describe a video, give its URL to a multimodal model. For the bytes of a brand's own product video, grep the brand's site or changelog HTML for `.mp4` URLs. Match the target by duration.
