# Deploying fitmon to munchlax

Follows the fleet guide (`D:\hw\pokeflute\docs\deploying-a-new-munchlax-service.md`); this file
only records what is specific to fitmon. Three ports are reserved in pokeflute's `ports.json`:
**8640** for the app, **8641** for its HTTPS front (`fitmon-https`) and **8642** for the route
planner's engine (`fitmon-brouter`, loopback only).

Status: **deployed 2026-09-21.** Live at **https://munchlax.taild34695.ts.net:8641** (tailnet
only; it was `:8640` until 2026-09-23 — see "HTTPS front door" for why it moved). All four units run as system LaunchDaemons: web, worker, nightly sync, nightly backup.

## What runs

| Unit | Script | Restart needed after a deploy? |
|---|---|---|
| `com.fitmon.web` | `deploy/run-fitmon-web.sh` → `fitmon-web` (Flask, reloader on, **debugger off**) | no — the reloader picks up `git pull` |
| `com.fitmon.worker` | `deploy/run-fitmon-worker.sh` → `fitmon-worker` | **yes**, when parsing / import / sync code changed |
| `com.fitmon.sync` (04:10) | `deploy/run-fitmon-sync.sh` → `fitmon-sync run --queue --health` | – |
| `com.fitmon.backup` (04:50, **root**) | `deploy/run-fitmon-backup.sh` → snapshot + rsync **over SSH** to snorlax | – |
| `com.fitmon.brouter` | `deploy/brouter/run-brouter.sh` → BRouter on `127.0.0.1:8642` (KeepAlive) | no — it holds no fitmon code |
| `com.fitmon.brouter-tiles` (2nd of the month, 03:40) | `deploy/brouter/setup-brouter.sh` → newer map tiles, then BRouter restarts itself | – |

Code: `~/projects/fitparse/`. Runtime data: `~/fitmon/` (db, FIT originals, logs, keys, per-user
settings, encrypted Garmin tokens). Optional overrides: `~/.fitmon/env`. Logs of the launchd
units: `~/.fitmon/*.log`. The app generates its own `SECRET_KEY` and token-encryption key under
`~/fitmon/auth/` on first start — nothing secret has to be written by hand.

## First install

```bash
# 1. code + venv
ssh munchlax 'mkdir -p ~/projects ~/.fitmon ~/fitmon && cd ~/projects && git clone https://github.com/MikeWise2718/fitparse.git'
ssh munchlax 'cd ~/projects/fitparse && /opt/homebrew/bin/uv sync --no-dev'

# 2. first account (interactive: prompts for the password)
ssh -t munchlax 'cd ~/projects/fitparse && /opt/homebrew/bin/uv run fitmon-admin create-user -u mike -a'

# 3. smoke test before launchd
ssh munchlax 'cd ~/projects/fitparse && ./deploy/run-fitmon-web.sh' &
ssh munchlax 'curl -s http://localhost:8640/api/ping'

# 4. launchd: web + worker via pokeflute's installer (needs a TTY for sudo)
for c in fitmon fitmon-worker; do
  ssh munchlax "cat > ~/admin/services/$c.conf" < deploy/$c.conf
  ssh -t munchlax "~/admin/install-launchd-daemon.sh $c"
done
#    (the worker conf has no PORT; if the installer insists on probing one, install the worker
#     plist by hand from the generated web plist - check the installer's README first)

# 5. timers (the backup has its own installer: see "Backups to snorlax")
for j in sync; do
  ssh munchlax "cat > /tmp/com.fitmon.$j.plist" < deploy/com.fitmon.$j.plist
  ssh -t munchlax "sudo cp /tmp/com.fitmon.$j.plist /Library/LaunchDaemons/ && sudo launchctl bootstrap system /Library/LaunchDaemons/com.fitmon.$j.plist"
done
ssh -t munchlax 'sudo ~/projects/fitparse/deploy/install-backup-job.sh'

# 6. register with pokeflute + verify
deploy/deploy.sh
```

## Route planner engine: BRouter

