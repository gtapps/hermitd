#!/usr/bin/env bash
set -e
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
bash "$here/../seed.sh"
bash "$here/../seed-lead-times.sh"
bash "$here/../seed-panettone.sh" 20
