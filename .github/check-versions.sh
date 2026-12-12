#!/usr/bin/env bash
# Every place a release carries the version matches the engine's (src/spec/limitr.stof). CI runs this on every push,
# and release.yml before publishing. See AGENTS.md, "The version, everywhere".
set -euo pipefail
v=$(grep -m1 'ver version:' src/spec/limitr.stof | sed -E 's/.*ver version: *([0-9.]+).*/\1/')
echo "version $v"
grep -q "version: $v" pkg.stof || { echo "pkg.stof is not $v"; exit 1; }
grep -q "\"version\": \"$v\"" typescript/package.json || { echo "typescript/package.json is not $v"; exit 1; }
grep -q "^version = \"$v\"" python/pyproject.toml || { echo "python/pyproject.toml is not $v"; exit 1; }
grep -q "__version__ = '$v'" python/limitr/__init__.py || { echo "python/limitr/__init__.py is not $v"; exit 1; }
grep -q "\"version\": \"$v\"" plugin/.claude-plugin/plugin.json || { echo "plugin.json is not $v"; exit 1; }
grep -q "LIMITR_SDK_VERSION = '$v'" typescript/main.ts || { echo "typescript/main.ts LIMITR_SDK_VERSION is not $v"; exit 1; }
grep -q "SDK_VERSION = '$v'" python/limitr/engine.py || { echo "python/limitr/engine.py SDK_VERSION is not $v"; exit 1; }
grep -q "^## $v" CHANGELOG.md || { echo "CHANGELOG.md has no $v section"; exit 1; }
echo "all match"
