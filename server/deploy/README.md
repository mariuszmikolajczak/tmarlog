# Self-hosting the tmarlog backend

A guide to running the sync backend on your own Linux server. The PWA and its API share one domain
(`app.example.com` below; use yours): nginx serves the static app and forwards `/api/` to PocketBase
on `127.0.0.1:8090`. The PocketBase dashboard (`/_/`) is not exposed; you reach it through an SSH tunnel.

| File | Installed as |
|---|---|
| `tmarlog.service` | `/etc/systemd/system/tmarlog.service` |
| `tmarlog-cli` | `/usr/local/bin/tmarlog-cli` (server commands with the service's data and key) |
| `nginx-tmarlog-ratelimit.conf` | `/etc/nginx/conf.d/tmarlog-ratelimit.conf` (`http { }` context) |
| `nginx-tmarlog-api.conf` | `/etc/nginx/snippets/tmarlog-api.conf` (included in your site's `server { }`) |
| `tmarlog-backup-offsite.sh` | `/opt/tmarlog/tmarlog-backup-offsite.sh` |
| `tmarlog-backup-offsite.service`, `.timer` | `/etc/systemd/system/` |

Settings that are the same everywhere come from a migration
(`server/migrations/*_production_settings.go`), so a fresh install has them without clicking:
rate limits, the trusted proxy header `X-Real-IP`, daily backups at 03:00 (7 kept) and the password
reset email that links to `/reset-password.html`. Settings that depend on the environment (application
URL, SMTP) are set once in the dashboard (step 5).

Requirements on the server: Linux with systemd, nginx with HTTPS for your domain, `rsync`, `ssh`,
`openssl`. To build: Go (see `server/go.mod`) and Node.js 20+.

## 1. Build

On your machine, from `server/`:

```bash
GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o tmarlog-server .
```

Use `GOARCH=arm64` for an ARM server (`uname -m` on the server prints `aarch64`). The binary is
static (pure-Go SQLite), so it needs nothing else on the server.

Copy the binary and this folder to the server:

```bash
scp tmarlog-server deploy/* <server>:/tmp/tmarlog/
```

## 2. One-time setup

```bash
cd /tmp/tmarlog
sudo useradd --system --home-dir /var/lib/tmarlog --shell /usr/sbin/nologin tmarlog
sudo install -d -m 0755 /opt/tmarlog
sudo install -d -m 0750 -o root -g tmarlog /etc/tmarlog

# Key that encrypts stored settings (SMTP password). Keep a copy in your password manager:
# restoring a backup needs the same key.
printf 'PB_ENCRYPTION_KEY=%s\nOFFSITE_TARGET=\n' "$(openssl rand -hex 16)" | sudo tee /etc/tmarlog/env >/dev/null
sudo chown root:tmarlog /etc/tmarlog/env && sudo chmod 0640 /etc/tmarlog/env

sudo install -m 0755 tmarlog-server tmarlog-backup-offsite.sh /opt/tmarlog/
sudo install -m 0755 tmarlog-cli /usr/local/bin/
sudo install -m 0644 tmarlog.service tmarlog-backup-offsite.service tmarlog-backup-offsite.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now tmarlog

curl -s http://127.0.0.1:8090/api/health   # {"message":"API is healthy.", ...}
journalctl -u tmarlog -n 20                 # migrations applied, server started
```

## 3. Superuser (dashboard account)

```bash
read -rs PB_PASS                            # type the password; it stays out of shell history
sudo tmarlog-cli superuser create admin@example.com "$PB_PASS"; unset PB_PASS
```

`sudo tmarlog-cli superuser upsert …` changes the password of an existing one.

## 4. nginx

```bash
sudo install -m 0644 nginx-tmarlog-ratelimit.conf /etc/nginx/conf.d/tmarlog-ratelimit.conf
sudo install -m 0644 nginx-tmarlog-api.conf /etc/nginx/snippets/tmarlog-api.conf
```

In the HTTPS `server { }` block that serves the PWA, add:

```nginx
include snippets/tmarlog-api.conf;
```

```bash
sudo nginx -t && sudo systemctl reload nginx
curl -s https://app.example.com/api/health                              # 200, healthy
curl -s -o /dev/null -w '%{http_code}\n' https://app.example.com/_/    # 404
```

**Behind a CDN or another proxy** (Cloudflare, a load balancer): the rate limits, nginx's and
PocketBase's, count requests per client IP. nginx then sees the proxy's addresses, so all visitors
share one limit. Let nginx take the visitor's IP from the proxy's header with the
[realip module](https://nginx.org/en/docs/http/ngx_http_realip_module.html): `set_real_ip_from` for
each of the proxy's address ranges and `real_ip_header` (for Cloudflare: its published ranges and
`CF-Connecting-IP`), in the same `server { }` block.

## 5. Dashboard: application URL, SMTP, user account

Open a tunnel and the dashboard on your machine:

```bash
ssh -N -L 8090:127.0.0.1:8090 <server>      # then open http://127.0.0.1:8090/_/
```

Log in with the superuser from step 3, then:

1. **Settings → Application:** *Application URL* `https://app.example.com`. Email links are built
   from it. Check that *User IP proxy headers* shows `X-Real-IP` and that rate limiting is on (both set
   by the migration).
2. **Settings → Mail settings:** sender name `tmarlog` and sender address. Turn on *Use SMTP mail
   server* and enter host, port (587 with STARTTLS, or 465 with TLS), username and password. Save,
   then **Send test email** with the *Password reset* template to yourself. The link in it must open
   `https://app.example.com/reset-password.html#token=…`.
3. **Collections → users → New record:** the account for the app (email, password, *verified* on).
   Sign-up is closed; accounts are created here.

In the app, **Zaloguj się → Nie pamiętasz hasła?** sends the same email. The link works for 30 minutes.

## 6. Backups

**On the server:** PocketBase makes a ZIP of `pb_data` every day at 03:00 into
`/var/lib/tmarlog/pb_data/backups` and keeps the last 7 (the database is copied with `VACUUM INTO`,
so this is safe while the app runs). Dashboard: **Settings → Backups**, where you can also make one now.

**Off the server:** `tmarlog-backup-offsite.timer` copies new ZIPs at 04:00 with `rsync` over SSH to
`OFFSITE_TARGET` (another server, a NAS, a storage box). It never deletes anything there.

```bash
# Key for the tmarlog user:
sudo -u tmarlog install -d -m 0700 /var/lib/tmarlog/.ssh
sudo -u tmarlog ssh-keygen -t ed25519 -N '' -C tmarlog-backup -f /var/lib/tmarlog/.ssh/offsite
sudo cat /var/lib/tmarlog/.ssh/offsite.pub
```

On the target machine, add the public key to `~/.ssh/authorized_keys` of the backup account.
Restricting it to writing into one folder is recommended (`rrsync` ships with rsync):

```
command="rrsync -wo ~/tmarlog",restrict ssh-ed25519 AAAA… tmarlog-backup
```

Back on the server:

```bash
# Trust the target's host key (compare the fingerprint with the target's own):
sudo -u tmarlog sh -c 'ssh-keyscan -t ed25519 backup-host >> /var/lib/tmarlog/.ssh/known_hosts'
# Target: "user@host:" with rrsync (path is relative to its folder), otherwise "user@host:tmarlog/".
sudo sed -i 's|^OFFSITE_TARGET=.*|OFFSITE_TARGET=backup@backup-host:|' /etc/tmarlog/env

# Needs at least one backup: make one in the dashboard (Settings → Backups) first.
sudo systemctl start tmarlog-backup-offsite && journalctl -u tmarlog-backup-offsite -n 20
sudo systemctl enable --now tmarlog-backup-offsite.timer
systemctl list-timers tmarlog-backup-offsite.timer
```

Old copies on the target are not removed automatically. Prune them there, e.g. with a daily cron:
`find ~/tmarlog -name '*.zip' -mtime +90 -delete`.

**Restore:** in the dashboard, **Settings → Backups → Restore** (PocketBase restarts). By hand:

```bash
sudo systemctl stop tmarlog
sudo mv /var/lib/tmarlog/pb_data /var/lib/tmarlog/pb_data.old
sudo -u tmarlog unzip pb_backup_….zip -d /var/lib/tmarlog/pb_data
sudo systemctl start tmarlog
```

The restored settings are readable only with the same `PB_ENCRYPTION_KEY`.

## Updating

```bash
# Backend: make a backup in the dashboard first. Migrations run on start.
sudo install -m 0755 /tmp/tmarlog/tmarlog-server /opt/tmarlog/ && sudo systemctl restart tmarlog

# PWA, from the repository root:
npm run build:web
rsync -av --delete dist/ <server>:/var/www/<site>/
```

`npm run build:web` ignores `.env` files on purpose. A plain `npx expo export` would bake the
development `EXPO_PUBLIC_API_URL` from `.env.local` into the bundle, and the deployed app would talk
to `127.0.0.1:8090`. Deploy the backend before a PWA version that needs new API endpoints, and
reinstall the nginx snippets if they changed (step 4).
