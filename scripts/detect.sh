#!/usr/bin/env bash
set -euo pipefail

MC_VERSION=""
LOADER="unknown"

if [ -f src/main/resources/fabric.mod.json ]; then
  LOADER="fabric"
  if command -v jq >/dev/null 2>&1; then
    MC_VERSION=$(jq -r '.depends.minecraft // empty' src/main/resources/fabric.mod.json |
      head -n 1 | grep -oE '[0-9]+(\.[0-9]+)+' | head -n 1 || true)
  fi
fi

if [ -f src/main/resources/quilt.mod.json ]; then
  LOADER="quilt"
fi

if [ -f src/main/resources/META-INF/neoforge.mods.toml ]; then
  LOADER="neoforge"
elif [ -f src/main/resources/META-INF/mods.toml ]; then
  LOADER="forge"
fi

if [ -f gradle.properties ]; then
  PROP_MC=$(sed -nE 's/^[[:space:]]*minecraft_version[[:space:]]*=[[:space:]]*([^[:space:]#]+).*$/\1/p' gradle.properties |
    head -n 1 | tr -d '\r')
  if [ -n "$PROP_MC" ]; then
    MC_VERSION=$(printf '%s' "$PROP_MC" | grep -oE '[0-9]+(\.[0-9]+)+' | head -n 1 || true)
  fi
fi

if [ -z "$MC_VERSION" ]; then
  for build_file in build.gradle build.gradle.kts; do
    if [ -f "$build_file" ]; then
      MC_VERSION=$(grep -oE 'minecraft[_-]version[[:space:]]*=[[:space:]]*["'\'']?[0-9]+(\.[0-9]+)+' "$build_file" |
        grep -oE '[0-9]+(\.[0-9]+)+' | head -n 1 || true)
      [ -n "$MC_VERSION" ] && break
    fi
  done
fi

JAVA_VERSION=21
if [[ "$MC_VERSION" =~ ^1\.([0-9]+) ]]; then
  minor="${BASH_REMATCH[1]}"
  if (( minor <= 16 )); then
    JAVA_VERSION=8
  elif (( minor == 17 )); then
    JAVA_VERSION=16
  elif (( minor <= 20 )) && [[ "$MC_VERSION" != 1.20.5* && "$MC_VERSION" != 1.20.6* ]]; then
    JAVA_VERSION=17
  fi
fi

echo "Detected Minecraft : ${MC_VERSION:-unknown}"
echo "Detected Loader    : $LOADER"
echo "Selected Java      : $JAVA_VERSION"

if [ -n "${GITHUB_OUTPUT:-}" ]; then
  {
    echo "mc_version=${MC_VERSION:-unknown}"
    echo "loader=$LOADER"
    echo "java_version=$JAVA_VERSION"
  } >> "$GITHUB_OUTPUT"
fi
