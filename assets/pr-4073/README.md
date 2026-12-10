# Native OpenCode task submission

Sanitized dashboard evidence for [PR #4073](https://github.com/desplega-ai/agent-swarm/pull/4073).

- [Submission recording](native-agent-submission.mp4)
- [Before submission](native-agent-before-submit.png)
- [After submission](native-agent-after-submit.png)

Recorded at `d649b862b` using the production dashboard build and a disposable local
API. All people, agents and tasks are synthetic. No model inference runs.

The browser types `team/reviewer` one character at a time and submits the form.
The test checks HTTP 201, the full selector and selected worker in the request,
and both fields in the persisted task. The screenshots show the filled form
and resulting task. The recording is a format conversion of Playwright's
original WebM, with no content edits.

Reproduce:

```sh
bun run e2e:ui -- --project chromium --workers 1 --grep 'full worker-local native ID'
```

The regression lives in `packages/ui-e2e/specs/native-opencode-agent.spec.ts`.
The same evidence is also recorded for the existing CI artifact uploader.
