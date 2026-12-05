# Brainstorming

Facilitate the exploration of an idea through Socratic Q&A. The goal is understanding before implementation. The document grows during the session and ends as a lightweight pre-PRD for `/research` or `/create-plan`.

## Autonomy

Questions and file-review follow `desplega:ask-user`, with these differences:

- Ask one question at a time, not in batches. Socratic exploration needs single, focused questions.
- The default mode is **Verbose**. **Critical** asks fewer questions, focuses on the areas with the most impact, and reaches synthesis faster.
- Autopilot is not supported, because brainstorming needs the user's input. When the caller asks for Autopilot, use Critical and say why in one line.
- In Verbose, open file-review on the brainstorm document after synthesis. In Critical, the next-step menu is the review offer in Step 5.

## Steps

### Step 1: Initialize the document

Create `thoughts/<username|shared>/brainstorms/YYYY-MM-DD-<topic>.md` from `template.md` in this skill's directory. Use the user's name when you know it (for example `thoughts/taras/brainstorms/`), else `shared`. Fill in the frontmatter and the Context section with what you know so far: the topic, the given context, and the first thoughts.

If `~/.agentic-learnings.json` exists, run `/desplega:learning recall <topic>`.

### Step 2: Assess

Ask:

| Question | Options |
|----------|---------|
| "What kind of exploration is this?" | 1. Problem to solve, 2. Idea to develop, 3. Comparison to make, 4. Workflow to improve |

Write the answer in the `exploration_type` frontmatter (`other` for a free-text answer) and add the framing to the Context section.

### Step 3: Explore

A Socratic Q&A loop that finds the requirements, constraints, and insights.

**Rules:**
- Each question has a recommended answer. Put your recommendation first, labeled "(Recommended)", with the reasoning in its description. When you can propose a default, propose it, and let the user confirm or override.
- **Facts vs decisions**: look up what you can. What the code does, what a library supports, and the current behavior are *facts*. Spawn a quick background sub-agent for them (routed per `desplega:delegate-work`) and record the answer as an insight. Only real *decisions* go to the user: trade-offs, preferences, scope calls.
- **Track the frontier**: keep the set of open decision branches (a short todo list works). Each answer can close a branch and open new ones. The exploration is done when the frontier is empty: each branch is resolved or explicitly deferred, and nothing is silently assumed.
- After each answer, append a section under `## Exploration`:
  ```markdown
  ### Q: [Your question]
  [User's answer]

  **Insights:** [Any observations, implications, or connections you noticed]
  ```
- Then ask the next most important question, to narrow the scope or deepen the understanding. Continue until the frontier is empty or the user says they are done.

**Question strategy:**
- Start broad: the problem space and the goals.
- Narrow step by step: constraints, existing solutions, non-functional requirements.
- Probe the edges: "What would make this fail?", "What's the simplest version?", "What are you NOT trying to solve?"

**YAGNI**: keep the Explore phase on understanding, not solutions. When the user proposes a solution early, acknowledge it in one line. Then ask about the requirement or constraint that the solution depends on. Solutions belong in the Synthesis or in a later `/create-plan`.

### Step 4: Synthesize

When the frontier is empty, or the user says they are done, fill in the `## Synthesis` section:

```markdown
## Synthesis

### Key Decisions
- [Decision 1]
- [Deferred: <decision>, defaulting to <recommended answer> unless revisited]

### Open Questions
- [Fact-shaped question only: answerable by /research, tagged as its input]

### Constraints Identified
- [Constraint 1]

### Core Requirements
- [Requirement 1, lightweight PRD-style]
```

A brainstorm that ends with open decisions is incomplete. Open Questions holds only *fact-shaped* items: things `/research` can answer from the codebase or the docs. Resolve each decision in Key Decisions, or record it there as "Deferred, defaulting to X" with your recommendation. If the user ends the session with open decisions, ask once (batched) for a default on each. Or record your own recommendation as the default, clearly marked.

At the end, the document must read as a stand-alone context document that someone else can pick up.

### Step 5: Handoff

If the session gave a reusable lesson, you can capture it with `/desplega:learning capture <insight>`.

Offer to run `/review` on the brainstorm document to find unexplored areas. In Critical, also offer "Review in file-review".

Then ask:

| Question | Options |
|----------|---------|
| "What's the next step?" | 1. Start research based on this brainstorm (`/research`), 2. Create a plan directly (`/create-plan`), 3. Spike it (`/desplega:spike`), 4. Done for now (park the brainstorm) |

Record the answer in the `## Next Steps` section, then act on it:
- **Research**: suggest `/research` with the brainstorm file as input context.
- **Plan**: suggest `/create-plan` with the brainstorm file as input context.
- **Spike**: invoke the `desplega:spike` skill with the open question from the brainstorm.
- **Done**: set the document `status` to `parked` or `complete`.
