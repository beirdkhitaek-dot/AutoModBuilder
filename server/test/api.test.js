"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { once } = require("node:events");
const net = require("node:net");
const { createApp, createBuildAccessToken, encryptSession } = require("../index");

test("serves the builder page and health endpoint without exposing server files", async (t) => {
  const server = createApp().listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const health = await fetch(`${baseUrl}/api/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: "ok" });

  const page = await fetch(baseUrl);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /id="uploadForm"/);
  assert.equal((await fetch(`${baseUrl}/server/index.js`)).status, 404);
  assert.equal((await fetch(`${baseUrl}/api/me`)).status, 401);
});

test("starts GitHub authorization with a CSRF state cookie and exact callback", async (t) => {
  const keys = [
    "PUBLIC_ORIGIN",
    "GITHUB_APP_CLIENT_ID",
    "GITHUB_APP_CLIENT_SECRET",
    "SESSION_SECRET",
  ];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  process.env.PUBLIC_ORIGIN = "http://127.0.0.1:3000";
  process.env.GITHUB_APP_CLIENT_ID = "test-client-id";
  process.env.GITHUB_APP_CLIENT_SECRET = "test-client-secret";
  process.env.SESSION_SECRET = "test-session-secret";
  const server = createApp().listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve, reject) => {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    server.close((error) => error ? reject(error) : resolve());
  }));
  const response = await fetch(
    `http://127.0.0.1:${server.address().port}/api/auth/start`,
    { redirect: "manual" },
  );
  assert.equal(response.status, 302);
  const location = new URL(response.headers.get("location"));
  assert.equal(location.origin, "https://github.com");
  assert.equal(location.pathname, "/login/oauth/authorize");
  assert.equal(location.searchParams.get("client_id"), "test-client-id");
  assert.equal(location.searchParams.get("redirect_uri"), "http://127.0.0.1:3000/api/auth/callback");
  assert.ok(location.searchParams.get("state").length >= 40);
  assert.match(response.headers.get("set-cookie"), /HttpOnly; SameSite=Lax/);
});

test("uses the service App installation for its private workspace without exposing the repo", async (t) => {
  const keys = [
    "PUBLIC_ORIGIN",
    "GITHUB_APP_CLIENT_ID",
    "GITHUB_APP_CLIENT_SECRET",
    "GITHUB_APP_ID",
    "GITHUB_APP_PRIVATE_KEY",
    "GITHUB_WORKSPACE_OWNER",
    "GITHUB_WORKSPACE_REPOSITORY",
    "SESSION_SECRET",
  ];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const previousFetch = global.fetch;
  const nativeFetch = global.fetch.bind(global);
  const { privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const reservation = net.createServer();
  reservation.listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const port = reservation.address().port;
  await new Promise((resolve, reject) => {
    reservation.close((error) => error ? reject(error) : resolve());
  });

  process.env.PUBLIC_ORIGIN = `http://127.0.0.1:${port}`;
  process.env.GITHUB_APP_CLIENT_ID = "test-client-id";
  process.env.GITHUB_APP_CLIENT_SECRET = "test-client-secret";
  process.env.GITHUB_APP_ID = "98765";
  process.env.GITHUB_APP_PRIVATE_KEY = privateKey;
  process.env.GITHUB_WORKSPACE_OWNER = "site-owner";
  process.env.GITHUB_WORKSPACE_REPOSITORY = "AutoModBuilder";
  process.env.SESSION_SECRET = "test-session-secret";
  let isPrivate = true;
  global.fetch = async (url, options = {}) => {
    const requestUrl = new URL(String(url));
    if (requestUrl.origin !== "https://api.github.com") {
      return nativeFetch(url, options);
    }
    if (requestUrl.pathname.endsWith("/installation")) {
      assert.equal(requestUrl.pathname, "/repos/site-owner/AutoModBuilder/installation");
      assert.match(options.headers.Authorization, /^Bearer /);
      return Response.json({ id: 123 });
    }
    if (requestUrl.pathname.endsWith("/access_tokens")) {
      assert.deepEqual(JSON.parse(options.body), { repositories: ["AutoModBuilder"] });
      return Response.json({
        token: "test-installation-token",
        expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      });
    }
    if (requestUrl.pathname === "/repos/site-owner/AutoModBuilder") {
      assert.equal(options.headers.Authorization, "Bearer test-installation-token");
      return Response.json({
        owner: { login: "site-owner" },
        full_name: "site-owner/AutoModBuilder",
        private: isPrivate,
        default_branch: "main",
      });
    }
    throw new Error(`Unexpected GitHub request: ${url}`);
  };

  const server = createApp().listen(port, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve, reject) => {
    global.fetch = previousFetch;
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    server.close((error) => error ? reject(error) : resolve());
  }));
  const session = encryptSession({
    login: "visitor",
    expiresAt: Date.now() + 60_000,
  }, process.env.SESSION_SECRET);
  const options = { headers: { Cookie: `automodbuilder_session=${session}` } };

  const readyResponse = await fetch(`http://127.0.0.1:${port}/api/workspace`, options);
  assert.equal(readyResponse.status, 200);
  assert.deepEqual(await readyResponse.json(), {
    ready: true,
    label: "Private GitHub Actions workspace",
  });

  isPrivate = false;
  const publicResponse = await fetch(`http://127.0.0.1:${port}/api/workspace`, options);
  assert.deepEqual(await publicResponse.json(), {
    ready: false,
    label: "Private GitHub Actions workspace",
  });
});

