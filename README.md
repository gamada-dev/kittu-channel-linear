# kittu-channel-linear

A channel plugin for Kittu: Linear's agent sessions in, each task's progress back out. Delegating an issue to the Kittu app (or mentioning it) opens an agent session; the plugin checks the webhook's signature, makes the session one event for Kittu's core (a new task routed by the issue's team key, a reply, a stop, an unassign; Kittu's core pauses a task on a stop, a reply continues it, and the unassign cancels it) and posts the task's lines back on the session as activities (thoughts, an elicitation for a question, a response for the answer, errors and actions). Its outbound also gives the core an origin's link: the issue's short URL `https://linear.app/<slug>/issue/<IDENT>` (no title), which a public pull request's fixed line names.

It also offers Kittu's core:

- **admission**: an actor the allow-list does not name is admitted when it is the app's own user or an active, non-guest member of the issue's routed team (one Linear call, cached);
- **the tracker**: the core's signals open one issue per firing check in a route's team, and comment on it when it stops;
- **two watches** on the core's alarm: `reopen` (every 5 min: an issue moved back to started, or a delegation whose webhook was lost, starts again; on an empty store it first learns each workspace's markers) and `sweep` (every 5 min and after a start: agent-session prompts no webhook delivered).

Nothing here logs a body, a token or a secret.

## Files

| File | What |
| --- | --- |
| `index.ts` | the plugin module (`export default`: kind `linear`, its secrets and vars, verify, tenant, normalize, admit, outbound with the origin's link, tracker, watches), `linkOf` |
| `client.ts` | Linear's GraphQL client (an app token per workspace with the client-credentials grant), `linearText` (the sanitiser for lead text) |
| `reopen.ts`, `sweep.ts` | the two watches |
| `channel-contract.ts` | a byte copy of Kittu's channel contract; the only thing the plugin imports from Kittu |
| `test/*.test.ts` | unit tests (verify, normalize, the activity mapping, the sanitiser, the reopen rules) |
| `test/hub-*.test.ts` | host suites: the plugin on Kittu's hub (routing, admission, the app token, the sweep, the reopen watch) |

## Secrets and vars

`<WS>` is the Kittu workspace's name upper-cased, with `-` as `_`.

| Name | Kind | What |
| --- | --- | --- |
| `LINEAR_WEBHOOK_SECRET_JOBS__<WS>` | secret | the webhook's signing secret of that workspace's Linear app |
| `LINEAR_CLIENT_ID__<WS>`, `LINEAR_CLIENT_SECRET__<WS>` | secret | the app's OAuth client; the token is minted with the client-credentials grant |
| `ALLOWED_ACTORS` | var (core) | `linear:<user id>` entries let those users start work without a membership check; empty = everyone |

The workspace's line in Kittu's config is `linear <organization id> slug=<url key>` (the slug makes the origin's link; without it there is none), and a `route NAME=TEAM ...` line takes the team's key (the letters of its issue identifiers).

## Linear app setup

1. Linear: Settings, API, OAuth applications: a new application with the scopes `read`, `write`, `app:assignable` and `app:mentionable`, and **client credentials** turned on.
2. Webhooks of the app: the URL `https://<your Worker>/linear-webhook`, the categories **Agent session events**, **Inbox notifications** (the unassign notice) and **Permission changes**. Copy the signing secret.
3. Install the app in the workspace (an admin), so it can be delegated issues and mentioned.

## Add it to a Kittu instance

1. **Lock line.** In the Kittu repo, add to `hub/channels.lock` (a reviewed core change: the plugin runs in the Worker beside every secret):
   ```
   linear https://github.com/<owner>/kittu-channel-linear.git <40-hex commit sha>
   ```
   The line's order matters: the first installed channel that offers a capability (code host, tracker, owner DM, chat home check) is the one the core uses.
2. **Install.** `bash scripts/plugins.sh --lock hub/channels.lock --dir hub/channels --registry` installs it at that commit into `hub/channels/linear/` and regenerates `hub/channels/registry.gen.ts`. `bash scripts/ci.sh` and the Worker's deploy script do this themselves; a deploy installs pinned commits only.
3. **Secrets and vars** (above) on the Worker, and the webhook URL `https://<your Worker>/linear-webhook` in the Linear app's settings.
4. **Before the commit is pushed**, Kittu's gate can take it from a local clone: `KITTU_PLUGIN_SRC=linear=<path of this clone> bash scripts/ci.sh`.

## Develop

`npm ci`, then `npm test` and `npm run typecheck` run the unit tests (`test/*.test.ts`). The host suites (`test/hub-*.test.ts`) run the plugin on Kittu's in-process hub: they import `../../../src` and `../../../test`, so they run only inside a Kittu checkout, where Kittu's hub suite runs every test of this repo.

`channel-contract.ts` is a byte copy of Kittu's `hub/src/channel-contract.ts` (Kittu's `hub/test/channels.test.ts` fails when they differ). Change it in Kittu first, then copy it here.
