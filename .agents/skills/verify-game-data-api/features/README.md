# Game Data API verification map

Use the [launch and doctor commands](../SKILL.md#launch) in the same shell to set `verify`. Each recipe starts with fresh fixtures. Run `env -i PATH="$PATH" "$verify" all` to cover the map in one session.

| Customer task                                            | Argument       |
| -------------------------------------------------------- | -------------- |
| [Check regional availability and quota](availability.md) | `availability` |
| [Match a game across stores](catalog.md)                 | `catalog`      |
| [Compare regional prices](prices.md)                     | `prices`       |
| [Tell giveaways from malformed prices](offers.md)        | `offers`       |
| [Look up a ranked game's trend](ranks.md)                | `ranks`        |

Read the JSON lines in request order. Match each sub-feature to its plan, path, and response. A missing entry point stays unverified even if another one passed. Use a fresh run for a retry.
