#!/bin/sh
# Copies PocketBase's daily backups (pb_data/backups/*.zip, made at 03:00) off this server.
# Install: /opt/tmarlog/tmarlog-backup-offsite.sh; run by tmarlog-backup-offsite.timer.
#
# Only new files are copied and nothing is deleted on the other side: a backup removed or
# damaged here stays safe there. Old copies are pruned on the target machine.
set -eu
: "${OFFSITE_TARGET:?set OFFSITE_TARGET in /etc/tmarlog/env, e.g. backup@backup-host:tmarlog/}"

SSH_DIR=/var/lib/tmarlog/.ssh
exec rsync -a --ignore-existing \
  -e "ssh -i $SSH_DIR/offsite -o UserKnownHostsFile=$SSH_DIR/known_hosts -o BatchMode=yes" \
  /var/lib/tmarlog/pb_data/backups/ "$OFFSITE_TARGET"
