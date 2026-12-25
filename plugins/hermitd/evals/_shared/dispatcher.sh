#!/usr/bin/env bash
# Installs _shared/hermitd-run in the case's project. Run from a scaffold.sh after .hermit/ is seeded.
set -e
plugin="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
mkdir -p .hermit/bin
sed "s#@PLUGIN_ROOT@#$plugin#g" "$plugin/evals/_shared/hermitd-run" > .hermit/bin/hermitd-run
chmod +x .hermit/bin/hermitd-run
