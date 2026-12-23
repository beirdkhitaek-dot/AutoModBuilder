"use strict";

const fs = require("node:fs");
const path = require("node:path");
const yauzl = require("yauzl");

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const MAX_PROJECT_BYTES = 100 * 1024 * 1024;
const MAX_PROJECT_FILES = 1000;

class SourceError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = "SourceError";
    this.status = status;
  }
}

function safeRelativePath(value) {
  if (typeof value !== "string" || value.includes("\0")) {
    throw new SourceError("The upload contains an invalid file path.");
  }

  const normalized = value.replaceAll("\\", "/");
  if (normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) {
    throw new SourceError("Absolute paths are not allowed in uploaded source files.");
  }

  const parts = normalized.split("/").filter((part) => part && part !== ".");
  if (parts.length === 0 || parts.some((part) => part === ".." || part.includes(":"))) {
    throw new SourceError("The upload contains an unsafe file path.");
  }
  if (parts.some((part) => part.toLowerCase() === ".git")) {
    throw new SourceError("Git metadata cannot be included in an upload.");
  }

  return parts.join("/");
}

function readZip(filePath) {
  return new Promise((resolve, reject) => {
    let zip;
    let settled = false;
    let totalBytes = 0;
    const files = [];
    const seen = new Set();

    const fail = (error) => {
      if (settled) return;
      settled = true;
      if (zip) zip.close();
      reject(error);
    };

    yauzl.open(
      filePath,
      {
        lazyEntries: true,
        autoClose: true,
        validateEntrySizes: true,
        strictFileNames: true,
      },
      (error, openedZip) => {
        if (error) {
          fail(new SourceError(`Could not read the ZIP file: ${error.message}`));
          return;
        }

        zip = openedZip;
        zip.on("error", (zipError) => fail(new SourceError(`Could not read the ZIP file: ${zipError.message}`)));
        zip.on("end", () => {
          if (!settled) {
            settled = true;
            resolve(files);
          }
        });

        zip.on("entry", (entry) => {
          if (settled) return;
          try {
            const name = entry.fileName.replace(/\/+$/, "");
            if (!name) {
              zip.readEntry();
              return;
            }

            const relativePath = safeRelativePath(name);
            const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
            if (mode === 0o120000) {
              throw new SourceError("Symbolic links are not allowed in uploaded ZIP files.");
            }
            if (entry.generalPurposeBitFlag & 1) {
              throw new SourceError("Password-protected ZIP files are not supported.");
            }
            if (entry.fileName.endsWith("/")) {
              zip.readEntry();
              return;
            }
            if (seen.has(relativePath.toLowerCase())) {
              throw new SourceError(`The ZIP contains duplicate file paths: ${relativePath}`);
            }
            if (files.length >= MAX_PROJECT_FILES) {
              throw new SourceError(`Uploads may contain at most ${MAX_PROJECT_FILES} files.`, 413);
            }

            totalBytes += entry.uncompressedSize;
            if (totalBytes > MAX_PROJECT_BYTES) {
              throw new SourceError("The uncompressed project is larger than the 100 MB limit.", 413);
            }
            if (entry.uncompressedSize > 0 && entry.compressedSize === 0) {
              throw new SourceError("The ZIP contains an invalid compressed file.");
            }
            if (entry.compressedSize > 0 && entry.uncompressedSize / entry.compressedSize > 1000) {
              throw new SourceError("The ZIP contains an unusually compressed file and was rejected.");
            }

            seen.add(relativePath.toLowerCase());
            zip.openReadStream(entry, (streamError, stream) => {
              if (streamError) {
                fail(new SourceError(`Could not read ${relativePath} from the ZIP file.`));
                return;
              }

              const chunks = [];
              let fileBytes = 0;
              stream.on("data", (chunk) => {
                fileBytes += chunk.length;
                if (fileBytes > entry.uncompressedSize || fileBytes > MAX_PROJECT_BYTES) {
                  stream.destroy(new SourceError("The ZIP contains an invalid or oversized file.", 413));
                  return;
                }
                chunks.push(chunk);
              });
              stream.on("error", (readError) => fail(
                readError instanceof SourceError
                  ? readError
                  : new SourceError(`Could not read ${relativePath} from the ZIP file.`),
              ));
              stream.on("end", () => {
                if (settled) return;
                files.push({ path: relativePath, contents: Buffer.concat(chunks) });
                zip.readEntry();
              });
            });
          } catch (entryError) {
            fail(entryError);
          }
        });

        zip.readEntry();
      },
    );
  });
}

