#!/bin/sh
set -eu
umask 077
cd /channel
asset=https://github.com/jpillora/chisel/releases/download/v1.11.5/chisel_1.11.5_linux_amd64.gz
archive=2506226c4710a3c8d3b332f83d0f3b412fe2a8436b710ea0dbec44b288ab309b
binary=a9be64a58357951ab6381be33178aaa1c5bcd2c48b6401a0aa20b6a497e351ed
peer={{ include "channel.service" . }}
valid() { printf '%s  %s\n' "$1" "$2" | sha256sum -c --status; }
publish() {
  valid "$archive" client.gz || { echo 'Archive checksum mismatch'; rm -f client.gz; exit 2; }
  gzip -dc client.gz >client.next
  valid "$binary" client.next || { echo 'Executable checksum mismatch'; rm -f client.next client.gz; exit 2; }
  chmod 0555 client.next
  mv client.next client
  rm -f client.gz
  echo 'Verified release and executable'
}
fetch() {
  /usr/bin/curl -q -fsL --proto '=https' --proto-redir '=https' --tlsv1.2 --connect-timeout 10 --max-time 120 --retry 0 --max-filesize 4309559 -C - -o client.gz "$@" "$asset"
}
if test -f client && valid "$binary" client; then exit 0; fi
if test -f client.gz && valid "$archive" client.gz; then publish; exit 0; fi
for attempt in 1 2 3 4; do
  echo "Client bootstrap $attempt via service"
  if fetch --proxy "$peer" --noproxy ''; then publish; exit 0; else rc=$?; fi
  case "$rc" in 22|33|36|63) rm -f client.gz;; esac
  # Only when the channel is cold. Job downloads never use this fallback.
  echo "Client cold start $attempt via upstream"
  if fetch --proxy ''; then publish; exit 0; else rc=$?; fi
  case "$rc" in 22|33|36|63) rm -f client.gz;; esac
  sleep "$attempt"
done
exit 1
