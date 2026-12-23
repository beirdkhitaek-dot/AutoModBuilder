"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const {
  createAppJwt,
  deleteBuildBranch,
  dispatchBuild,
  getInstallationToken,
  getWorkflowRun,
  getWorkspaceRepository,
} = require("../github");

test("dispatches the trusted default-branch workflow with the temporary source branch", async () => {
  const previousFetch = global.fetch;
  let request;
  global.fetch = async (url, options) => {
    request = { url: String(url), options };
    return new Response(null, { status: 204 });
  };
  try {
    await dispatchBuild(
      "test-token",
      "modder",
      "auto-mod-builder",
      "main",
      "1234abcd1234abcd1234abcd1234abcd",
      "automodbuilder/build-1234abcd1234abcd1234abcd1234abcd",
    );
    assert.match(request.url, /actions\/workflows\/build\.yml\/dispatches$/);
    assert.deepEqual(JSON.parse(request.options.body), {
      ref: "main",
      inputs: {
        build_id: "1234abcd1234abcd1234abcd1234abcd",
        source_branch: "automodbuilder/build-1234abcd1234abcd1234abcd1234abcd",
      },
    });
  } finally {
    global.fetch = previousFetch;
  }
});

test("reports live workflow steps without mutating repository state", async () => {
  const previousFetch = global.fetch;
  const requested = [];
  const buildId = "1234abcd1234abcd1234abcd1234abcd";
  global.fetch = async (url, options = {}) => {
    requested.push({ url: String(url), method: options.method || "GET" });
    const parsedUrl = new URL(String(url));
    if (parsedUrl.pathname.endsWith("/actions/workflows/build.yml/runs")) {
      return Response.json({
        workflow_runs: [{
          id: 41,
          display_title: `Auto Mod Build ${buildId}`,
          status: "in_progress",
          conclusion: null,
          created_at: new Date(Date.now() - 20_000).toISOString(),
          run_started_at: new Date(Date.now() - 10_000).toISOString(),
          updated_at: new Date().toISOString(),
          html_url: "https://github.com/modder/auto-mod-builder/actions/runs/41",
        }],
      });
    }
    if (parsedUrl.pathname.endsWith("/actions/runs/41/jobs")) {
      return Response.json({
        jobs: [{
          steps: [
            { name: "Check out source", status: "completed", conclusion: "success" },
            { name: "Build mod", status: "in_progress", conclusion: null },
            { name: "Upload mod JARs", status: "queued", conclusion: null },
          ],
        }],
      });
    }
    if (parsedUrl.pathname.endsWith("/actions/runs/41/artifacts")) {
      return Response.json({ artifacts: [] });
    }
    throw new Error(`Unexpected GitHub request: ${url}`);
  };

  try {
    const result = await getWorkflowRun("test-token", "modder", "auto-mod-builder", buildId, "main");
    assert.equal(result.progress, 33);
    assert.equal(result.completedSteps, 1);
    assert.equal(result.totalSteps, 3);
    assert.equal(result.status, "in_progress");
    assert.ok(result.elapsedSeconds >= 0);
    assert.equal(requested.some((request) => request.method === "DELETE"), false);
  } finally {
    global.fetch = previousFetch;
  }
});

test("reports completed builds without deleting branches during status reads", async () => {
  const previousFetch = global.fetch;
  const requested = [];
  const buildId = "5678abcd5678abcd5678abcd5678abcd";
  global.fetch = async (url, options = {}) => {
    requested.push({ url: String(url), method: options.method || "GET" });
    const parsedUrl = new URL(String(url));
    if (parsedUrl.pathname.endsWith("/actions/workflows/build.yml/runs")) {
      return Response.json({
        workflow_runs: [{
          id: 42,
          display_title: `Auto Mod Build ${buildId}`,
          status: "completed",
          conclusion: "success",
          created_at: new Date(Date.now() - 20_000).toISOString(),
          run_started_at: new Date(Date.now() - 10_000).toISOString(),
          updated_at: new Date().toISOString(),
          html_url: "https://github.com/modder/auto-mod-builder/actions/runs/42",
        }],
      });
    }
    if (parsedUrl.pathname.endsWith("/actions/runs/42/jobs")) {
      return Response.json({ jobs: [] });
    }
    if (parsedUrl.pathname.endsWith("/actions/runs/42/artifacts")) {
      return Response.json({
        artifacts: [{
          id: 50,
          name: "minecraft-mod-1",
          size_in_bytes: 4096,
          expires_at: "2027-01-01T00:00:00Z",
          expired: false,
        }],
      });
    }
    if (options.method === "DELETE") return new Response(null, { status: 204 });
    throw new Error(`Unexpected GitHub request: ${url}`);
  };

  try {
    const result = await getWorkflowRun("test-token", "modder", "auto-mod-builder", buildId, "main");
    assert.equal(result.progress, 100);
    assert.equal(result.conclusion, "success");
    assert.equal(result.artifacts[0].id, 50);
    assert.equal(requested.filter((request) => request.method === "DELETE").length, 0);
  } finally {
    global.fetch = previousFetch;
  }
});

