"use strict";

const crypto = require("node:crypto");
const express = require("express");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { pipeline } = require("node:stream/promises");
const { MAX_UPLOAD_BYTES, collectSource, SourceError } = require("./source");
const {
  GitHubError,
  createBuildBranch,
  deleteBuildBranch,
  dispatchBuild,
  downloadArtifact,
  exchangeOAuthCode,
  getInstallationToken,
  getUser,
  getWorkflowRun,
  getWorkspaceRepository,
} = require("./github");

const APP_ROOT = path.resolve(__dirname, "..");
const SESSION_COOKIE = "automodbuilder_session";
const STATE_COOKIE = "automodbuilder_oauth_state";
const SESSION_MAX_AGE_SECONDS = 8 * 60 * 60;
const BUILD_ACCESS_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_ACTIVE_BUILDS = 1;
const MAX_BUILDS_PER_HOUR = 3;
const buildAttempts = new Map();
let activeBuilds = 0;
const activeUsers = new Set();

function getConfig() {
  const publicOrigin = process.env.PUBLIC_ORIGIN || process.env.RENDER_EXTERNAL_URL || "";
  const clientId = process.env.GITHUB_APP_CLIENT_ID || "";
  const clientSecret = process.env.GITHUB_APP_CLIENT_SECRET || "";
  const appId = process.env.GITHUB_APP_ID || "";
  const appPrivateKey = process.env.GITHUB_APP_PRIVATE_KEY || "";
  const workspaceOwner = process.env.GITHUB_WORKSPACE_OWNER || "";
  const workspaceRepository = process.env.GITHUB_WORKSPACE_REPOSITORY || "";
  const sessionSecret = process.env.SESSION_SECRET || "";
  return {
    publicOrigin: publicOrigin.replace(/\/+$/, ""),
    clientId,
    clientSecret,
    appId,
    appPrivateKey,
    workspaceOwner,
    workspaceRepository,
    sessionSecret,
    secureCookie: process.env.NODE_ENV === "production",
  };
}

function requireConfig(config, required = ["publicOrigin", "clientId", "clientSecret", "sessionSecret"]) {
  const missing = required.filter((key) => !config[key]);
  if (missing.length) {
    const environmentNames = {
      publicOrigin: "PUBLIC_ORIGIN",
      clientId: "GITHUB_APP_CLIENT_ID",
      clientSecret: "GITHUB_APP_CLIENT_SECRET",
      appId: "GITHUB_APP_ID",
      appPrivateKey: "GITHUB_APP_PRIVATE_KEY",
      workspaceOwner: "GITHUB_WORKSPACE_OWNER",
      workspaceRepository: "GITHUB_WORKSPACE_REPOSITORY",
      sessionSecret: "SESSION_SECRET",
    };
    throw new HttpError(
      503,
      `The service is not configured yet. Missing environment settings: ${missing.map((key) => environmentNames[key] || key).join(", ")}.`,
    );
  }
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

function getCookie(request, name) {
  const header = request.headers.cookie || "";
  for (const pair of header.split(";")) {
    const separator = pair.indexOf("=");
    if (separator < 0) continue;
    if (pair.slice(0, separator).trim() === name) {
      return pair.slice(separator + 1).trim();
    }
  }
  return null;
}

function cookieOptions(config, maxAge) {
  return [
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    ...(config.secureCookie ? ["Secure"] : []),
    `Max-Age=${maxAge}`,
  ].join("; ");
}

function sessionKey(secret) {
  return crypto.createHash("sha256").update(secret).digest();
}

function encryptSession(payload, secret) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", sessionKey(secret), iv);
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(payload), "utf8"),
    cipher.final(),
  ]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64url");
}

function decryptSession(value, secret) {
  if (!value) return null;
  try {
    const encrypted = Buffer.from(value, "base64url");
    if (encrypted.length < 29) return null;
    const iv = encrypted.subarray(0, 12);
    const tag = encrypted.subarray(12, 28);
    const decipher = crypto.createDecipheriv("aes-256-gcm", sessionKey(secret), iv);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([
      decipher.update(encrypted.subarray(28)),
      decipher.final(),
    ]).toString("utf8");
    const payload = JSON.parse(plaintext);
    if (payload.expiresAt <= Date.now() || !payload.login) return null;
    return payload;
  } catch {
    return null;
  }
}

