#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/../common.sh"
seed_hermit_doctor_fixture
sed 's/"language": null/"language": "pt-PT"/' .hermit/config.json > .hermit/config.json.new
mv .hermit/config.json.new .hermit/config.json
