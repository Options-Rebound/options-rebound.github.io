#!/bin/sh
# Rebuild scanner/requirements.txt (every package, pinned, with hashes) from scanner/requirements.in.
# Run after changing requirements.in. Uses Python 3.12 to match the GitHub runner.
# Dependabot also refreshes the lock (hashes included) in its weekly pull requests.
set -eu
cd "$(dirname "$0")/.."
PY="${PYTHON:-python3.12}"
VENV="$(mktemp -d)/lock"
"$PY" -m venv "$VENV"
"$VENV/bin/pip" install -q pip-tools
"$VENV/bin/pip-compile" --quiet --generate-hashes --strip-extras --no-emit-index-url \
  --output-file scanner/requirements.txt scanner/requirements.in
# prove the GitHub runner (Linux, Python 3.12) can install exactly these files
"$VENV/bin/pip" download -q --only-binary=:all: --require-hashes --python-version 3.12 --implementation cp \
  --platform manylinux_2_28_x86_64 --platform manylinux_2_17_x86_64 --platform manylinux2014_x86_64 --platform any \
  -d "$(mktemp -d)" -r scanner/requirements.txt
echo "scanner/requirements.txt updated and verified for the Linux runner"
