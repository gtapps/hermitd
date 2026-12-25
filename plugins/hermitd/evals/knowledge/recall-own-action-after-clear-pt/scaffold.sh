#!/usr/bin/env bash
set -e
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
bash "$here/../seed.sh"
bash "$here/../seed-own-action.sh"
bash "$here/../../_shared/dispatcher.sh"
