# Ask User

Ask every user decision through the `AskUserQuestion` tool. The user answers with one click, and the answer is structured. Do not ask in chat as plain bullets.

## Autonomy modes

The invoking command passes the mode. The default is **Critical**, unless the skill sets another default. Each workflow skill states only how it differs from this table.

| Mode | Questions | file-review |
|------|-----------|-------------|
| **Autopilot** | Ask only on a blocker or a manual verification step. Make the other calls yourself and record them in the document. | Do not open it. |
| **Critical** | Ask at decision points, on mismatches, and when blocked. | Do not open it. Print the path, and add "Review in file-review" to the skill's next-step menu. |
| **Verbose** | Check in at each step. Confirm before each major change. | Open `/file-review:file-review <path>` when the document is ready. |

When file-review opens, process the comments with the `file-review:process-review` skill before you continue.

## When to ask

- Ambiguous user input, or a choice between viable designs.
- A non-trivial assumption, a phase boundary, the plan structure, or a destructive action.
- A workflow preference, for example the Workflow fan-out.

## When to skip

- Trivial, reversible actions: do them.
- Checkpoints such as "Should I proceed?": present the artifact and stop.
- Rhetorical questions.

## Conventions

- **Question**: one sentence that ends with `?`. Give enough context that the user does not scroll back. Do not refer to an artifact that the user has not seen yet.
- **Stand-alone text**: each question and each option makes sense alone. Do not write "option 1", "A4", or a label that only earlier chat text defines.
- **Options**: 2 to 4 mutually exclusive choices. Each has a label of 1 to 5 words and a one-sentence description of the trade-off. Put your recommendation first, with `(Recommended)` at the end of its label. The tool adds "Other", so leave it out.
- **Header**: 12 characters or fewer. It names the axis of the choice, for example `Storage` or `Scope`.
- **Multi-select**: set `multiSelect: true` only when the choices are not exclusive.
- **Batching**: send up to 4 independent questions of one checkpoint in one call.
- **More than 4 questions, or questions that need long context**: write them in a document and open it with `/file-review:file-review <path>`. Do this in Critical and in Verbose. The Critical file-review rule covers work documents, such as plans and research. It does not cover question documents.
- **Free-text answers**: a free-text answer that asks something back is a question. Answer it first. Then ask your question again.
