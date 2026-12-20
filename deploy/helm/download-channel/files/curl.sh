#!/bin/bash
# {{ .Values.client.runner.clientAlias }} CI only. Keep git, the Actions service and other curl calls on their original routes.
# Match the release URL before curl follows redirects. No proxy secret is available here.
for arg in "$@"; do
    url=${arg#--url=}
    if [[ "$url" =~ ^https://github\.com/[-A-Za-z0-9_.]+/[-A-Za-z0-9_.]+/releases/(download/[^/]+|latest/download)/[^/]+ ]] ||
       [[ "$url" =~ ^https://release-assets\.githubusercontent\.com/[^/]+ ]]; then
        export https_proxy={{ include "channel.service" . }}
        export HTTPS_PROXY="$https_proxy" no_proxy='' NO_PROXY=''
        break
    fi
done
exec /usr/bin/curl "$@"
