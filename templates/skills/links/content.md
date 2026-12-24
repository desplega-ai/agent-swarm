# Links

A link says that two things belong together: `task made page`, `customer about PR`. Links let people and agents start at one thing and find the rest: the tasks behind a PR, the PRs of a customer, the pages that use a query.

## What the swarm links without your help

| You do this | The swarm records |
|---|---|
| Work on a task that has a PR or an issue, or open a PR on your branch | `task works-on pull-request` or `issue` |
| Create or edit a page, app, app row, script, workflow, schedule, skill, metric, board or sheet with its tool | `task made` or `task changed` |
| Write a file with the `agent-fs` CLI | `task made` or `task changed` |
| Attach a file, a page or a URL with `attachments` | `task attached` |
| Name a source with `citations` | `task cites` |
| Name a PR, an issue or a dashboard address in `output` | `task mentions` |
| Get a task whose text names one of these, or the id of a page | `task mentions` |

Do not repeat these, with one exception: when your work is about a thing that the request names, say so with `about`. When you complete a task, the result of `store-progress` lists them under `linked`.

## Say what your work is about

The swarm cannot see that a bug fix is for the customer Acme. Pass it in `about` on `store-progress`, as soon as you know it:

```json
{
  "progress": "Found the cause in the export job",
  "about": [
    { "kind": "app-row", "ref": "<appId>/customers/<rowId>" },
    { "url": "https://github.com/acme/app/pull/7" }
  ]
}
```

- Use it for a thing that a person would look for later: a customer, a deal, an incident, a PR, a page.
- Leave it out when the task has no such thing. An empty `about` is normal.
- A wrong name never blocks your progress. The result lists it under `aboutRejected` with the reason.

## Link two things that are not your task

Use `link-add`. It takes `from`, `relation` and `to`.

- `about`: the first thing concerns the second. `customer about PR`.
- `uses`: the first thing needs the second. `page uses app-query`.

The other relations (`made`, `changed`, `works-on`, `attached`, `cites`, `mentions`) are facts that only the swarm records.

`link-remove` takes the id of a link that you added. A lead can remove any link that an agent added.

## Name a thing

Give `url`, or `kind` and `ref`. Both give the same link, so use the one you have.

| Kind | `ref` |
|---|---|
| `app-row` | `<appId>/<model>/<rowId>` |
| `app-query` | `<appId>/<query name>` |
| `pull-request`, `issue` | `owner/repo#7` on GitHub. For other providers give the `url` |
| `file` | the path on the shared drive, for example `/reports/a.md` |
| `ui-page` | the path in the dashboard, for example `/usage` |
| `url` | only as `url` |
| `task`, `page`, `app`, `script`, `workflow`, `schedule`, `skill`, `metric`, `memory`, `agent`, `user`, `repo`, `approval`, `script-run`, `workflow-run` | the id |

A dashboard address becomes the thing it shows: `<APP_URL>/workflows/<id>` is that workflow.

## Links or a `ref` column

Inside one app, use a `ref` column of the model. It checks that the row exists, handles a delete, and works in queries. `link-add` refuses two rows of the same app.

Use a link for everything else: rows of two apps, or a row and a PR, a file, a page or a web address.

## Find what belongs together

`link-list` returns the links of one thing in both directions, newest first:

```json
{ "of": { "url": "https://github.com/acme/app/pull/7" } }
```

Before you start work on a PR, a page or a customer, list its links. You find the tasks that touched it before you.

## Examples

**A bug that a customer reported.** The CRM app `crm-1` has the row `acme`. The task opens PR 7.

1. `store-progress` with `about: [{ "kind": "app-row", "ref": "crm-1/customers/acme" }]`.
2. Open the PR. The swarm links it to the task.
3. `link-add` from the row, `about`, to the PR, so the customer also leads to the PR without the task.

**A report page that reads an app.** After `create_page`:

```json
{
  "from": { "kind": "page", "ref": "<pageId>" },
  "relation": "uses",
  "to": { "kind": "app-query", "ref": "<appId>/open_deals" }
}
```

A later agent that changes `open_deals` runs `link-list` on the query and sees which pages it can break.

## In scripts

`ctx.swarm.link_add`, `ctx.swarm.link_list` and `ctx.swarm.link_remove` take the same input. A script that imports many rows needs no link per row: the swarm links the task to the app.