test("requires source consent and validates a folder before checking the shared workspace", async (t) => {
  const keys = [
    "PUBLIC_ORIGIN",
    "GITHUB_APP_CLIENT_ID",
    "GITHUB_APP_CLIENT_SECRET",
    "GITHUB_APP_ID",
    "GITHUB_APP_PRIVATE_KEY",
    "GITHUB_WORKSPACE_OWNER",
    "GITHUB_WORKSPACE_REPOSITORY",
    "SESSION_SECRET",
  ];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const previousFetch = global.fetch;
  const nativeFetch = global.fetch.bind(global);
  const reservation = net.createServer();
  reservation.listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const port = reservation.address().port;
  await new Promise((resolve, reject) => {
    reservation.close((error) => error ? reject(error) : resolve());
  });

  process.env.PUBLIC_ORIGIN = `http://127.0.0.1:${port}`;
  process.env.GITHUB_APP_CLIENT_ID = "test-client-id";
  process.env.GITHUB_APP_CLIENT_SECRET = "test-client-secret";
  for (const key of [
    "GITHUB_APP_ID",
    "GITHUB_APP_PRIVATE_KEY",
    "GITHUB_WORKSPACE_OWNER",
    "GITHUB_WORKSPACE_REPOSITORY",
  ]) {
    delete process.env[key];
  }
  process.env.SESSION_SECRET = "test-session-secret";
  global.fetch = async (url, options) => {
    if (String(url).startsWith("https://api.github.com/")) {
      return Response.json({ message: "Not Found" }, { status: 404 });
    }
    return nativeFetch(url, options);
  };

  const server = createApp().listen(port, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve, reject) => {
    global.fetch = previousFetch;
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    server.close((error) => error ? reject(error) : resolve());
  }));

  const session = encryptSession({
    login: "modder",
    expiresAt: Date.now() + 60_000,
  }, process.env.SESSION_SECRET);
  const headers = {
    Origin: process.env.PUBLIC_ORIGIN,
    Cookie: `automodbuilder_session=${session}`,
  };
  const buildUrl = `http://127.0.0.1:${port}/api/builds`;
  const buildId = "1234abcd1234abcd1234abcd1234abcd";
  const foreignAccess = createBuildAccessToken(
    "another-user",
    buildId,
    process.env.SESSION_SECRET,
  );
  const foreignBuild = await fetch(`${buildUrl}/${buildId}`, {
    headers: { ...headers, "X-Build-Access": foreignAccess },
  });
  assert.equal(foreignBuild.status, 404);

  const unconfirmed = new FormData();
  unconfirmed.append("uploadKind", "folder");
  unconfirmed.append("files", new Blob(["plugins {}"]), "Sample/build.gradle");
  unconfirmed.append("files", new Blob(["minecraft_version=1.20.1"]), "Sample/gradle.properties");
  const denied = await fetch(buildUrl, { method: "POST", headers, body: unconfirmed });
  assert.equal(denied.status, 400);
  assert.match((await denied.json()).error, /Confirm that the service owner can access your source/);

  const confirmed = new FormData();
  confirmed.append("uploadKind", "folder");
  confirmed.append("sourceConsent", "yes");
  confirmed.append("files", new Blob(["plugins {}"]), "Sample/build.gradle");
  confirmed.append("files", new Blob(["minecraft_version=1.20.1"]), "Sample/gradle.properties");
  const response = await fetch(buildUrl, { method: "POST", headers, body: confirmed });
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /GITHUB_APP_ID/);
});