function getSession(request, config) {
  return decryptSession(getCookie(request, SESSION_COOKIE), config.sessionSecret);
}

function requireSession(config) {
  return (request, _response, next) => {
    const session = getSession(request, config);
    if (!session) {
      next(new HttpError(401, "Connect your GitHub account to continue."));
      return;
    }
    request.session = session;
    next();
  };
}

function createBuildAccessToken(login, buildId, secret, now = Date.now()) {
  const payload = Buffer.from(JSON.stringify({
    login: login.toLowerCase(),
    buildId,
    expiresAt: now + BUILD_ACCESS_MAX_AGE_MS,
  })).toString("base64url");
  const signature = crypto.createHmac("sha256", sessionKey(secret))
    .update(`build-access:${payload}`)
    .digest("base64url");
  return `${payload}.${signature}`;
}

function verifyBuildAccessToken(value, login, buildId, secret, now = Date.now()) {
  if (typeof value !== "string" || value.length > 2048) return false;
  const [payload, signature, extra] = value.split(".");
  if (!payload || !signature || extra !== undefined) return false;
  const expected = crypto.createHmac("sha256", sessionKey(secret))
    .update(`build-access:${payload}`)
    .digest();
  let actual;
  try {
    actual = Buffer.from(signature, "base64url");
  } catch {
    return false;
  }
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return false;
  try {
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return claims.login === login.toLowerCase()
      && claims.buildId === buildId
      && Number.isFinite(claims.expiresAt)
      && claims.expiresAt > now;
  } catch {
    return false;
  }
}

function requireBuildAccess(config) {
  return (request, _response, next) => {
    const token = request.get("x-build-access");
    if (!verifyBuildAccessToken(
      token,
      request.session.login,
      request.params.buildId,
      config.sessionSecret,
    )) {
      next(new HttpError(404, "This build was not found or you do not have access to it."));
      return;
    }
    next();
  };
}

function requireSameOrigin(config) {
  return (request, _response, next) => {
    const origin = request.get("origin");
    if (!origin || origin !== config.publicOrigin) {
      next(new HttpError(403, "This request did not come from the Auto Mod Builder website."));
      return;
    }
    next();
  };
}

const uploadStorage = {
  _handleFile(request, file, callback) {
    const destination = path.join(request.uploadDirectory, crypto.randomUUID());
    const output = fs.createWriteStream(destination, { flags: "wx" });
    let fileSize = 0;
    let called = false;
    const finish = (error, info) => {
      if (called) return;
      called = true;
      callback(error, info);
    };

    file.stream.on("data", (chunk) => {
      fileSize += chunk.length;
      request.uploadBytes = (request.uploadBytes || 0) + chunk.length;
      if (request.uploadBytes > MAX_UPLOAD_BYTES) {
        const error = new SourceError("The upload is larger than the 25 MB limit.", 413);
        file.stream.unpipe(output);
        output.destroy();
        file.stream.resume();
        finish(error);
      }
    });
    output.on("error", (error) => finish(error));
    output.on("finish", () => finish(null, { path: destination, size: fileSize }));
    file.stream.pipe(output);
  },

  _removeFile(_request, file, callback) {
    fsp.unlink(file.path).then(() => callback(null), (error) => {
      if (error.code === "ENOENT") callback(null);
      else callback(error);
    });
  },
};

const upload = require("multer")({
  storage: uploadStorage,
  preservePath: true,
  limits: {
    fileSize: MAX_UPLOAD_BYTES,
    files: 1000,
    fields: 2,
    fieldSize: 512,
    parts: 1001,
  },
}).array("files", 1000);

function prepareUploadDirectory(request, _response, next) {
  fsp.mkdtemp(path.join(os.tmpdir(), "automod-upload-")).then((directory) => {
    request.uploadDirectory = directory;
    request.uploadBytes = 0;
    next();
  }, next);
}

