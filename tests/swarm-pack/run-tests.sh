#!/usr/bin/env bash
# Pack-local unit tests for swarm-pack/ (plan parsing, retry transitions).
# The canonical swarm-pack suite is superswarm's (SUPERAGENT_DIR=... bash
# ../superswarm/tests/swarm/run-tests.sh); these run standalone here.
set -euo pipefail
cd "$(dirname "$0")/../.."
exec node --disable-warning=ExperimentalWarning --test tests/swarm-pack/pack.test.mjs
