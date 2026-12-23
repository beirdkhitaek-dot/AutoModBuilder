"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  SourceError,
  detectProject,
  normalizeProjectRoot,
  safeRelativePath,
} = require("../source");

test("normalizes folder paths and rejects traversal and Git metadata", () => {
  assert.equal(safeRelativePath("mod\\src\\main\\Main.java"), "mod/src/main/Main.java");
  assert.throws(() => safeRelativePath("../escape.txt"), SourceError);
  assert.throws(() => safeRelativePath("C:\\private\\source.zip"), SourceError);
  assert.throws(() => safeRelativePath("project/.git/config"), SourceError);
});

test("finds a Gradle project inside a ZIP's wrapper folder", () => {
  const project = normalizeProjectRoot([
    { path: "release/build.gradle", contents: Buffer.from("plugins {}") },
    { path: "release/gradle.properties", contents: Buffer.from("minecraft_version=1.20.1") },
    { path: "release/src/main/java/Example.java", contents: Buffer.from("class Example {}") },
  ]);
  assert.deepEqual(project.map((file) => file.path), [
    "build.gradle",
    "gradle.properties",
    "src/main/java/Example.java",
  ]);
});

test("uses a root settings file to identify a multi-module Gradle project", () => {
  const project = normalizeProjectRoot([
    { path: "mod/settings.gradle", contents: Buffer.from("include 'common', 'fabric'") },
    { path: "mod/common/build.gradle", contents: Buffer.from("plugins {}") },
    { path: "mod/fabric/build.gradle", contents: Buffer.from("plugins {}") },
  ]);
  assert.deepEqual(project.map((file) => file.path), [
    "settings.gradle",
    "common/build.gradle",
    "fabric/build.gradle",
  ]);
});

test("rejects archives with multiple unrelated Gradle roots", () => {
  assert.throws(
    () => normalizeProjectRoot([
      { path: "one/build.gradle", contents: Buffer.from("") },
      { path: "two/build.gradle", contents: Buffer.from("") },
    ]),
    /multiple Gradle projects/,
  );
});

test("detects mod loader metadata and selects a compatible Java baseline", () => {
  const project = detectProject([
    { path: "build.gradle.kts", contents: Buffer.from("") },
    { path: "gradle.properties", contents: Buffer.from("minecraft_version = 1.20.1\n") },
    { path: "src/main/resources/META-INF/mods.toml", contents: Buffer.from("") },
  ]);
  assert.deepEqual(project, {
    loader: "Forge",
    minecraftVersion: "1.20.1",
    javaVersion: 17,
  });
});