function parseUpload(request, response, next) {
  const contentLength = Number(request.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > MAX_UPLOAD_BYTES + 1024 * 1024) {
    next(new SourceError("The upload is larger than the 25 MB limit.", 413));
    return;
  }
  upload(request, response, next);
}

async function removeUploadFiles(request) {
  if (!request.uploadDirectory) return;
  await fsp.rm(request.uploadDirectory, { recursive: true, force: true });
}

function buildRateLimit(login) {
  const now = Date.now();
  const previous = buildAttempts.get(login) || [];
  const recent = previous.filter((timestamp) => now - timestamp < 60 * 60 * 1000);
  if (recent.length >= MAX_BUILDS_PER_HOUR) {
    throw new HttpError(429, "You have reached the limit of three builds per hour. Please try again later.");
  }
  if (activeUsers.has(login)) {
    throw new HttpError(429, "A build upload is already being prepared for your account.");
  }
  if (activeBuilds >= MAX_ACTIVE_BUILDS) {
    throw new HttpError(503, "The build service is busy. Please try again in a minute.");
  }
  recent.push(now);
  buildAttempts.set(login, recent);
  activeBuilds += 1;
  activeUsers.add(login);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeBuilds -= 1;
    activeUsers.delete(login);
  };
}

function reserveBuildSlot(request, _response, next) {
  try {
    request.releaseBuildSlot = buildRateLimit(request.session.login);
    next();
  } catch (error) {
    next(error);
  }
}

function isBuildId(value) {
  return /^[a-f0-9]{32}$/i.test(value);
}

async function getConfiguredWorkspace(config) {
  requireConfig(config, [
    "appId",
    "appPrivateKey",
    "workspaceOwner",
    "workspaceRepository",
    "sessionSecret",
  ]);
  let token;
  try {
    token = await getInstallationToken(config);
    const repository = await getWorkspaceRepository(
      token,
      config.workspaceOwner,
      config.workspaceRepository,
    );
    if (!repository) return null;
    return { token, repository };
  } catch (error) {
    if (error instanceof GitHubError && error.status === 404) return null;
    throw error;
  }
}

