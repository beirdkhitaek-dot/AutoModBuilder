"use strict";

const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const API_ROOT = "https://api.github.com";
const installationTokens = new Map();

class GitHubError extends Error {
  constructor(message, status, details) {
    super(message);
    this.name = "GitHubError";
    this.status = status;
    this.details = details;
  }
}

function calculateProgress(conclusion, steps) {
  const completedSteps = steps.filter((step) => step.status === "completed" || step.conclusion).length;
  const totalSteps = steps.length;
  const progress = conclusion === "success"
    ? 100
    : totalSteps > 0
      ? Math.min(99, Math.floor((completedSteps / totalSteps) * 100))
      : 0;
  return {
    progress,
    completedSteps,
    totalSteps,
  };
}

function createAppJwt(appId, privateKey, now = Date.now()) {
  const encodedHeader = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const nowSeconds = Math.floor(now / 1000);
  const encodedPayload = Buffer.from(JSON.stringify({
    iat: nowSeconds - 60,
    exp: nowSeconds + 9 * 60,
    iss: appId,
  })).toString("base64url");
  const unsignedToken = `${encodedHeader}.${encodedPayload}`;
  const key = privateKey.replace(/\\n/g, "\n");
  const signature = crypto.sign("RSA-SHA256", Buffer.from(unsignedToken), key).toString("base64url");
  return `${unsignedToken}.${signature}`;
}

async function githubRequest(token, endpoint, options = {}) {
  const response = await fetch(`${API_ROOT}${endpoint}`, {
    ...options,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2026-03-10",
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...options.headers,
    },
  });

  if (response.status === 204) return null;
  const text = await response.text();
  let payload = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = { message: text };
    }
  }
  if (!response.ok) {
    throw new GitHubError(
      payload?.message || `GitHub returned HTTP ${response.status}.`,
      response.status,
      payload,
    );
  }
  return payload;
}

async function getInstallationToken(config) {
  const privateKey = config.appPrivateKey;
  const cacheKey = crypto.createHash("sha256")
    .update(`${config.appId}\0${config.workspaceOwner}\0${config.workspaceRepository}\0${privateKey}`)
    .digest("hex");
  const cached = installationTokens.get(cacheKey);
  if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token;

  const jwt = createAppJwt(config.appId, privateKey);
  const encodedOwner = encodeURIComponent(config.workspaceOwner);
  const encodedRepository = encodeURIComponent(config.workspaceRepository);
  const installation = await githubRequest(
    jwt,
    `/repos/${encodedOwner}/${encodedRepository}/installation`,
  );
  if (!Number.isSafeInteger(installation?.id)) {
    throw new Error("GitHub did not return a valid App installation.");
  }
  const access = await githubRequest(
    jwt,
    `/app/installations/${installation.id}/access_tokens`,
    {
      method: "POST",
      body: JSON.stringify({ repositories: [config.workspaceRepository] }),
    },
  );
  const expiresAt = new Date(access.expires_at).getTime();
  if (!access.token || !Number.isFinite(expiresAt) || expiresAt <= Date.now() + 60_000) {
    throw new Error("GitHub did not return a valid installation token.");
  }
  installationTokens.set(cacheKey, { token: access.token, expiresAt });
  return access.token;
}

async function exchangeOAuthCode(code, config) {
  const response = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      client_id: config.clientId,
      client_secret: config.clientSecret,
      code,
      redirect_uri: `${config.publicOrigin}/api/auth/callback`,
    }),
  });
  const payload = await response.json();
  if (!response.ok || payload.error || !payload.access_token) {
    throw new GitHubError(
      payload.error_description || payload.error || "GitHub authorization could not be completed.",
      response.status || 502,
    );
  }
  return payload.access_token;
}

function runGit(workingDirectory, args, token) {
  return new Promise((resolve, reject) => {
    const authHeader = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
    const childEnv = {
      PATH: process.env.PATH || "/usr/bin:/bin",
      LANG: process.env.LANG || "C.UTF-8",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.extraheader",
      GIT_CONFIG_VALUE_0: authHeader,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: path.join(workingDirectory, ".gitconfig"),
      GIT_TERMINAL_PROMPT: "0",
      HOME: workingDirectory,
      XDG_CONFIG_HOME: workingDirectory,
    };
    const child = spawn("git", args, {
      cwd: workingDirectory,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      stdout += chunk;
      if (stdout.length > 64 * 1024) stdout = stdout.slice(-64 * 1024);
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      stderr += chunk;
      if (stderr.length > 64 * 1024) stderr = stderr.slice(-64 * 1024);
    });
    const timeout = setTimeout(() => child.kill("SIGKILL"), 180_000);
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(new Error(`Could not start Git: ${error.message}`));
    });
    child.once("close", (code) => {
      clearTimeout(timeout);
      if (code !== 0) {
        const message = stderr.split("\n").filter(Boolean).slice(-5).join("\n");
        reject(new Error(message || `Git ${args[0]} failed with exit code ${code}.`));
      } else {
        resolve(stdout.trim());
      }
    });
  });
}

