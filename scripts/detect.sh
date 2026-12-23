#!/bin/bash
set -e

echo "=== Auto detecting Fabric/Quilt/Forge project ==="

MC_VERSION=""
LOADER="unknown"
HAS_LOOM="false"

# Look for fabric.mod.json
if [ -f src/main/resources/fabric.mod.json ]; then
  echo "Found fabric.mod.json"
  LOADER="fabric"
  # Try to extract minecraft version from depends
  if command -v jq >/dev/null 2>&1; then
    MC_VERSION=$(jq -r '.depends.minecraft // empty' src/main/resources/fabric.mod.json | head -1 | tr -d '~^>=<')
  fi
fi

# Look for quilt.mod.json
if [ -f src/main/resources/quilt.mod.json ]; then
  echo "Found quilt.mod.json"
  LOADER="quilt"
fi

# Look for gradle.properties
if [ -f gradle.properties ]; then
  echo "Found gradle.properties"
  PROP_MC=$(grep -E '^minecraft_version=' gradle.properties | cut -d= -f2 | tr -d '[:space:]' || true)
  if [ -n "$PROP_MC" ]; then
    MC_VERSION="$PROP_MC"
  fi
  if grep -q 'fabric-loom\|loom' build.gradle build.gradle.kts 2>/dev/null; then
    HAS_LOOM="true"
    LOADER="fabric"
  fi
fi

# Fallback: look inside build.gradle
if [ -z "$MC_VERSION" ] && [ -f build.gradle ]; then
  MC_VERSION=$(grep -oE 'minecraft[_-]version\s*=\s*["'\'']?[0-9.]+' build.gradle | head -1 | grep -oE '[0-9.]+' || true)
fi

# Final fallback
if [ -z "$MC_VERSION" ]; then
  MC_VERSION="1.21.1"
  echo "Could not detect Minecraft version, defaulting to $MC_VERSION"
fi

echo "Detected Minecraft : $MC_VERSION"
echo "Detected Loader    : $LOADER"
echo "Has Loom           : $HAS_LOOM"

# Export for GitHub Actions
echo "mc_version=$MC_VERSION" >> $GITHUB_OUTPUT
echo "loader=$LOADER" >> $GITHUB_OUTPUT
echo "has_loom=$HAS_LOOM" >> $GITHUB_OUTPUT