function createApp() {
  const config = getConfig();
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1);
  app.use((request, response, next) => {
    response.set({
      "Cache-Control": "no-store",
      "Referrer-Policy": "strict-origin-when-cross-origin",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
      "Content-Security-Policy": "default-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'",
    });
    next();
  });

  app.get("/api/health", (_request, response) => response.json({ status: "ok" }));
  app.get("/api/auth/start", (_request, response, next) => {
    try {
      requireConfig(config);
      const state = crypto.randomBytes(32).toString("base64url");
      response.append(
        "Set-Cookie",
        `${STATE_COOKIE}=${encodeURIComponent(state)}; ${cookieOptions(config, 600)}`,
      );
      const authorize = new URL("https://github.com/login/oauth/authorize");
      authorize.searchParams.set("client_id", config.clientId);
      authorize.searchParams.set("redirect_uri", `${config.publicOrigin}/api/auth/callback`);
      authorize.searchParams.set("state", state);
      authorize.searchParams.set("allow_signup", "false");
      response.redirect(authorize.toString());
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/auth/callback", async (request, response, next) => {
    try {
      const state = getCookie(request, STATE_COOKIE);
      response.append("Set-Cookie", `${STATE_COOKIE}=; ${cookieOptions(config, 0)}`);
      if (!state || !request.query.state || state !== request.query.state) {
        throw new HttpError(400, "GitHub authorization could not be verified. Please try again.");
      }
      if (request.query.error) {
        response.redirect("/?github=cancelled");
        return;
      }
      if (typeof request.query.code !== "string") {
        throw new HttpError(400, "GitHub did not return an authorization code.");
      }
      requireConfig(config);
      const token = await exchangeOAuthCode(request.query.code, config);
      const user = await getUser(token);
      const sessionValue = encryptSession({
        login: user.login,
        expiresAt: Date.now() + SESSION_MAX_AGE_SECONDS * 1000,
      }, config.sessionSecret);
      response.append(
        "Set-Cookie",
        `${SESSION_COOKIE}=${encodeURIComponent(sessionValue)}; ${cookieOptions(config, SESSION_MAX_AGE_SECONDS)}`,
      );
      response.redirect("/");
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/me", requireSession(config), (request, response) => {
    response.json({ login: request.session.login });
  });

  app.post("/api/auth/logout", requireSameOrigin(config), (request, response) => {
    response.append("Set-Cookie", `${SESSION_COOKIE}=; ${cookieOptions(config, 0)}`);
    response.status(204).end();
  });

  app.get("/api/workspace", requireSession(config), async (_request, response, next) => {
    try {
      const workspace = await getConfiguredWorkspace(config);
      response.json({
        ready: Boolean(workspace),
        label: "Private GitHub Actions workspace",
      });
    } catch (error) {
      next(error);
    }
  });

  app.post(
    "/api/builds",
    requireSameOrigin(config),
    requireSession(config),
    reserveBuildSlot,
    prepareUploadDirectory,
    parseUpload,
    async (request, response, next) => {
      let releaseBuildSlot;
      try {
        releaseBuildSlot = request.releaseBuildSlot;
        if (request.body?.sourceConsent !== "yes") {
          throw new HttpError(400, "Confirm that the service owner can access your source while it builds.");
        }
        if (!request.files?.length) {
          throw new SourceError("Choose a ZIP file or a folder of mod source files to upload.");
        }
        const project = await collectSource(request.files, request.body?.uploadKind);
        const workspace = await getConfiguredWorkspace(config);
        if (!workspace) {
          throw new HttpError(503, "The website's private build workspace is not available yet. Please try again later.");
        }

        const branchId = crypto.randomBytes(16).toString("hex");
        const { branch } = await createBuildBranch({
          token: workspace.token,
          owner: config.workspaceOwner,
          repository: config.workspaceRepository,
          sourceFiles: project.files,
          branchId,
        });
        try {
          await dispatchBuild(
            workspace.token,
            config.workspaceOwner,
            config.workspaceRepository,
            workspace.repository.defaultBranch,
            branchId,
            branch,
          );
        } catch (error) {
          await deleteBuildBranch(
            workspace.token,
            config.workspaceOwner,
            config.workspaceRepository,
            branch,
          );
          if (error instanceof GitHubError && [404, 422].includes(error.status)) {
            throw new HttpError(
              409,
              "The private build workspace needs the Build Minecraft Mod workflow on its default branch, with GitHub Actions enabled.",
            );
          }
          throw error;
        }
        response.status(202).json({
          buildId: branchId,
          accessToken: createBuildAccessToken(
            request.session.login,
            branchId,
            config.sessionSecret,
          ),
          startedBy: request.session.login,
          submittedAt: new Date().toISOString(),
          project: {
            loader: project.loader,
            minecraftVersion: project.minecraftVersion,
            javaVersion: project.javaVersion,
            fileCount: project.files.length,
            sizeInBytes: project.totalBytes,
          },
        });
      } catch (error) {
        next(error);
      } finally {
        await removeUploadFiles(request).catch((error) => {
          console.error("Could not remove temporary upload files:", error.message);
        });
        if (releaseBuildSlot) releaseBuildSlot();
      }
    },
  );

  app.get(
    "/api/builds/:buildId",
    requireSession(config),
    requireBuildAccess(config),
    async (request, response, next) => {
      try {
        const { buildId } = request.params;
        if (!isBuildId(buildId)) throw new HttpError(400, "The build identifier is invalid.");
        const workspace = await getConfiguredWorkspace(config);
        if (!workspace) {
          throw new HttpError(503, "The website's private build workspace is not available yet.");
        }
        const result = await getWorkflowRun(
          workspace.token,
          config.workspaceOwner,
          config.workspaceRepository,
          buildId,
          workspace.repository.defaultBranch,
        );
        response.json(result);
      } catch (error) {
        next(error);
      }
    },
  );

  app.post(
    "/api/builds/:buildId/cleanup",
    requireSameOrigin(config),
    requireSession(config),
    requireBuildAccess(config),
    async (request, response, next) => {
      try {
        const { buildId } = request.params;
        if (!isBuildId(buildId)) throw new HttpError(400, "The build identifier is invalid.");
        const workspace = await getConfiguredWorkspace(config);
        if (!workspace) {
          throw new HttpError(503, "The website's private build workspace is not available yet.");
        }
        const result = await getWorkflowRun(
          workspace.token,
          config.workspaceOwner,
          config.workspaceRepository,
          buildId,
          workspace.repository.defaultBranch,
        );
        if (result.status !== "completed") {
          throw new HttpError(409, "The temporary source branch cannot be removed before the build finishes.");
        }
        const removed = await deleteBuildBranch(
          workspace.token,
          config.workspaceOwner,
          config.workspaceRepository,
          `automodbuilder/build-${buildId}`,
        );
        response.json({ removed });
      } catch (error) {
        next(error);
      }
    },
  );

  app.get(
    "/api/builds/:buildId/artifacts/:artifactId",
    requireSession(config),
    requireBuildAccess(config),
    async (request, response, next) => {
      try {
        const { buildId, artifactId } = request.params;
        if (!isBuildId(buildId) || !/^\d+$/.test(artifactId)) {
          throw new HttpError(400, "The artifact identifier is invalid.");
        }
        const workspace = await getConfiguredWorkspace(config);
        if (!workspace) {
          throw new HttpError(503, "The website's private build workspace is not available yet.");
        }
        const result = await getWorkflowRun(
          workspace.token,
          config.workspaceOwner,
          config.workspaceRepository,
          buildId,
          workspace.repository.defaultBranch,
        );
        if (result.conclusion !== "success") {
          throw new HttpError(409, "This build does not have a downloadable successful artifact.");
        }
        const artifact = result.artifacts.find((item) => String(item.id) === artifactId);
        if (!artifact) throw new HttpError(404, "This artifact has expired or is no longer available.");
        const downloaded = await downloadArtifact(
          workspace.token,
          config.workspaceOwner,
          config.workspaceRepository,
          artifactId,
        );
        response.set({
          "Content-Type": "application/zip",
          "Content-Disposition": `attachment; filename="${artifact.name.replace(/[^a-zA-Z0-9._-]/g, "_")}.zip"`,
        });
        await pipeline(downloaded.body, response);
      } catch (error) {
        if (!response.headersSent) next(error);
        else response.destroy(error);
      }
    },
  );

  app.get("/", (_request, response) => {
    response.setHeader("Cache-Control", "no-cache");
    response.sendFile(path.join(APP_ROOT, "builder.html"));
  });
  app.get("/app.js", (_request, response) => response.sendFile(path.join(APP_ROOT, "app.js")));
  app.get("/README.md", (_request, response) => {
    response.type("text/markdown").sendFile(path.join(APP_ROOT, "README.md"));
  });

  app.use((request, _response, next) => {
    next(new HttpError(404, "Page not found."));
  });

  app.use((error, request, response, _next) => {
    if (request.releaseBuildSlot) request.releaseBuildSlot();
    if (request.uploadDirectory) {
      removeUploadFiles(request).catch((cleanupError) => {
        console.error("Could not remove temporary upload files:", cleanupError.message);
      });
    }
    const status = error instanceof GitHubError
      ? (error.status === 401 ? 401 : error.status === 403 ? 403 : 502)
      : error.code === "LIMIT_FILE_SIZE"
        ? 413
        : error.name === "MulterError"
          ? 400
          : Number.isInteger(error.status)
            ? error.status
            : 500;
    if (status >= 500) console.error("Request failed:", error.message);
    const message = status === 500
      ? "The request could not be completed. Check the service logs or try again."
      : error.message;
    if (request.path.startsWith("/api/")) {
      response.status(status).json({ error: message });
    } else {
      response.status(status).type("text").send(message);
    }
  });

  return app;
}

if (require.main === module) {
  const app = createApp();
  const port = Number(process.env.PORT || 3000);
  http.createServer(app).listen(port, "0.0.0.0", () => {
    console.log(`Auto Mod Builder listening on port ${port}.`);
  });
}

module.exports = {
  createApp,
  createBuildAccessToken,
  decryptSession,
  encryptSession,
  verifyBuildAccessToken,
};