The planner (specs/route-planner.md) routes with [BRouter](https://github.com/abrensch/brouter)
running on munchlax, so planned routes - and with them everyone's home address - never leave
the house. It is a Java server on **loopback port 8642**; only fitmon calls it, so it is not
registered with pokeflute. Everything lives in `~/brouter` and runs as mike: a private Java 21
runtime (no Homebrew), the BRouter release, and the two OpenStreetMap tiles around Langen
(`E5_N45`, `E5_N50`, about 435 MB). Without it the library, GPX and route history still work;
the planner says the engine is down.

```bash
# 1. install (no sudo; downloads ~500 MB; re-run any time)
ssh munchlax "bash ~/projects/fitparse/deploy/brouter/setup-brouter.sh"
# 2. the daemon and the monthly tile refresh (one sudo step; ends by asking BRouter for a route)
ssh -t munchlax 'sudo ~/projects/fitparse/deploy/install-brouter-job.sh'
# 3. check: a route from Langen to Egelsbach
ssh munchlax "curl -s 'http://127.0.0.1:8642/brouter?lonlats=8.667,49.994|8.645,49.967&profile=trekking&format=geojson' | head -c 300"
```

Routes for running use BRouter's `hiking-mountain` profile (BRouter ships no running profile),
cycling `fastbike` / `gravel` / `mtb` / `trekking` (`app/routing/brouter.py: PROFILES`). To tune
one, copy it into `~/brouter/customprofiles/` under a new name and point `PROFILES` at it. Routes
further away need more tiles: add their names to `BROUTER_TILES` (the 5x5-degree grid at
brouter.de/brouter/segments4) and re-run the setup.

## HTTPS front door: Tailscale

`tailscale` is **not on the PATH** on munchlax; the binary is inside the app bundle. It needs
no sudo:

```bash
ssh -t munchlax
/Applications/Tailscale.app/Contents/MacOS/Tailscale serve --bg --https 8641 8640
/Applications/Tailscale.app/Contents/MacOS/Tailscale serve status
```

**Use an explicit HTTPS port, not the root path.** munchlax already serves klefki on `/` and
ytsum on `:8443`; taking the root would have broken klefki. `ProxyFix` reads Tailscale's
`X-Forwarded-Proto`, so the app knows the connection is secure — verify by POSTing to
`/api/auth/login` through the HTTPS name: a **401** (wrong password) means it works, a **400**
means the app still thinks it is plain HTTP.

**The front must never share the app's port number.** It used to: `serve --https 8640 8640`,
chosen "to match its own port". That only works if fitmon binds its wildcard address *before*
Tailscale binds the tailnet ones — macOS allows specific-after-wildcard, not the reverse. For
50 days of uptime fitmon happened to win; the 2026-09-23 reboot started Tailscale first, and
fitmon's web daemon crash-looped on `Address already in use` until the front was moved. The
same sharing had already caused a false DOWN on the landing page (a plain-HTTP probe of
`munchlax:8640` reaching the HTTPS listener). ytsum is the pattern: front `:8443`, app `:5010`.

To recover if this ever recurs: `serve --https=8640 off`, wait for the web daemon's KeepAlive
to bind 8640 (seconds), then add the front back on 8641.

Then in the app: **Admin → Server → Public base URL** = that `https://…ts.net:8641` address, so
invite links point at it. Auth cookies are always `Secure`: signing in over `http://munchlax:8640`
deliberately does not stick (the login page says so).

**Both the card link and the health probe name the HTTPS address**, so they test the door
people actually use. `deploy/pokeflute-service.json` pins both:

```json
"health_url":    "https://munchlax.taild34695.ts.net:8641/api/ping",
"url_tailscale": "https://munchlax.taild34695.ts.net:8641"
```

It also carries `"category": "Apps"` for the landing page. `deploy.sh` copies this file over
the live registry entry, so a category set by hand on munchlax is lost on the next deploy — it
has to live here.

Without `url_tailscale`, landing and pokeflute derive the tailnet link by swapping the host into
`url` and keep its `http://`, producing a link that cannot load. Support for that field is
landing >= 0.10.1 and pokeflute >= 0.25.2.

**Still to verify (spec task 5.3):** that a guest who reaches munchlax through a Tailscale *node
share* can open the `tailscale serve` HTTPS name. Do this with one real guest before inviting anyone.

## Backups to snorlax

Nightly at 04:50: a `VACUUM INTO` snapshot (one per weekday, `db/fitmon-<1..7>.db`), an rsync
of the FIT originals and health JSON (`users/`, Garmin tokens excluded by design), and
`settings.json`, to snorlax `/share/homes/mike/backups/fitmon/`.

**It runs as root and sends over SSH**, with mike's key `~/.ssh/fitmon_backup` (alias
`snorlax-fitmon` in munchlax's `~/.ssh/config`; the public key is in snorlax's
`~/.ssh/authorized_keys`). Local files are handled as mike; only the transfer is root.

Why (changed 2026-11-01): it used to run as mike and write through the `~/snorlax-homes` SMB
mount, and **failed every night from 2026-09-21 to 2026-11-01** with `Operation not
permitted`. A launchd job may use a network volume only after someone clicks Allow on a macOS
prompt shown on munchlax's screen, which nobody sees, and the grant would go to `/bin/bash`.
SSH avoids the volume; root avoids macOS Local Network Privacy, which blocks a launchd job
running as mike from LAN-only snorlax. Same pattern as agent-mine's backup. Manual runs over
SSH always worked, which is why nobody noticed.