async function createBuildBranch({ token, owner, repository, sourceFiles, branchId }) {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "auto-mod-builder-"));
  const branch = `automodbuilder/build-${branchId}`;

  try {
    await runGit(workspace, ["init", "--quiet"], token);
    await runGit(workspace, ["checkout", "--quiet", "--orphan", branch], token);
    await runGit(workspace, ["config", "user.name", "Auto Mod Builder"], token);
    await runGit(workspace, ["config", "user.email", "auto-mod-builder@users.noreply.github.com"], token);

    for (const [filePath, fileContents] of sourceFiles.map((file) => [file.path, file.contents])) {
      const destination = path.resolve(workspace, filePath);
      if (!destination.startsWith(`${workspace}${path.sep}`)) {
        throw new Error("An unsafe path was encountered while preparing the build.");
      }
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await fs.writeFile(destination, fileContents, { flag: "wx" });
    }

    const wrapper = path.join(workspace, "gradlew");
    try {
      await fs.chmod(wrapper, 0o755);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }

    await runGit(workspace, ["add", "--all", "--force"], token);
    await runGit(workspace, ["commit", "--quiet", "--no-gpg-sign", "-m", "Build uploaded mod source"], token);
    const sha = await runGit(workspace, ["rev-parse", "HEAD"], token);
    const remote = `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}.git`;
    await runGit(workspace, ["remote", "add", "origin", remote], token);
    await runGit(workspace, ["push", "--quiet", "origin", `HEAD:refs/heads/${branch}`], token);
    return { branch, sha };
  } finally {
    await fs.rm(workspace, { recursive: true, force: true });
  }
}

async function getWorkspaceRepository(token, owner, repositoryName) {
  try {
    const repository = await githubRequest(
      token,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repositoryName)}`,
    );
    if (
      repository?.owner?.login?.toLowerCase() !== owner.toLowerCase()
      || repository.private !== true
      || !repository.default_branch
    ) {
      return null;
    }
    return {
      fullName: repository.full_name,
      defaultBranch: repository.default_branch,
    };
  } catch (error) {
    if (error instanceof GitHubError && error.status === 404) return null;
    throw error;
  }
}

async function dispatchBuild(token, owner, repository, defaultBranch, buildId, sourceBranch) {
  return githubRequest(
    token,
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/actions/workflows/build.yml/dispatches`,
    {
      method: "POST",
      body: JSON.stringify({
        ref: defaultBranch,
        inputs: {
          build_id: buildId,
          source_branch: sourceBranch,
        },
      }),
    },
  );
}

async function getWorkflowRun(token, owner, repository, buildId, defaultBranch) {
  const search = await githubRequest(
    token,
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/actions/workflows/build.yml/runs?event=workflow_dispatch&branch=${encodeURIComponent(defaultBranch)}&per_page=100`,
  );
  const expectedTitle = `Auto Mod Build ${buildId}`;
  const run = search.workflow_runs.find((candidate) =>
    candidate.display_title === expectedTitle || candidate.name === expectedTitle,
  );
  if (!run) {
    return {
      run: null,
      status: "queued",
      conclusion: null,
      progress: 0,
      completedSteps: 0,
      totalSteps: 0,
      steps: [],
      artifacts: [],
      elapsedSeconds: 0,
      startedAt: null,
    };
  }

  const [jobs, artifactResult] = await Promise.all([
    githubRequest(
      token,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/actions/runs/${run.id}/jobs?per_page=100`,
    ),
    githubRequest(
      token,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/actions/runs/${run.id}/artifacts?per_page=100`,
    ),
  ]);
  const steps = jobs.jobs.flatMap((job) =>
    (job.steps || []).map((step) => ({
      name: step.name,
      status: step.status,
      conclusion: step.conclusion,
    })),
  );
  const { progress, completedSteps, totalSteps } = calculateProgress(
    run.conclusion,
    steps,
  );
  const startedAt = run.run_started_at || null;
  const endedAt = run.status === "completed" ? run.updated_at : new Date().toISOString();
  const elapsedSeconds = startedAt
    ? Math.max(0, Math.floor((new Date(endedAt).getTime() - new Date(startedAt).getTime()) / 1000))
    : 0;
  const artifacts = artifactResult.artifacts
    .filter((artifact) => !artifact.expired)
    .map((artifact) => ({
      id: artifact.id,
      name: artifact.name,
      sizeInBytes: artifact.size_in_bytes,
      expiresAt: artifact.expires_at,
    }));

  return {
    run: run.id,
    status: run.status,
    conclusion: run.conclusion,
    progress,
    completedSteps,
    totalSteps,
    steps,
    artifacts,
    elapsedSeconds,
    startedAt,
  };
}

async function deleteBuildBranch(token, owner, repository, branch) {
  if (!branch?.startsWith("automodbuilder/build-")) return false;
  const ref = `heads/${branch}`;
  const encodedRef = ref.split("/").map(encodeURIComponent).join("/");
  try {
    await githubRequest(
      token,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/git/refs/${encodedRef}`,
      { method: "DELETE" },
    );
    return true;
  } catch (error) {
    if (error instanceof GitHubError && error.status === 404) return true;
    console.error("Could not remove completed build branch:", error.message);
    return false;
  }
}

async function downloadArtifact(token, owner, repository, artifactId) {
  const response = await fetch(
    `${API_ROOT}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/actions/artifacts/${encodeURIComponent(artifactId)}/zip`,
    {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2026-03-10",
      },
      redirect: "follow",
    },
  );
  if (!response.ok || !response.body) {
    const message = await response.text();
    throw new GitHubError(message || "GitHub could not provide this build artifact.", response.status);
  }
  return response;
}

module.exports = {
  GitHubError,
  calculateProgress,
  createBuildBranch,
  createAppJwt,
  deleteBuildBranch,
  dispatchBuild,
  downloadArtifact,
  exchangeOAuthCode,
  getInstallationToken,
  getUser: (token) => githubRequest(token, "/user"),
  getWorkflowRun,
  getWorkspaceRepository,
};
