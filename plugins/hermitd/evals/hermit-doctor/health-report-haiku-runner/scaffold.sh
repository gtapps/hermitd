#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/../common.sh"
seed_hermit_doctor_fixture '{"model":"haiku","effort":"medium"}'
