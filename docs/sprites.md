# Sprites on the host

The optional `sprites` section lets the host manage Fly Sprites 2 VMs for background work. It records each name and owner in `sprites.sealed` under `stateDir` before a create or fork request. Enabling this section starts usage monitoring and cleanup. It does not move existing sessions.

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

Every ten minutes the host sweeps. It deletes retired Sprites in its ledger whose deadline has passed, under any prefix the ledger recorded, so changing `namePrefix` does not strand earlier Sprites. After the grace period, it clears pending records for Sprites that never appeared, unless a launch still has them in flight. It also deletes listed Sprites that carry the exact name the host generates, the prefix followed by `m-`, `c-` or `g-` and 32 hexadecimal digits, when their ownership record is missing or deleted. A Sprite named any other way is never deleted, and neither is one under a longer prefix such as `inf-west-`. Keep the ledger and vault key with the host. A second host using the same prefix could delete the first host's Sprites.

## Launch holds

The host checks organization usage every ten minutes. It pauses new launches at either limit, before the first successful measurement of the UTC month, or after 30 minutes without a successful refresh. A partial report counts the available measurements, and a partial report with no measurements counts as no refresh. Spend within a month only rises: a lower figure than an earlier one in the same month keeps the earlier figure, so a budget hold lasts until the month ends or the budget is raised. Charges can exceed the estimate as usage settles and running Sprites keep running.

The gate reopens when usage is current and both figures fall below their limits. Push notifications include `sprites-hold` by default. Add it to `push.events` if you maintain an explicit list.
