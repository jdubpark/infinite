# Unattended GitHub access

Use a private GitHub App for autonomous delivery. The server keeps its private
key and renews installation tokens without a laptop connection. The refresh
service mints one repository-scoped token for each repository that `issuer.json`
lists. When `issuer.json` lists `installations`, it mints one for every repository
those installations can access. A timer checks every five minutes and renews tokens
with less than fifteen minutes remaining.

GitHub App private keys have no automatic expiration. Installation tokens expire
after one hour; the renewal service handles that lifetime. This supports ongoing
operation beyond a year without a yearlong bearer token. Revocation, removal of
a repository from the installation, or a failed renewal can still block access.
See GitHub's [private-key guidance](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/managing-private-keys-for-github-apps)
and [installation-token contract](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app).

## One-time owner setup

Register a private GitHub App with these repository permissions:

| Permission | Access |
| --- | --- |
| Contents | Read and write |
| Pull requests | Read and write |
| Actions, Checks, Commit statuses, Metadata | Read |
| Workflows | No access by default; grant write only for an explicitly opted-in repository |

Keep webhooks, user OAuth, and account or organization permissions disabled.
Install the app on **Only select repositories**, then select the repositories
approved for delivery. By default, minted installation tokens cannot change
workflow definitions. Repository settings, secrets, and branch protections
remain outside this token policy.

Generate one app private key and transfer it privately to the server's encrypted
storage. Keep the key and issuer configuration owned by root with mode `0600`,
inside a root-only directory. Do not put the key in a checkout, agent home,
prompt, environment variable, or Git remote URL. When installation discovery is
configured, adding a repository needs only granting the App access in GitHub
Settings > Installed GitHub Apps > repository access; no server configuration
entry, personal token, or private key change is needed. The security consequence
is that the refresh service mints tokens for every repository granted to the
installation, so keep that grant limited to repositories approved for delivery.

## Server configuration

Install the two scripts from `scripts/github-app-*.mjs` in
`/opt/infinite-github-auth`, owned by root and not writable by agents. Create
`/srv/infinite-data/github-app-tokens` owned by root, with the agent account's
group and mode `0750`. Only short-lived tokens belong in this directory.

Create `/etc/infinite-github` owned by root with mode `0755`, then create
`issuer.json` in that directory with mode `0600`. Replace the
example IDs and group ID with the app, installation, repository, and agent group:

```json
{
  "appId": "12345",
  "privateKeyFile": "/srv/infinite-data/github-app/private-key.pem",
  "tokenDirectory": "/srv/infinite-data/github-app-tokens",
  "tokenGroupId": 1001,
  "repositories": [
    {
      "repository": "example/product",
      "repositoryId": 23456,
      "installationId": 34567
    }
  ]
}
```

Discover every repository granted to one or more installations by adding
`installations`. `repositories` may be used by itself or together with
`installations`; an explicit repository entry takes precedence over a discovered
entry with the same slug. Discovery skips a repository whose name starts or ends
with a character other than a letter or digit, except `.github`, and logs its
repository ID. The other repositories still get tokens.

```json
{
  "appId": "12345",
  "privateKeyFile": "/srv/infinite-data/github-app/private-key.pem",
  "tokenDirectory": "/srv/infinite-data/github-app-tokens",
  "tokenGroupId": 1001,
  "installations": [
    { "installationId": 34567 }
  ]
}
```

Workflow file changes need a separate, narrow opt-in. First grant the GitHub App
Workflows repository permission with write access, then add only approved
canonical repository names to `workflowRepositories` in `issuer.json`:

```json
{
  "workflowRepositories": ["example/product"]
}
```

This does not add repositories to the installation or token inventory. A listed
repository receives `workflows: write` only when it is also present in the
explicit repository configuration or the installation's current discovered
inventory. Every other repository continues to receive the original exact
permission set. The workflow capability is bound to that repository's token;
it permits workflow definition changes and therefore expands what an authorized
delivery can publish. Keep the list limited to repositories whose owner-approved
delivery policy needs this capability.

The client accepts only the original exact permission set or that set plus
`workflows: write` in a cache whose repository identity matches the requested
repository. Any other permission, or a workflow permission on a cache bound to a
different repository, is invalid. After changing `workflowRepositories`, run a
successful refresh before using the new policy. When a cached token's exact
permissions no longer match the configured policy, the issuer removes that
out-of-policy cache before requesting a replacement. If that policy-change
refresh fails, the repository has no usable cached token until a later
successful refresh. For an unchanged policy, a failed refresh preserves the
prior cache. A token already copied outside the cache keeps its granted
authority until it expires or is revoked, so an opt-out is not an immediate
revocation.

Create the non-secret `/etc/infinite-github/client.json`, owned by root with
mode `0644`:

```json
{
  "tokenDirectory": "/srv/infinite-data/github-app-tokens",
  "githubCli": "/usr/bin/gh",
  "repositories": ["example/product"]
}
```

The client may omit `repositories`; it then treats repositories with a present
token cache as configured and lists those repositories in `status` output.

