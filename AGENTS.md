# Antigravity Proxy — Project Rules

## Always deploy after code changes

When the user asks to implement a feature, fix a bug, or change runtime/console behavior in `antigravity-proxy`:

1. Complete and verify the requested changes with relevant tests and `npm run build`.
2. Commit the verified changes to Git (`scripts/update-systemd.sh` archives and builds strictly from `HEAD`).
3. **Always install and activate the new release** by running `./scripts/update-systemd.sh` (which invokes `sudo -n /usr/local/sbin/antigravity-proxy-update`, builds from `HEAD`, switches `/opt/antigravity-proxy/current`, and restarts `antigravity-proxy.service`).
4. Verify `systemctl status antigravity-proxy.service` is `active (running)` and serving the new commit SHA before reporting completion.

Do **not** stop at "changes are in the working tree; tell me if you want to deploy" unless the user explicitly asked not to deploy or the task is read-only (analysis, planning, or review only). If deployment fails or `sudo -n` is unavailable, report the exact blocker and error output.
