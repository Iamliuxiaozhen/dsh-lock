# dsh-lock

An open-source extension for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) that does two things:

1. **Locks the Web GUI behind a password** you choose, so opening the app on your machine asks for it first.
2. **Disables costly reasoning levels** such as `High` and `Max`, so a long run cannot quietly drain your balance.

Both features are opt-in. Nothing changes until you configure it.

> **Scope.** This is a lock for the DSH Web GUI served by your own `dsh`, not a replacement for OS-level disk encryption, an OS login password, or full-disk-protection. Someone with filesystem access to your Harness home can read the stored records and reconfigure or remove this plugin. See [Security model](#security-model).

---

## Contents

- [Requirements](#requirements)
- [Install](#install)
- [Use the password lock](#use-the-password-lock)
- [Use the reasoning-effort guard](#use-the-reasoning-effort-guard)
- [How it works](#how-it-works)
- [Security model](#security-model)
- [Limitations](#limitations)
- [Development](#development)
- [License](#license)

---

## Requirements

- DSH `0.2.2-rc.5` or a compatible release, with the Web GUI (`dsh web`) and the `web` profile.
- Node.js 20 or newer.
- The plugin needs the `credentials` and `webServer` Host services and the `slots` and `locale` Client services, all present in the shipped Web composition.

## Install

Install the directory as a bundle. In the DSH Web GUI open **Settings → Plugins → Add plugin** and choose this directory, or from a terminal:

```sh
dsh plugin add /absolute/path/to/dsh-lock
```

Then enable **App lock** in **Settings → Plugins**. Both halves activate together; there is nothing to build.

After enabling, reload the page once. A new **App lock** page appears in Settings.

## Use the password lock

1. Open **Settings → App lock**.
2. Enter a new password twice and choose **Set password**. The minimum is 8 characters.
3. Reload the page. The app now asks for the password before it opens.

The password is changed from the same page; the current password is required. **Remove password** disables the lock and every effort restriction after confirming with the current password.

While a browser is unlocked the app stays open, including across page reloads. It locks again when:

- you press **Lock now** beside Settings in the sidebar,
- you close the browser,
- the idle timeout passes with no interaction (default 30 minutes; `0` disables it),
- the DSH process restarts.

Too many wrong passwords from one client start a short cooldown. The counter is per client, so an attacker cannot lock you out of your own machine for longer than that window.

## Use the reasoning-effort guard

1. Open **Settings → App lock → Reasoning effort**.
2. Turn on **Restrict reasoning effort**.
3. Choose the levels to disable. Only the levels the selected model actually advertises are offered.

By default the policy applies to **All models**. Turn off **All models** to scope it to one provider and model.

A disabled level then:

- cannot be selected in the composer or through `/model`, and
- is lowered to the closest **cheaper** permitted level if something still asks for it.

Lowering never moves upward. If a request asks for `Max` and you disabled `Max` and `High`, it runs at the next cheaper permitted level rather than silently costing more. A model-call boundary check refuses a disabled level outright as a backstop, so a request that bypasses the selection path fails instead of spending.

With **All models** on, the level list is the union of every level any configured model advertises, so a level only one model supports can still be disabled for it.

### What the guard does and does not cover

The guard applies to every conversation request the agent loop makes, and the recorded session log states the level that was actually used rather than the level that was asked for.

Two auxiliary requests are deliberately exempt from the *default*-effort backstop: session-title generation and compaction summaries. Each picks its own effort (title generation uses the cheapest level the model advertises), and refusing them would break that feature rather than protect your balance. An explicit request for a disabled level is still refused for them. The Host logs a warning when an auxiliary request runs at a disabled default.

## How it works

The plugin is one bundle with two halves:

| Half | File | Responsibility |
| --- | --- | --- |
| Host | `index.js`, `src/host.js` | Stores the password record, gates every Remote request while locked, serves the lock routes, applies the effort guard. |
| Client | `client.js` | Renders the lock screen, the sidebar action, and the App lock settings page. |

Decisions are pure functions in `src/`, so the behavior that matters is testable without a live server:

| Module | Decision |
| --- | --- |
| `src/password.js` | Hash, verify, and validate passwords. |
| `src/unlock.js` | Issue, expire, and revoke unlock grants; throttle failures. |
| `src/gate.js` | Whether one request may proceed while locked. |
| `src/state.js` | Normalize the durable record. |
| `src/effort-policy.js` | Which levels are selectable and which level a request falls to. |
| `src/effort-guard.js` | Apply that policy to an Agent's model selection. |

**Storage.** The password hash and the effort policy live in one `grant` record in the credential store under `dsh-lock/state`, written through `ctx.credentials.modifyRecord()`. Secrets never enter configuration files, so they are not synced, rendered in a settings form, or committed. Unlock grants are held in memory only and never persisted.

**The lock is enforced on the Host.** The Client overlay explains the refusal; it is not the refusal. While the lock is armed and a browser holds no valid grant, every `/api` request is refused before it reaches a handler. Removing the overlay in a modified page therefore reveals no data.

**Text.** Every user-visible string comes from the Client locale dictionaries, in English and Simplified Chinese. The plugin's title and description are localized in `locale/en.json` and `locale/zh.json` for the Plugin Manager row.

## Security model

What this plugin does:

- Requires your password before the Web GUI serves any user data, enforced on the Host.
- Stores only a `scrypt` hash with per-record salt and cost parameters, compared in constant time.
- Keeps unlock grants in memory, in an `HttpOnly`, `SameSite=Strict` cookie marked `Secure` when the listener uses TLS.
- Revokes every other unlocked browser when the password changes.
- Throttles repeated wrong passwords per client.
- Prevents a disabled reasoning level from reaching a provider.

What it does **not** do:

- **It does not encrypt your Harness home.** Session logs, credentials, and configuration stay readable on disk to anyone who can read those files. If that matters, use OS disk encryption.
- **It does not protect a shared `dsh` process from another local user.** Anyone who can restart the process controls the plugin and can remove the lock.
- **It is not a multi-user authorization system.** There is one password and one owner, matching DSH's single-user model.
- **It does not stop you from spending money outside DSH.** Provider dashboards, other clients, and direct API calls are unaffected.
- **Cookie grants are not persisted.** A Host restart requires the password again, which is deliberate.

Report a security issue through the repository's private advisory rather than a public issue.

## Limitations

- **The lock follows the browser session.** A new browser, a private window, or a cleared cookie store asks for the password. That is the intent, but it means a locked-out user with no second browser needs filesystem access to reset the record.
- **A damaged password record falls back to unlocked.** A corrupt or unreadable hash disables the lock instead of trapping you outside your own app. This favors recovery over strictness; the record can only be damaged by something that already has filesystem access.
- **The effort guard needs the model's advertised levels.** A route that reports no reasoning metadata offers no levels to disable. A route whose metadata has not been resolved yet is clamped using the plugin's known ordering (`off`, `low`, `medium`, `high`, `max`, `xhigh`), which only ever moves downward.
- **An unknown effort id is kept in the policy.** A level this release has no label for survives normalization, so disabling it now keeps working after an adapter introduces it.
- **The idle timeout is a Host-side deadline.** It is refreshed by activity, not by pointer movement, so it measures requests rather than presence.
- **The lock screen cannot be resized out of the way.** It covers the frame at every width, including the mobile drawer layout, because the point of the lock is that it cannot be dismissed.
- **Effort levels with no display name show their id.** A route that advertises a level this release has no label for renders the raw id rather than hiding it.

## Development

The plugin is dependency-free JavaScript, so it runs from a checkout with no install step.

```sh
npm test        # node --test, 97 unit and integration tests
npm run check   # syntax-check the two entry points
```

Layout:

```
index.js              Host entry, re-exported from src/host.js
client.js             Browser half, loaded by the DSH module loader
cordis.patch.yml      Bundle patch inserting the dsh-lock entry
src/                  Pure decision modules and the Host mount
test/                 Unit tests for every pure module
locale/               Plugin Manager title and description, en and zh
icon.svg              Plugin icon
```

To try a change, edit the files and reload the page. Host changes take effect on reload; the profile links this directory, so no reinstall is needed. See [Install](#install) for the first install.

## License

MIT. See [LICENSE](LICENSE).