Install `infinite-github-refresh.service` and `infinite-github-refresh.timer` from
this directory into `/etc/systemd/system`. Run the service once before enabling
the timer. A failed same-policy refresh preserves the prior cache; a permission
policy change invalidates an out-of-policy cache before replacement is
requested. The client refuses expired tokens. Service errors omit tokens,
JWTs, keys, and GitHub response bodies.

```sh
systemctl daemon-reload
systemctl start infinite-github-refresh.service
systemctl enable --now infinite-github-refresh.timer
```

Install `github-app-gh.sh` as `/usr/local/bin/gh`, owned by root with mode `0755`.
The wrapper applies only to the template's `infinite-agent` account and delegates
to `/usr/bin/gh` for other accounts. Adjust that account name when using another
execution identity. Preserve any existing wrapper before installation; do not
overwrite an unrelated command.

For the agent account, set `credential.https://github.com.useHttpPath=true`.
Make the following the first helper after the GitHub helper-reset entry, followed
by the account's existing GitHub helper:

```text
!/usr/local/bin/node /opt/infinite-github-auth/github-app-client.mjs --config /etc/infinite-github/client.json credential
```

If the existing helper uses GitHub CLI, pin it to
`!/usr/bin/gh auth git-credential`. Calling the new `gh` wrapper here can recurse
or select the checkout's repository instead of the credential request's target.

The helper uses Git's repository path to select the token. For configured
repositories, an invalid cache stops the credential chain instead of falling
back to a personal credential. Other repositories keep their existing helpers.
The GitHub CLI wrapper selects the repository from explicit arguments or the
checkout's GitHub origin. Conflicting targets and non-GitHub destinations cannot
receive an app token. It does not retry failed mutations using another identity.

## Review feedback

Review feedback is off by default: `github.reviewFeedback.enabled` defaults to
`false`, and turning it on needs `ownerLogin`, the owner's GitHub login. For
review feedback the host runs only `gh pr view`:

- **What.** The host runs
  `gh pr view NUMBER --json state,isCrossRepository,baseRefName,headRefName,headRefOid,reviews --repo OWNER/REPO`
  for each run delivered in `pr` mode that waits at `ready-for-review` with that
  delivery as its current revision, a mission's subteam run included. It skips
  goal, handoff and replay runs, runs whose workspace was removed, runs whose
  review intake has ended, and pull requests outside the run's delivery
  repository.
- **How often.** Once per watched run every `pollMinutes` (default 5, from 1 to
  1440). The host applies a new review from the read that found it. A review that
  has to wait, for a halt or after a restart, is read again before the host applies
  it. A mission coordinator's forward is also read again before it steers the subteam. A failed forward read is
  retried a minute later. Each read times out after 60 seconds. While the run
  refuses the steer because a stopped command of the run may still be running,
  the review or forward waits and reads at most once a minute: a forward keeps
  its last read for 60 seconds after that read completed and reads again before
  the next steer after that, and a review is read again only at the next
  `pollMinutes` pass.
- **Through what.** With the [GitHub credential proxy](github-proxy.md), each
  read carries a host-signed grant for that one repository with the `pr`
  operation and no branch refs, valid for 15 minutes. Because the grant carries
  no refs, the proxy admits only `gh pr view`, `list` and `checks` under it:
  every writing command needs the pull request's head branch among the grant's
  refs.
  Without the proxy, the host passes no grant, and `gh` uses the account's own
  GitHub CLI setup.

Independently of this switch, the host also runs
`gh pr view NUMBER --json state,isCrossRepository,baseRefName,headRefName --repo OWNER/REPO`
through the same grant when a run whose pull request was recorded before the
host kept its branch is steered or continues delivery.

No new App permission is needed: **Pull requests: Read and write** in the table
above already covers reading a pull request and its reviews.

## Verify and operate

Run the status command as the agent account. It reports expiry without exposing
the credential:

```sh
node /opt/infinite-github-auth/github-app-client.mjs \
  --config /etc/infinite-github/client.json status example/product
systemctl status infinite-github-refresh.timer
```

Verify Git fetch, PR metadata, and exact-head check/status reads using the agent
identity. Then use the next authorized, independently reviewed change to verify
branch publication, PR creation, and guarded merge. A successful token refresh,
read request, or dry-run push does not establish successful delivery.

Enable automatic merging once for the enrolled repository with
`infinite repo init --delivery merge`. Provider permissions and branch protections
remain in force. Record the confirmed PR and merge commit in Linear; do not
equate merge with deployment or product-goal completion.

To rotate the durable key, generate a replacement, install it privately, and
verify a fresh token before revoking the old key. Removing repository access in
GitHub stops discovery-based renewal. If the repository is also listed in
`issuer.json` or `client.json`, remove that entry too. Remove its cached token as
part of that owner operation. Agent accounts sharing a Unix identity can read
that identity's token files; this is repository-scoped GitHub authority, not
filesystem isolation between agents or projects.

To take the token cache away from the agent account, install the
[GitHub credential proxy](github-proxy.md). Sessions then receive host-signed
grants limited to one repository, named operations, and named branches, and the
proxy adds the token only after checking each request.