function normalizeProjectRoot(files) {
  if (files.length === 0) {
    throw new SourceError("The upload is empty.");
  }

  const seenPaths = new Set();
  let normalized = files.map((file) => {
    const filePath = safeRelativePath(file.path);
    if (seenPaths.has(filePath.toLowerCase())) {
      throw new SourceError(`The upload contains duplicate file paths: ${filePath}`);
    }
    seenPaths.add(filePath.toLowerCase());
    return { path: filePath, contents: file.contents };
  });
  const rootBuildFile = normalized.some((file) => /^(build\.gradle(\.kts)?|settings\.gradle(\.kts)?)$/i.test(file.path));
  if (!rootBuildFile) {
    const firstSegments = normalized.map((file) => file.path.split("/")[0]);
    if (new Set(firstSegments).size === 1 && normalized.every((file) => file.path.includes("/"))) {
      const wrapper = `${firstSegments[0]}/`;
      normalized = normalized.map((file) => ({ ...file, path: file.path.slice(wrapper.length) }));
    }
  }

  const buildFiles = normalized
    .map((file) => file.path)
    .filter((name) => /(^|\/)build\.gradle(\.kts)?$/i.test(name));
  const settingsFiles = normalized
    .map((file) => file.path)
    .filter((name) => /(^|\/)settings\.gradle(\.kts)?$/i.test(name));
  if (buildFiles.length === 0) {
    throw new SourceError(
      "No Gradle build file was found. Upload a Minecraft mod source project containing build.gradle or build.gradle.kts.",
    );
  }

  let projectRoot = "";
  if (!buildFiles.some((file) => !file.includes("/"))) {
    const candidates = [...buildFiles, ...settingsFiles]
      .map((file) => path.posix.dirname(file))
      .filter((directory) => directory !== ".");
    if (settingsFiles.some((file) => !file.includes("/"))) {
      projectRoot = "";
    } else {
      const shallowestDepth = Math.min(...candidates.map((directory) => directory.split("/").length));
      const shallowest = [...new Set(candidates.filter(
        (directory) => directory.split("/").length === shallowestDepth,
      ))];
      if (shallowest.length !== 1) {
        throw new SourceError("The ZIP has multiple Gradle projects. Upload one mod project at a time.");
      }
      projectRoot = shallowest[0];
    }
  }

  if (projectRoot) {
    const prefix = `${projectRoot}/`;
    normalized = normalized
      .filter((file) => file.path.startsWith(prefix))
      .map((file) => ({ ...file, path: file.path.slice(prefix.length) }));
  }

  if (!normalized.some((file) => /^(build\.gradle(\.kts)?|settings\.gradle(\.kts)?)$/i.test(file.path))) {
    throw new SourceError("Could not identify the root of the Gradle mod project.");
  }
  return normalized;
}

function detectProject(files) {
  const byPath = new Map(files.map((file) => [file.path.toLowerCase(), file.contents]));
  const paths = [...byPath.keys()];
  let loader = "unknown";
  if (paths.includes("src/main/resources/quilt.mod.json")) loader = "Quilt";
  else if (paths.includes("src/main/resources/fabric.mod.json")) loader = "Fabric";
  else if (paths.includes("src/main/resources/meta-inf/neoforge.mods.toml")) loader = "NeoForge";
  else if (paths.includes("src/main/resources/meta-inf/mods.toml")) loader = "Forge";

  let minecraftVersion = "unknown";
  const properties = byPath.get("gradle.properties");
  if (properties) {
    const match = properties.toString("utf8").match(/^\s*minecraft_version\s*=\s*([^\s#]+)/m);
    if (match) minecraftVersion = (match[1].match(/\d+(?:\.\d+)+/) || [])[0] || "unknown";
  }
  if (minecraftVersion === "unknown" && loader === "Fabric") {
    try {
      const metadata = JSON.parse(byPath.get("src/main/resources/fabric.mod.json").toString("utf8"));
      const version = metadata.depends?.minecraft;
      if (typeof version === "string") {
        minecraftVersion = (version.match(/\d+(?:\.\d+)+/) || [])[0] || "unknown";
      }
    } catch {
      // The workflow will report malformed mod metadata during the actual build.
    }
  }

  let javaVersion = 21;
  const minor = minecraftVersion.match(/^1\.(\d+)/);
  if (minor) {
    const value = Number(minor[1]);
    if (value <= 16) javaVersion = 8;
    else if (value === 17) javaVersion = 16;
    else if (value <= 20 && !/^1\.20\.[56]/.test(minecraftVersion)) javaVersion = 17;
  }
  return { loader, minecraftVersion, javaVersion };
}

async function collectSource(files, uploadKind) {
  if (!["zip", "folder"].includes(uploadKind)) {
    throw new SourceError("Choose either a ZIP file or a source folder.");
  }
  const zipFiles = files.filter((file) => /\.zip$/i.test(file.originalname));
  let projectFiles;
  if (uploadKind === "zip") {
    if (files.length !== 1 || zipFiles.length !== 1) {
      throw new SourceError("Choose exactly one ZIP file.");
    }
    projectFiles = await readZip(zipFiles[0].path);
  } else if (uploadKind === "folder") {
    projectFiles = files.map((file) => ({
      path: safeRelativePath(file.originalname),
      contents: fs.readFileSync(file.path),
    }));
  }

  if (projectFiles.length > MAX_PROJECT_FILES) {
    throw new SourceError(`Uploads may contain at most ${MAX_PROJECT_FILES} files.`, 413);
  }
  const totalBytes = projectFiles.reduce((sum, file) => sum + file.contents.length, 0);
  if (totalBytes > MAX_PROJECT_BYTES) {
    throw new SourceError("The uncompressed project is larger than the 100 MB limit.", 413);
  }

  projectFiles = normalizeProjectRoot(projectFiles);
  return {
    files: projectFiles,
    totalBytes,
    ...detectProject(projectFiles),
  };
}

module.exports = {
  MAX_UPLOAD_BYTES,
  SourceError,
  collectSource,
  detectProject,
  normalizeProjectRoot,
  readZip,
  safeRelativePath,
};
