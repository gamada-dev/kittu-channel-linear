# Working on kittu-channel-linear (for agents)

A Kittu channel plugin: Linear webhooks in, and each task's progress posted back to its agent session (see [README.md](README.md)). Public and generic: no instance's ids, organization or team ids, workspace names, URLs, emails or secret-store item names here; tests use made-up values.

| What | Command |
| --- | --- |
| Install | `npm ci` |
| Tests | `npm test` (the unit tests; the host suites `test/hub-*.test.ts` run only inside a Kittu checkout, at `hub/channels/linear/`, as part of Kittu's hub suite) |
| Types | `npm run typecheck` |

Rules:
- `channel-contract.ts` is a byte copy of Kittu's `hub/src/channel-contract.ts`; never edit it alone. Import nothing else from Kittu outside the host suites.
- No runtime dependencies and no `node:` imports in the plugin's own files: Kittu's Worker bundles them as they are.
- Never log a token, a secret, a webhook body or a person's text.
- After a change, Kittu's `hub/channels.lock` line is bumped to the new commit in a Kittu PR.
