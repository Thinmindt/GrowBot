#!/usr/bin/env bash
# Builds the modeling environment in a new folder, from requirements.txt alone, inside a throwaway container.
# Usage: modeling/install.sh <image with python3 and python3-venv> <new folder>
set -euo pipefail
image=$1 out=$(realpath "$2")
mkdir "$out"

docker run --rm -i --user "$(id -u):$(id -g)" -v "$out:/workspace/extra/modeling" \
  --entrypoint bash "$image" -c '
set -e
cat > /tmp/requirements.txt
python3 -m venv /tmp/installer
python3 -m venv --without-pip /workspace/extra/modeling
/tmp/installer/bin/python -m pip --python /workspace/extra/modeling/bin/python --no-cache-dir \
  install --only-binary :all: --require-hashes -r /tmp/requirements.txt
' < "$(dirname "$0")/requirements.txt"
