#!/bin/bash
# One-time (and after a change to a plist): install the route planner's engine as a service, so
# it starts with munchlax, plus the monthly map update. Then ask it for a route to prove it works.
#
#   ssh -t munchlax 'sudo ~/projects/fitparse/deploy/install-brouter-job.sh'
#
# Needs ~/brouter (deploy/brouter/setup-brouter.sh, no sudo). Safe to run again.
set -euo pipefail

if [[ $(id -u) -ne 0 ]]; then
    echo "run it with sudo: sudo $0" >&2
    exit 1
fi

DEPLOY=/Users/mike/projects/fitparse/deploy
LOG=/Users/mike/.fitmon/brouter.log
URL='http://127.0.0.1:8642/brouter?lonlats=8.667,49.994|8.645,49.967&profile=trekking&format=geojson'

if [[ ! -x /Users/mike/brouter/jre/bin/java ]]; then
    echo "~/brouter is not set up; run first (without sudo): $DEPLOY/brouter/setup-brouter.sh" >&2
    exit 1
fi

for job in com.fitmon.brouter com.fitmon.brouter-tiles; do
    launchctl bootout "system/$job" 2>/dev/null || true
    # bootout returns before the job is gone, and bootstrap fails while it still is there.
    for _ in $(seq 1 20); do
        launchctl print "system/$job" >/dev/null 2>&1 || break
        sleep 0.5
    done
done
pkill -f btools.server.RouteServer || true      # a copy started by hand would hold the port

for job in com.fitmon.brouter com.fitmon.brouter-tiles; do
    install -m 644 -o root -g wheel "$DEPLOY/$job.plist" "/Library/LaunchDaemons/$job.plist"
    plutil -lint "/Library/LaunchDaemons/$job.plist"
    launchctl bootstrap system "/Library/LaunchDaemons/$job.plist"
done

echo "installed; waiting for a first route..."
for _ in $(seq 1 30); do
    if curl -s -m 20 "$URL" | grep -q '"LineString"'; then
        echo "brouter ok: it answers with a route, and starts with munchlax from now on"
        exit 0
    fi
    sleep 2
done
echo "brouter FAILED: no route after a minute. The end of $LOG:" >&2
tail -15 "$LOG" >&2 || true
exit 1
