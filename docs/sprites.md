# Sprites on the host

The optional `sprites` section lets the host manage Fly Sprites 2 VMs for background work. It records each name and owner in `sprites.sealed` under `stateDir` before a create or fork request. Enabling this section starts usage monitoring and cleanup. It does not move existing sessions.

[Team members](sprite-members.md#golden-image) fork a golden checkpoint for their project. The host uses Python 3 to pack its installed runtime at service startup and reads Git history only from the enrolled project. Keep the built host, its dependencies and the release lockfile together. If the installed runtime changes, the host refuses new forks until you restart it.

Set `sprites.golden` to pin the [golden toolchain](sprite-launch.md#prepare-a-golden). The image uses the project's `team.setup` unless you supply an override in `sprites.members.setup`. Omit both for a project that needs no installation. Keep credentials and private paths out of the command and the committed project history.

For an Infinite project with the ID `infinite`, this `sprites.members` value installs dependencies and rebuilds node-pty inside the Sprite. Leave `team.setup` unset if host workspaces need no installation.

```json
{
  "projects": ["infinite"],
  "setup": {
    "infinite": {
      "command": "sh",
      "args": ["-ec", "npm ci --ignore-scripts && npm rebuild node-pty --nodedir=/usr/local"]
    }
  }
}
```

The command runs once per image. If setup also reads other files, set `sprites.members.setupInputs` to the complete list of tracked paths, including any lockfiles you need. This list replaces the [defaults](sprite-members.md#golden-image) for all enrolled projects. Each project uses only the listed files it contains.

Branches with different histories can keep separate images. The host prefers a current image but can reuse a superseded checkpoint while it is live if the key matches and the member's base includes its commit. A queued placement or a dependent member protects that image from the sweep.

## Set up the token

Use a Sprites 2 organization token that can read usage and manage the host's Sprites. Give only the host service group read access. For example, replace `HOST_GROUP` with that group and run these commands once.

```sh
sudo install -d -o root -g HOST_GROUP -m 0750 /etc/infinite-sprites
sudo install -o root -g HOST_GROUP -m 0640 /dev/null /etc/infinite-sprites/token
sudoedit /etc/infinite-sprites/token
```

Put the token alone on one line. Keep the file outside the state directory and every project. Root must own each parent directory. The host rejects symlinks and directories that the group or other users can write. Restart the host after replacing the token.

## Configure the host

Set `sprites.tokenPath` to the absolute path of the file. Run `ssh ORG@sprites.dev pricing` with your organization in place of `ORG`. Enter the four dollar rates as numbers under `sprites.pricing`.

| Config key | Pricing field |
| --- | --- |
| `cpuPerHour` | `cpu_price_per_hour` |
| `ramPerGibHour` | `ram_price_per_gib_hour` |
| `hotStoragePerGibHour` | `hot_storage_price_per_gib_hour` |
| `coldStoragePerGibHour` | `cold_storage_price_per_gib_hour` |

The remaining keys are optional.

| Key | Default | Purpose |
| --- | --- | --- |
| `namePrefix` | `inf-` | Reserve this prefix for one host. Use lowercase letters, digits and single hyphens. Start with a letter and end with a hyphen. |
| `orphanGraceMinutes` | 60 | Wait this long before removing an unowned Sprite. |
| `maxSprites` | 32 | Count pending, live and retiring Sprites until the host confirms deletion. |
| `monthlyBudgetUsd` | 300 | Pause launches at this estimated organization spend for the UTC month. |
| `apiUrl` | Fly's HTTPS API | Set the service endpoint. |
| `apiVersion` | `2026-12-01` | Select the Sprites API beta version. |
| `connectors` | Empty | Set the connector IDs for `claude`, `agyCloudCode` and `agyUserInfo` as needed. |
| `agyTokenCommand` | Unset | The command that prints a fresh Antigravity access token, as an array starting with an absolute path. Setting it needs both Antigravity connectors, and starts the refresher described in [subscriptions in Sprites](sprites-subscriptions.md). |

Every ten minutes the host sweeps. It deletes retired Sprites in its ledger whose deadline has passed, under any prefix the ledger recorded, so changing `namePrefix` does not strand earlier Sprites. After the grace period, it clears pending records for Sprites that never appeared. It does that only after launch recovery has finished at startup, and never for a launch still in flight. A failed lookup leaves that record pending and does not stop the rest of the sweep. It also deletes a listed Sprite whose ownership record is missing or deleted, but only when the Sprite carries both the exact name the host generates and the host's owner label. The name is the prefix followed by `m-`, `c-` or `g-` and 32 hexadecimal digits. The label is `infinite-owner-` followed by a value derived from the host's vault key, and the host stamps it on every Sprite it creates. A Sprite named any other way, one under a longer prefix such as `inf-west-`, or one without the label is never deleted. Two hosts sharing a prefix therefore leave each other's Sprites alone. Keep the ledger and vault key with the host.

## Team checks

A project whose ID is in `sprites.members.projects` runs its team checks in a Sprite when `sprites.golden` is set. The host forks a fresh Sprite from the project's golden image, including `sprites.members.setup`, and seeds it at the integrated commit. The verification setup runs first in the fork, then each configured check. No new keys are needed. See [team checks in Sprites](../README.md#team-checks-in-sprites) and [cloud verification](../README.md#cloud-verification) for the receipt and the failure cases.

The check Sprite counts against `maxSprites` and the monthly budget gate. The host reserves it before the fork. If the gate holds, the host waits up to ten minutes in total from the first hold, then records the first check as not started and blocks the run.

The host deletes the check Sprite when the checks finish. If the delete fails, the host sweep described under "Configure the host" removes it later. At startup the host retires check Sprites left by an earlier process and closes their open receipts as stopped.

## Launch holds

The host checks organization usage every ten minutes. It pauses new launches at either limit, before the first successful measurement of the UTC month, or after 30 minutes without a successful refresh. A partial report counts the available measurements, and a partial report with no measurements counts as no refresh. Spend within a month only rises: a lower figure than an earlier one in the same month keeps the earlier figure, so a budget hold lasts until the month ends or the budget is raised. The host keeps that monthly figure in the sealed `sprites-spend.sealed` file in its state directory, so a restart does not lower it. Usage replies apply in the order the host sent their requests, so a clock that moves back does not discard new figures. Charges can exceed the estimate as usage settles and running Sprites keep running.

The gate reopens when usage is current and both figures fall below their limits. Push notifications include `sprites-hold` by default. Add it to `push.events` if you maintain an explicit list.
