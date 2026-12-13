# Sprite subscriptions

Team members that run in Fly Sprites use the owner's provider subscriptions. The owner pays for subscriptions only, so no member falls back to a paid API key. No subscription login is stored in a Sprite. A member reaches its model through one of two paths:

- a Sprites gateway connector, which holds a credential that the host stored in it;
- a provider process on the host, which keeps the login there.

A custom API connector forwards the path, query and headers to its target and replaces `Authorization` with the credential it holds. Its access policy admits only Sprites whose names carry the host's prefix (`sprites.namePrefix`). The host sets a connector's credential with `PUT /v1/oauth/connections/custom_api/ID`.

## Runner gateway

The [runner lockdown](sprite-members.md#runner) blocks the agent's direct access to the platform API, including the gateway. The launcher puts an optional `gateways` array in `launch.json`. Each entry binds one environment name to a connector ID of 8 through 64 letters, digits, underscores or hyphens. Each name may appear once. Only the user information binding takes a suffix, and that suffix is required.

```json
[
  {"env":"ANTHROPIC_BASE_URL","connector":"messages_example"},
  {"env":"CLOUD_CODE_URL","connector":"cloud_example"},
  {"env":"USER_INFO_OVERRIDE_URL","connector":"identity_example","suffix":"/oauth2/v2/userinfo"}
]
```

Select only the entries for the member's provider. The host rejects direct base URLs in `env`. The runner fills in `http://127.0.0.1:PORT/gateway/ID` plus the declared suffix. The suffix sets the initial URL. Each binding allows ordinary HTTP requests on that connector. The runner strips Upgrade and closes CONNECT requests.

The runner forwards the method, remaining path and query to `http://sprite.internal/v1/gateway/custom_api/ID`. The platform routes by `Host`, so the runner always sends `Host: sprite.internal`. It discards the client's `Host`, `Forwarded`, `X-Forwarded-*`, `Fly-*` and `X-Sprite-*` headers. It strips hop-by-hop fields and fields named in `Connection` in both directions. Other end-to-end fields, including the placeholder `Authorization`, pass through.

The runner returns 404 for unknown connectors, absolute targets, dot segments, double slashes, semicolons, backslashes and encoded path separators. It checks repeated encodings and leaves the query intact. Bodies stream both ways. The request limit is 64 MiB and responses have no byte limit. Closing the client stream cancels the upstream request. Before headers go out, an upstream failure returns 502 and ten minutes of inactivity returns 504. Gateway traffic stays outside the hook protocol and the host link.

## Claude Code

Claude Code runs entirely in the Sprite. The `sprites.connectors.claude` connector targets `https://api.anthropic.com` and holds a token from `claude setup-token`. The token belongs to the owner's subscription and lasts about a year.

The launcher binds `ANTHROPIC_BASE_URL` to the Claude connector. The runner sets the variable to its loopback URL. The launcher also supplies `CLAUDE_CODE_OAUTH_TOKEN=placeholder` and `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`.

Without the last setting, Claude Code also opens direct connections to `api.anthropic.com`. With all three set, every request goes to the connector, and the connector sends it with the real token.

## Codex

Codex keeps its conversation and the owner's ChatGPT login on the host. The host runs `codex app-server` with that login, and the Sprite runs only `codex exec-server --listen stdio` over a Sprites exec session. The app-server sends model requests from the host and runs the member's commands in the Sprite. The Sprite's Codex version must match the host's.

## Antigravity

Antigravity (`agy`) runs in the Sprite with a placeholder login: a login file of the real shape with no usable token. Two connectors carry its traffic:

| Connector | Target | Member setting |
| --- | --- | --- |
| `sprites.connectors.agyCloudCode` | `https://daily-cloudcode-pa.googleapis.com` | `CLOUD_CODE_URL` set to the runner URL for that connector |
| `sprites.connectors.agyUserInfo` | `https://www.googleapis.com` | `USER_INFO_OVERRIDE_URL` set to the runner URL for that connector followed by `/oauth2/v2/userinfo` |

The member also gets `HTTPS_PROXY=http://127.0.0.1:9` and `NO_PROXY=127.0.0.1,localhost`. The loopback exception lets agy reach the runner. agy also calls `aicode.googleapis.com` directly. The refused proxy stops that call, so the placeholder never reaches Google. A Google 401 on the placeholder would make agy discard its token and fail every later call.

Both connectors need a current Google access token, which expires after about an hour. Fly connectors cannot refresh Google tokens, so the host refreshes them.

### Token refresh

`deploy/ubuntu/agy-access-token.sh` is installed as `/usr/local/libexec/infinite/agy-access-token`. The host runs it as the agent account with `sudo -n -H -u infinite-agent -- /usr/local/libexec/infinite/agy-access-token`. The helper takes no arguments and does the following:

1. It creates a private temporary home (mode `0700`) named `agy-token.XXXXXXXX` inside its own directory, `/dev/shm/infinite-agy-token-<uid>` (mode `0700`, owned by the agent account). `/dev/shm` is memory and empty after a reboot. If it is not writable, the helper uses the agent's temporary directory instead. The helper holds an exclusive `flock` on `<home>.lock` for as long as it runs. Before it creates its home, it removes homes left by killed helpers. It removes only homes with that exact name pattern, and only when their lock is free, or when they are older than two minutes and have no lock file. Anything else in the directory stays.
2. It copies the agent's agy login there with the access token's expiry set in the past. agy 1.5 writes the login as `antigravity-oauth-token-unified`, and a fresh home reads `antigravity-oauth-token`, so the helper writes the newest login under both names.
3. It runs `agy login --status` with that home. agy sees an expired token, refreshes it through its own OAuth client, and saves the new token in the copy.
4. It removes the temporary home, checks that it is gone, and only then prints one JSON line, `{"access_token":"...","expiry":"<RFC 3339>"}`. It also removes the home on every other exit path it controls. A helper killed with `SIGKILL` leaves its copy until the next run, a reboot, or the next host start, which runs the helper at once. That copy is readable only by the agent account, which already holds the original login.

The host stops a helper with `SIGTERM`, then `SIGKILL` five seconds later, after 60 seconds or at shutdown. Shutdown waits at most eight seconds for a running refresh. `sudo` resets `TMPDIR`, so the deployed helper always uses `/dev/shm`. Only tests set `TMPDIR`.

The helper never writes the agent's real login file and never prints the refresh token. It discards agy's output. It exits 0 on success. It exits 3 when no login is saved or agy reports that it is signed out, which includes a refused refresh. It exits 4 on any other failure, including a missing fresh token after agy exits 0.

`AgyTokenRefresher` (`packages/host/src/sprites/provider-tokens.ts`) runs the helper when the host starts and pushes the token to both connectors. It checks once a minute and refreshes when the token has less than 20 minutes left, which is about every 40 minutes. After a failure it retries with backoff from one minute up to 15 minutes. The host keeps only the token's expiry; it never logs the token or puts it in an error message.

## What the owner does once

- From the administrator login, sign in to agy on the server as the agent account: `sudo -u infinite-agent -H /usr/local/libexec/infinite/agy login`. Sign in again only when an alert asks for it.
- Run `claude setup-token` with the subscription that Sprite members should use, and store the token in the Claude connector. Repeat it when the token expires, about once a year.
- Keep the ChatGPT login for Codex on the host as it already is.

## When a refresh fails

The refresher's `ready()` is true only while the last token it pushed is unexpired. While it is false, the host does not launch Antigravity members in Sprites. Members that are already running keep the token the connectors hold until it expires.

A failing streak raises one alert, and the owner gets a push notification under the `sprites-hold` event. The alert waits for the third failure in a row, about seven minutes, so a short network error does not notify anyone. It fires at once when no unexpired token is left. A success ends the streak, and the next streak can raise a new alert. The alert names one of two causes:

- **sign-in**: the helper exited 3. The saved login is missing or Google refused the refresh, and the owner must sign in to agy on the server again.
- **refresh**: any other failure, such as a network error, a timeout, a helper that is not installed, or a connector update that failed. The refresher keeps retrying.

## Limits

- agy's refresh call ignores `HTTPS_PROXY` and goes to Google directly. When the agent egress firewall refuses direct connections, the refresh fails until the firewall allows it.
- The design assumes that Google keeps the same refresh token across refreshes. The helper discards any rotated refresh token.
- agy 1.5.30 was observed to start a refresh for an expired token. That it saves the refreshed token in the temporary copy is not yet confirmed on the server. If it does not, the helper exits 4 and the alert reports a refresh failure.
