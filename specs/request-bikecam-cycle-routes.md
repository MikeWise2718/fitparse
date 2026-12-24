---
kind: request
from: bikecam
date: 2026-12-24
status: done
---

# Request: let bikecam read Mike's cycling routes from Fitmon

## Why

`D:\research\bikecam` plans a camera on Mike's bike that records tree health (later wildlife)
along his training rides. Before any camera is bought, it needs to know where he usually rides:

- which routes, or parts of them, are covered by Frankfurt's open tree register (the first
  route Mike asked about, Langener Waldsee, lies outside it);
- which stretch suits a first trial (quiet, no nature reserve, no school or playground);
- which forest owners would have to be asked.

Fitmon already holds this: the route library, the suggested routes, and `GET /api/routes`,
`/api/routes/lines`, `/api/routes/<id>/gpx`. From reading the code (0.9.4), the only thing
missing seems to be access: every one of these needs a browser login, and there is no token
for another project's script.

## What is wanted

1. **A read-only access token for one user's cycling routes**, made by Mike (Settings page or
   `fitmon-admin`), sent as `Authorization: Bearer …`, stored hashed, revocable, and valid
   **only** for the route reads below. It must not open activities, health, body or account
   data, and must not allow writes.
2. **The cycling routes in one call**, as a GeoJSON FeatureCollection, for example
   `GET /api/export/cycle-routes`. One feature per route, with the full line (not the thinned
   overview line) and these properties:
   - id or uuid, name, sport (`road`, `gravel`, `mtb`, `bike`), loop or A to B, distance;
   - how many rides followed it, and the date of the last one;
   - `saved` or `suggested`: please include the suggested bike routes (ground ridden
     repeatedly but not saved yet), because the usual routes may not all be in the library.
3. **No heart rate, power, weight or pace** in the output. bikecam doesn't need them.

The endpoint name and shape are yours to choose; a different design that gives the same data
is fine.

## Not needed now, probably later

Once there is a camera, its pictures must be placed on the map. If the camera has no usable GPS,
that needs one ride's **full 1 Hz track with absolute UTC times** (`/api/sessions/<id>/track`
thins to about 3,000 points and gives seconds since the start). bikecam will send a separate
request if it comes to that; mentioned only so the token design doesn't rule it out.

## Privacy

The lines show where Mike lives. bikecam will keep them in its gitignored `data/` folder, never
commit them, and compare them with tree and map data locally, without sending them to outside
services.

## Done looks like

- From spearow, a script with the token gets all of Mike's saved and suggested cycling routes
  in one call, with ride counts.
- The same token is refused on every other endpoint, and a request without one is refused.
- An `## Outcome` section here gives the URL, how Mike makes the token, and where the token file
  should be on spearow.

There is no hurry: the first trial ride is months away.

## Outcome

Built in fitmon **0.10.0**, live on munchlax since 24 Dec 2026, 15:14 CET. The key exists (made with
Mike's yes, 15:31 CET) and is in the file below: a script on spearow got all 29 routes with it, and six
other endpoints refused it.

- **URL:** `GET https://munchlax.taild34695.ts.net:8641/api/export/cycle-routes` with
  `Authorization: Bearer <key>`. Use this HTTPS address, not `http://munchlax:8640`, which would
  send the key unencrypted over the LAN.
- **Key file on spearow:** `~/.config/bikecam/fitmon-token` (one line, the key alone).
- **How the key was made, and how to replace it** (it goes into the file without being shown; Git Bash on spearow):
  `ssh munchlax "cd ~/projects/fitparse; /opt/homebrew/bin/uv run fitmon-admin create-token -u mike -n bikecam -s cycle-routes" > ~/.config/bikecam/fitmon-token`
  It does not expire. Mike ends it with **Revoke** in Fitmon's Settings.
- **What the key opens:** this one URL, GET only. Every other private endpoint answers 403, a wrong
  or revoked key 401 (a test tries all endpoints).

**The answer** is a GeoJSON FeatureCollection, one LineString (`[lon, lat]`) per route, with:

| Property | Meaning |
|---|---|
| `id` | saved: a stable uuid. Suggested: the newest ride's key, so it **changes** when the route is ridden again |
| `status` | `saved` or `suggested` |
| `name`, `sport` | sport is `road`, `gravel`, `mtb` or `bike` |
| `kind` | `loop`, `out_back` or `a_b` |
| `distance_m` | length |
| `rides`, `last_ride` | how many rides followed it, and the start of the last one (UTC) |

- Lines are within 3 m of the recorded track, the precision a saved route has. A suggested
  route's line is its newest ride.
- `pending` at the top level is the number of activities not indexed yet; if it isn't 0, ask again.
- No heart rate, power, weight or pace.

**The data on 24 Dec 2026:** 29 routes, all `suggested` (27 gravel, 2 bike; 6 to 63 km; 195 rides,
the last on 2 Nov 2026). No cycling route is saved yet. A ground ridden **only once** is not in
the list, nor is a suggestion Mike has hidden; a suggested route means at least two rides over
the same ground with the same length (within 5 %).

**Later, the full 1 Hz track:** send that request when it comes. It would get its own scope, so
this key stays limited to the routes.
