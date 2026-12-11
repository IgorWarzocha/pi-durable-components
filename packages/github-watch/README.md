# GitHub Watch for Pi Durable

Watch a GitHub issue, pull request or Actions run from a Durable conversation. Watch updates queue behind the current answer or start a turn when the conversation is idle. The watcher reads GitHub. It never posts, resolves a review or reruns a job.

Use `github_watch({})` for actions. Start with `{ "action": "watch", "thread": "owner/repo#123" }`. You can also supply a GitHub URL or an issue or PR number in the current repository. Actions runs require their URL.

PR watches check after seven minutes and then every minute. The first check shows existing unresolved review threads. Later checks report changed feedback and head commits. Issue and Actions watches check every minute. Updates omit comment bodies and logs. A closed PR or completed run stops its watch. Failed checks pause it until you watch again.

`status` lists the current conversation's watches. `cancel` takes one target or cancels all watches in the conversation when `thread` is omitted. Ordinary conversation aborts leave watches running. Watches end when the Harness closes and do not restart on reopen.

## Host setup

```sh
npm install @howaboua/pi-durable-github-watch@0.14.0
```

Install `createGitHubWatch().extension` in the registry before opening the Harness. Bind the opened Harness with `watch.bind(harness)`, then select the extension where needed. The `./component` entry handles binding and shutdown for SDK hosts.

The conversation's execution environment must supply an authenticated `gh`. The component uses that environment's current directory to resolve bare issue numbers. Each watch pins the admission directory and checks that subsequent calls use the same execution environment. It does not start a host shell, fall back to host credentials or accept a different GitHub hostname.

Pass `onNotice` to the factory, or grant `githubWatchNotices` from `./component`, to show bot quota warnings and pause status in host UI. Recognised bot quota warnings do not start an agent turn.
