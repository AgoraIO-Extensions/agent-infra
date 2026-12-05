#!/usr/bin/env bash
# Private to the deploy runner's Pi checkpoint acceptance step. No package installation or sudo.
set -euo pipefail
umask 077
tools=${1:?}
mkdir "$tools"
source "$(dirname "${BASH_SOURCE[0]}")/fetch-deploy-tool.sh"

version=16.15-0ubuntu0.24.04.1
pool=https://mirrors.aliyun.com/ubuntu/pool/main/p/postgresql-16
fetch "$pool/libpq5_${version}_amd64.deb" \
	3f96dd36bcd7841172c1ead4965da20a193bb9ccf9a93a3f5a3ac7f56369dbb1 "$tools/libpq.deb" 20 0 0 2 1 libpq
fetch "$pool/postgresql-client-16_${version}_amd64.deb" \
	4796f72e1a7270ad8c17b1ecb025cd453f692b42c10aaf89f6b476da61761eac "$tools/psql.deb" 20 0 0 2 1 psql

dpkg-deb --fsys-tarfile "$tools/libpq.deb" |
	tar -x -C "$tools" ./usr/lib/x86_64-linux-gnu/libpq.so.5 ./usr/lib/x86_64-linux-gnu/libpq.so.5.16
dpkg-deb --fsys-tarfile "$tools/psql.deb" |
	tar -x -C "$tools" ./usr/lib/postgresql/16/bin/psql
rm "$tools/libpq.deb" "$tools/psql.deb"
env -i LD_LIBRARY_PATH="$tools/usr/lib/x86_64-linux-gnu" \
	"$tools/usr/lib/postgresql/16/bin/psql" --version