**Monitored:** pokeflute checks the newest file in `db/` on snorlax every hour; a copy older
than 26 h is a problem on its badge plus one email (`D:\hw\pokeflute\docs\backup-monitoring.md`).

Install or reinstall the job (one sudo step; runs a first backup and shows the log):

```
ssh -t munchlax 'sudo ~/projects/fitparse/deploy/install-backup-job.sh'
```

Check: Services → Backups in pokeflute, or `ssh snorlax 'ls -l ~/backups/fitmon/db'`. Log:
`~/.fitmon/fitmon-backup.log` on munchlax.

Verified 2026-11-01: the installer's run at 14:01 CET (uid 0) ended `backup ok`;
`fitmon-7.db` on snorlax passed `PRAGMA quick_check` with 1,318 sessions, matching the live
DB, and `users/` held the same 2,055 files as munchlax. To check a snapshot's integrity, run
sqlite3 on snorlax by its full path (`/opt/bin` is not on the PATH of an SSH command, so
`which sqlite3` finds nothing; an earlier version of this note wrongly said snorlax has none):

```
ssh snorlax '/opt/bin/sqlite3 -readonly ~/backups/fitmon/db/fitmon-7.db "PRAGMA quick_check"'
```

From spearow, where plain `ssh snorlax` works. **Not from munchlax** with plain `ssh snorlax`:
its default key is refused and a couple of failures get munchlax banned for ~5 minutes
(skill `hosts`, Snorlax).

## Moving an existing instance to another host

Copy the runtime data rather than re-importing: it preserves trims, exclusions and the
derived index, and costs Garmin nothing. From the source host, with the app running:

```bash
# consistent snapshot - NOT a copy of the live .db file
python -c "import sqlite3; sqlite3.connect(r'~/fitmon/data/fitmon.db').execute('VACUUM INTO ?', ('/tmp/snap.db',))"
scp /tmp/snap.db munchlax:~/fitmon/data/fitmon.db
tar czf /tmp/users.tgz -C ~/fitmon users/ && scp /tmp/users.tgz munchlax:/tmp/
ssh munchlax 'cd ~/fitmon && tar xzf /tmp/users.tgz'
```

**The Garmin token will not survive the copy, and should not.** `users/<id>/garmin/tokens.enc`
is encrypted with `auth/garmin_token_key`, which is per-host and generated on first use. Copying
the token without the key leaves it undecryptable and the first sync stops with
`login_required` — which is the encryption doing its job. Log in again on the new host:

```bash
ssh -t munchlax
cd ~/projects/fitparse && /opt/homebrew/bin/uv run fitmon-sync login -u mike
```

Then remove the old host's token so two machines are not syncing the same account: Garmin
rate-limits by network, not by host (munchlax hit a 429 on its very first login attempt).

## Getting the data in

```bash
# the hand-assembled archive, once (run on a box that can see D:\fit, or copy it over first)
uv run fitmon-import -u mike -d D:/fit

# Garmin Connect: connect once, then the nightly timer keeps it current
ssh -t munchlax 'cd ~/projects/fitparse && /opt/homebrew/bin/uv run fitmon-sync login -u mike'
ssh munchlax    'cd ~/projects/fitparse && /opt/homebrew/bin/uv run fitmon-sync run -u mike -n 5 -v'   # smoke test
```

## Inviting someone

1. Share the munchlax node with their Tailscale account (Tailscale admin console → Machines → Share).
2. Admin tab → *Create invite link* → send it. Valid 7 days, single use.
3. They upload files or a Garmin export zip. Connecting Garmin from the browser is **off** until
   you switch it on for them in Admin → Users.

## Routine

| Task | Command |
|---|---|
| Deploy | `git push`, then `deploy/deploy.sh` |
| Restart worker | `ssh -t munchlax 'sudo launchctl kickstart -k system/com.fitmon.worker'` |
| Re-index a user now, with the code on disk (no worker restart, no sudo) | `ssh munchlax "cd ~/projects/fitparse; /opt/homebrew/bin/uv run fitmon-admin reindex -u NAME"` (`-s`: only files below the current `SCHEMA_VERSION`). Needed after a parser or FIT-profile change; ~10 min for ~1,300 files |
| Restart the route engine | `ssh munchlax "pkill -f btools.server.RouteServer"` (launchd starts it again) |
| Read-only key for another program | `fitmon-admin create-token -u NAME -n PROGRAM -s cycle-routes` (prints only the key on stdout, once: send it straight into the program's token file); `list-tokens -u NAME`; `revoke-token -u NAME -i ID`, or Revoke in Settings |
| Forgotten password | `ssh -t munchlax 'cd ~/projects/fitparse && /opt/homebrew/bin/uv run fitmon-admin reset-password -u NAME'` |
| Who is connected to Garmin | `uv run fitmon-sync status` |
| What happened | `~/fitmon/logs/events.jsonl` (also Admin → Events) |
