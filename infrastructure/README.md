# Deployment helpers

Optional infrastructure examples for self-hosting morning-signal on a
Linux box with systemd.

## Hearing about a failure

morning-signal sends no messages; its exit status is the signal. `generate` ends
with 1 when it failed, and with 3 when it finished but its log has `ERROR` lines
worth reading. `watchdog` ends with 1. For systemd every status but 0 is a failed
unit, so one line in `[Unit]` of either service covers all of them:

```ini
OnFailure=your-alert@%n.service
```

`your-alert@.service` is a unit you write: it gets the failed unit's name as `%i`
and sends the mail or the push. `systemctl show -p ExecMainStatus <unit>` gives
the status, `journalctl -u <unit>` the log.

## Freshness watchdog

A generate timer that never fired leaves no failed unit behind. The watchdog
closes that gap by checking the *deliverable*: `morning-signal watchdog` verifies
that today's episode is fresh in S3 and in the feed, and exits 1 otherwise. Run
it on a timer a little after your generate slot.

```sh
sudo cp morning-signal-watchdog.service morning-signal-watchdog.timer /etc/systemd/system/
# edit User=, the venv path, and OnCalendar to match your install
sudo systemctl daemon-reload
sudo systemctl enable --now morning-signal-watchdog.timer
```

Verify: `systemctl list-timers morning-signal-watchdog.timer` and
`morning-signal watchdog` (manual run; exit 0 = today's episode is present, or it is not the time to check).