test("deletes only an isolated Auto Mod Builder source branch", async () => {
  const previousFetch = global.fetch;
  const requested = [];
  global.fetch = async (url, options = {}) => {
    requested.push({ url: String(url), method: options.method || "GET" });
    return new Response(null, { status: 204 });
  };
  try {
    assert.equal(
      await deleteBuildBranch("test-token", "modder", "auto-mod-builder", "automodbuilder/build-1234abcd"),
      true,
    );
    assert.equal(
      await deleteBuildBranch("test-token", "modder", "auto-mod-builder", "main"),
      false,
    );
    assert.equal(requested.length, 1);
    assert.match(requested[0].url, /git\/refs\/heads\/automodbuilder\/build-1234abcd$/);
  } finally {
    global.fetch = previousFetch;
  }
});

test("mints and reuses a short-lived GitHub App installation token", async () => {
  const previousFetch = global.fetch;
  const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const config = {
    appId: "123456",
    appPrivateKey: privateKey.replace(/\n/g, "\\n"),
    workspaceOwner: "site-owner",
    workspaceRepository: "auto-mod-builder",
  };
  const requests = [];
  global.fetch = async (url, options = {}) => {
    const requestUrl = new URL(String(url));
    requests.push({ url: requestUrl, options });
    const jwt = options.headers.Authorization.slice("Bearer ".length);
    const [header, payload, signature] = jwt.split(".");
    assert.equal(
      crypto.verify(
        "RSA-SHA256",
        Buffer.from(`${header}.${payload}`),
        publicKey,
        Buffer.from(signature, "base64url"),
      ),
      true,
    );
    if (requestUrl.pathname.endsWith("/installation")) {
      return Response.json({ id: 987 });
    }
    if (requestUrl.pathname.endsWith("/access_tokens")) {
      return Response.json({
        token: "installation-token",
        expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      });
    }
    throw new Error(`Unexpected GitHub request: ${url}`);
  };

  try {
    assert.equal(createAppJwt(config.appId, privateKey).split(".").length, 3);
    assert.equal(await getInstallationToken(config), "installation-token");
    assert.equal(await getInstallationToken(config), "installation-token");
    assert.equal(requests.length, 2);
    assert.equal(requests[0].url.pathname, "/repos/site-owner/auto-mod-builder/installation");
    assert.equal(requests[1].options.method, "POST");
    assert.deepEqual(JSON.parse(requests[1].options.body), {
      repositories: ["auto-mod-builder"],
    });
    assert.equal(requests[1].url.pathname, "/app/installations/987/access_tokens");
  } finally {
    global.fetch = previousFetch;
  }
});

test("accepts only a private configured GitHub workspace", async () => {
  const previousFetch = global.fetch;
  global.fetch = async (url) => {
    assert.equal(String(url), "https://api.github.com/repos/site-owner/auto-mod-builder");
    return Response.json({
      owner: { login: "site-owner" },
      full_name: "site-owner/auto-mod-builder",
      private: true,
      default_branch: "main",
    });
  };
  try {
    assert.deepEqual(
      await getWorkspaceRepository("installation-token", "site-owner", "auto-mod-builder"),
      { fullName: "site-owner/auto-mod-builder", defaultBranch: "main" },
    );
  } finally {
    global.fetch = previousFetch;
  }
});
