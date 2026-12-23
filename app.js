"use strict";

const byId = (id) => document.getElementById(id);
const elements = {
  accountStatus: byId("accountStatus"),
  loginButton: byId("loginButton"),
  logoutButton: byId("logoutButton"),
  setupPanel: byId("setupPanel"),
  uploadPanel: byId("uploadPanel"),
  setupTitle: byId("setupTitle"),
  setupDescription: byId("setupDescription"),
  workspaceLabel: byId("workspaceLabel"),
  uploadForm: byId("uploadForm"),
  uploadZone: byId("uploadZone"),
  zipInput: byId("zipInput"),
  folderInput: byId("folderInput"),
  fileSummary: byId("fileSummary"),
  buildButton: byId("buildButton"),
  notice: byId("notice"),
  buildPanel: byId("buildPanel"),
  buildTitle: byId("buildTitle"),
  buildDetails: byId("buildDetails"),
  buildStatus: byId("buildStatus"),
  progressBar: byId("progressBar"),
  progressValue: byId("progressValue"),
  progressPercent: byId("progressPercent"),
  progressLabel: byId("progressLabel"),
  elapsedTime: byId("elapsedTime"),
  stepList: byId("stepList"),
  failedSteps: byId("failedSteps"),
  buildResult: byId("buildResult"),
  sourceConsent: byId("sourceConsent"),
};

let selectedFiles = [];
let currentBuild = null;
let pollTimer = null;
let timerInterval = null;
let authenticated = false;

function showNotice(message, isError = false) {
  elements.notice.textContent = message;
  elements.notice.classList.toggle("error", isError);
  elements.notice.classList.remove("hidden");
}

function clearNotice() {
  elements.notice.textContent = "";
  elements.notice.classList.add("hidden");
  elements.notice.classList.remove("error");
}

async function requestJson(url, options = {}) {
  const response = await fetch(url, {
    credentials: "same-origin",
    ...options,
    headers: {
      ...(options.body instanceof FormData ? {} : { "Content-Type": "application/json" }),
      ...options.headers,
    },
  });
  const payload = response.status === 204 ? null : await response.json().catch(() => null);
  if (!response.ok) {
    if (response.status === 401) {
      authenticated = false;
      setSignedOut();
    }
    throw new Error(payload?.error || `Request failed (${response.status}).`);
  }
  return payload;
}

function setSignedOut() {
  authenticated = false;
  elements.accountStatus.textContent = "Connect GitHub to start";
  elements.loginButton.classList.remove("hidden");
  elements.logoutButton.classList.add("hidden");
  elements.setupPanel.classList.remove("hidden");
  elements.uploadPanel.classList.add("hidden");
}

function setSignedIn(login) {
  authenticated = true;
  elements.accountStatus.textContent = `Connected as ${login}`;
  elements.loginButton.classList.add("hidden");
  elements.logoutButton.classList.remove("hidden");
  elements.setupPanel.classList.add("hidden");
}

async function initialize() {
  if (new URLSearchParams(window.location.search).has("github")) {
    showNotice("GitHub connection was cancelled. You can connect again whenever you are ready.");
    window.history.replaceState({}, "", window.location.pathname);
  }

  let user;
  try {
    user = await requestJson("/api/me");
  } catch (error) {
    if (error.message !== "Connect your GitHub account to continue.") {
      showNotice(error.message, true);
    }
    setSignedOut();
    return;
  }

  setSignedIn(user.login);
  try {
    if (await loadWorkspace()) await restoreBuild(user.login);
  } catch (error) {
    elements.uploadPanel.classList.add("hidden");
    elements.setupPanel.classList.remove("hidden");
    elements.setupTitle.textContent = "The build service is temporarily unavailable";
    elements.setupDescription.textContent =
      "The service owner may need to check the private GitHub Actions workspace. Please try again later.";
    showNotice(error.message, true);
  }
}

async function loadWorkspace() {
  const workspace = await requestJson("/api/workspace");
  if (!workspace.ready) {
    elements.uploadPanel.classList.add("hidden");
    elements.setupPanel.classList.remove("hidden");
    elements.setupTitle.textContent = "The build service is not ready yet";
    elements.setupDescription.textContent =
      "The service owner needs to connect its private GitHub Actions workspace. Please try again later.";
    return false;
  }

  elements.setupPanel.classList.add("hidden");
  elements.uploadPanel.classList.remove("hidden");
  elements.workspaceLabel.textContent =
    "Your source is built in the service's private GitHub workspace. You do not need access to that repository.";
  return true;
}

function updateFileSelection(files, input) {
  selectedFiles = [...files];
  if (input === elements.zipInput) elements.folderInput.value = "";
  if (input === elements.folderInput) elements.zipInput.value = "";
  const totalBytes = selectedFiles.reduce((sum, file) => sum + file.size, 0);
  const totalMegabytes = (totalBytes / (1024 * 1024)).toFixed(1);
  if (selectedFiles.length === 0) {
    elements.fileSummary.textContent = "No source selected.";
    elements.buildButton.disabled = true;
    return;
  }
  elements.fileSummary.textContent =
    `${selectedFiles.length} file${selectedFiles.length === 1 ? "" : "s"} selected (${totalMegabytes} MB).`;
  const tooLarge = totalBytes > 25 * 1024 * 1024;
  elements.buildButton.disabled = tooLarge || !elements.sourceConsent.checked;
  if (tooLarge) {
    elements.fileSummary.textContent += " The upload limit is 25 MB.";
  }
}

function showBuildStart(title, details, startedAt) {
  elements.buildPanel.classList.remove("hidden");
  elements.buildTitle.textContent = title;
  elements.buildDetails.textContent = details;
  elements.buildStatus.textContent = "Uploading";
  elements.progressValue.style.width = "0%";
  elements.progressBar.setAttribute("aria-valuenow", "0");
  elements.progressPercent.textContent = "0%";
  elements.progressLabel.textContent = "Uploading source files";
  elements.elapsedTime.textContent = "00:00";
  elements.stepList.replaceChildren();
  elements.failedSteps.classList.add("hidden");
  elements.buildResult.classList.add("hidden");
  clearInterval(timerInterval);
  if (startedAt) startElapsedTimer(startedAt);
}

function formatElapsed(seconds) {
  const safeSeconds = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(safeSeconds / 3600);
  const minutes = Math.floor((safeSeconds % 3600) / 60);
  const remainder = safeSeconds % 60;
  const clock = `${String(minutes).padStart(2, "0")}:${String(remainder).padStart(2, "0")}`;
  return hours > 0 ? `${String(hours).padStart(2, "0")}:${clock}` : clock;
}

function startElapsedTimer(startedAt, elapsedSeconds) {
  const start = Number.isFinite(elapsedSeconds)
    ? Date.now() - elapsedSeconds * 1000
    : new Date(startedAt).getTime();
  const update = () => {
    elements.elapsedTime.textContent = formatElapsed((Date.now() - start) / 1000);
  };
  update();
  clearInterval(timerInterval);
  timerInterval = setInterval(update, 1000);
}

function buildUrl(build) {
  return `/api/builds/${encodeURIComponent(build.buildId)}`;
}

function renderSteps(steps) {
  elements.stepList.replaceChildren();
  for (const step of steps) {
    const row = document.createElement("div");
    const statusClass = step.conclusion === "success"
      ? "success"
      : ["failure", "cancelled", "timed_out"].includes(step.conclusion)
        ? "failure"
        : step.status === "in_progress"
          ? "running"
          : "";
    row.className = `step-row ${statusClass}`.trim();
    const indicator = document.createElement("span");
    indicator.className = "step-indicator";
    indicator.setAttribute("aria-hidden", "true");
    const name = document.createElement("span");
    name.textContent = step.name;
    row.append(indicator, name);
    elements.stepList.append(row);
  }
}

function renderResult(build, result) {
  elements.buildResult.replaceChildren();
  if (result.conclusion === "success" && result.artifacts.length > 0) {
    elements.buildResult.classList.remove("hidden");
    for (const artifact of result.artifacts) {
      const button = document.createElement("button");
      button.className = "button small";
      button.type = "button";
      button.textContent = `Download ${artifact.name} (.zip)`;
      button.addEventListener("click", async () => {
        button.disabled = true;
        try {
          const response = await fetch(
            `${buildUrl(build)}/artifacts/${encodeURIComponent(artifact.id)}`,
            {
              credentials: "same-origin",
              headers: { "X-Build-Access": build.accessToken },
            },
          );
          if (!response.ok) {
            const payload = await response.json().catch(() => null);
            throw new Error(payload?.error || `Download failed (${response.status}).`);
          }
          const url = URL.createObjectURL(await response.blob());
          const download = document.createElement("a");
          download.href = url;
          download.download = `${artifact.name}.zip`;
          download.click();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        } catch (error) {
          showNotice(error.message, true);
        } finally {
          button.disabled = false;
        }
      });
      elements.buildResult.append(button);
    }
  } else if (result.conclusion === "success") {
    elements.buildResult.classList.remove("hidden");
    const message = document.createElement("span");
    message.className = "account-status";
    message.textContent = "Build succeeded, but GitHub did not publish a JAR artifact.";
    elements.buildResult.append(message);
  }

  const failed = result.steps.filter((step) =>
    ["failure", "cancelled", "timed_out"].includes(step.conclusion),
  );
  if (failed.length > 0) {
    elements.failedSteps.textContent = `Failed step${failed.length === 1 ? "" : "s"}: ${failed.map((step) => step.name).join(", ")}`;
    elements.failedSteps.classList.remove("hidden");
  }
}

function renderBuild(build, result) {
  elements.buildPanel.classList.remove("hidden");
  const project = build.project;
  elements.buildTitle.textContent = result.status === "completed"
    ? result.conclusion === "success" ? "Build finished" : "Build did not finish successfully"
    : "Building your mod";
  elements.buildDetails.textContent = project
    ? `${project.loader} · Minecraft ${project.minecraftVersion} · Java ${project.javaVersion}`
    : "Private GitHub Actions build";
  elements.buildStatus.textContent = result.conclusion || result.status.replaceAll("_", " ");
  const progress = Math.max(0, Math.min(100, result.progress || 0));
  elements.progressValue.style.width = `${progress}%`;
  elements.progressBar.setAttribute("aria-valuenow", String(progress));
  if (result.status === "completed") {
    elements.progressLabel.textContent = result.conclusion === "success"
      ? "Build completed"
      : "Build finished with errors";
  } else if (result.run === null) {
    elements.progressLabel.textContent = "Waiting for GitHub Actions to start the run";
  } else if (["queued", "waiting", "requested", "pending"].includes(result.status)) {
    elements.progressLabel.textContent = "Waiting for a GitHub Actions runner";
  } else {
    elements.progressLabel.textContent = `${result.completedSteps} of ${result.totalSteps} workflow steps completed`;
  }

  if (result.status === "completed") {
    elements.elapsedTime.textContent = formatElapsed(result.elapsedSeconds || 0);
    clearInterval(timerInterval);
  } else if (result.startedAt) {
    startElapsedTimer(result.startedAt, result.elapsedSeconds);
  } else {
    elements.elapsedTime.textContent = "00:00";
    clearInterval(timerInterval);
  }
  elements.progressPercent.textContent = `${progress}%`;
  renderSteps(result.steps || []);
  if (result.run === null) {
    elements.buildResult.classList.add("hidden");
  } else {
    renderResult(build, result);
  }
}

async function pollBuild() {
  if (!currentBuild || !authenticated) return;
  clearTimeout(pollTimer);
  try {
    const result = await requestJson(buildUrl(currentBuild), {
      headers: { "X-Build-Access": currentBuild.accessToken },
    });
    renderBuild(currentBuild, result);
    if (result.status === "completed") {
      if (!currentBuild.cleanedUp) {
        try {
          const cleanup = await requestJson(`${buildUrl(currentBuild)}/cleanup`, {
            method: "POST",
            headers: { "X-Build-Access": currentBuild.accessToken },
          });
          currentBuild.cleanedUp = cleanup.removed;
          localStorage.setItem("auto-mod-builder-current-build", JSON.stringify(currentBuild));
          if (!cleanup.removed) {
            showNotice("The build finished, but its temporary source branch could not be removed. The service owner may need to remove it.");
          }
        } catch {
          showNotice("The build finished, but its temporary source branch could not be removed. The service owner may need to remove it.");
        }
      }
      clearTimeout(pollTimer);
      return;
    }
    pollTimer = setTimeout(pollBuild, 5000);
  } catch (error) {
    showNotice(error.message, true);
    pollTimer = setTimeout(pollBuild, 10000);
  }
}

async function restoreBuild(login) {
  let saved;
  try {
    saved = JSON.parse(localStorage.getItem("auto-mod-builder-current-build") || "null");
  } catch {
    localStorage.removeItem("auto-mod-builder-current-build");
  }
  if (
    !saved
    || typeof saved.buildId !== "string"
    || !/^[a-f0-9]{32}$/i.test(saved.buildId)
    || typeof saved.accessToken !== "string"
    || saved.startedBy?.toLowerCase() !== login.toLowerCase()
  ) return;
  currentBuild = saved;
  showBuildStart("Reconnecting to your build", "Private GitHub Actions build", saved.submittedAt);
  await pollBuild();
}

function readXhrResponse(xhr) {
  try {
    return JSON.parse(xhr.responseText);
  } catch {
    return null;
  }
}

function startUpload(files) {
  const form = new FormData();
  form.append("uploadKind", elements.folderInput.files.length > 0 ? "folder" : "zip");
  form.append("sourceConsent", "yes");
  for (const file of files) {
    form.append("files", file, file.webkitRelativePath || file.name);
  }

  const xhr = new XMLHttpRequest();
  xhr.open("POST", "/api/builds");
  xhr.withCredentials = true;
  elements.buildButton.disabled = true;
  clearNotice();
  showBuildStart("Uploading your source", `${files.length} files`, new Date().toISOString());
  xhr.upload.addEventListener("progress", (event) => {
    if (!event.lengthComputable) return;
    const percentage = Math.floor((event.loaded / event.total) * 100);
    elements.progressValue.style.width = `${percentage}%`;
    elements.progressBar.setAttribute("aria-valuenow", String(percentage));
    elements.progressPercent.textContent = `${percentage}%`;
    elements.progressLabel.textContent = `Uploading source files · ${percentage}%`;
  });
  xhr.addEventListener("load", () => {
    const totalBytes = selectedFiles.reduce((sum, file) => sum + file.size, 0);
    elements.buildButton.disabled =
      selectedFiles.length === 0 || totalBytes > 25 * 1024 * 1024 || !elements.sourceConsent.checked;
    const payload = readXhrResponse(xhr);
    if (xhr.status < 200 || xhr.status >= 300 || !payload) {
      showNotice(payload?.error || `Upload failed (${xhr.status}).`, true);
      elements.buildPanel.classList.add("hidden");
      return;
    }
    currentBuild = payload;
    currentBuild.project = payload.project;
    localStorage.setItem("auto-mod-builder-current-build", JSON.stringify(currentBuild));
    clearInterval(timerInterval);
    renderBuild(currentBuild, {
      run: null,
      status: "queued",
      progress: 0,
      completedSteps: 0,
      totalSteps: 0,
      steps: [],
      artifacts: [],
      startedAt: payload.submittedAt,
    });
    pollBuild();
  });
  xhr.addEventListener("error", () => {
    const totalBytes = selectedFiles.reduce((sum, file) => sum + file.size, 0);
    elements.buildButton.disabled =
      selectedFiles.length === 0 || totalBytes > 25 * 1024 * 1024 || !elements.sourceConsent.checked;
    showNotice("The upload connection failed. Check your connection and try again.", true);
  });
  xhr.send(form);
}

elements.zipInput.addEventListener("change", () => updateFileSelection(elements.zipInput.files, elements.zipInput));
elements.folderInput.addEventListener("change", () => updateFileSelection(elements.folderInput.files, elements.folderInput));
elements.sourceConsent.addEventListener("change", () => updateFileSelection(selectedFiles));
elements.uploadForm.addEventListener("submit", (event) => {
  event.preventDefault();
  if (selectedFiles.length > 0 && !elements.buildButton.disabled) startUpload(selectedFiles);
});
elements.uploadZone.addEventListener("dragover", (event) => {
  event.preventDefault();
  elements.uploadZone.classList.add("dragging");
});
elements.uploadZone.addEventListener("dragleave", () => elements.uploadZone.classList.remove("dragging"));
elements.uploadZone.addEventListener("drop", (event) => {
  event.preventDefault();
  elements.uploadZone.classList.remove("dragging");
  const files = [...event.dataTransfer.files];
  if (files.length !== 1 || !/\.zip$/i.test(files[0].name)) {
    showNotice("Drop one ZIP file here. To upload a source folder, use the folder chooser.", true);
    return;
  }
  elements.zipInput.files = event.dataTransfer.files;
  updateFileSelection(elements.zipInput.files, elements.zipInput);
  clearNotice();
});
elements.uploadZone.addEventListener("keydown", (event) => {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    elements.zipInput.click();
  }
});
elements.logoutButton.addEventListener("click", async () => {
  try {
    await requestJson("/api/auth/logout", { method: "POST" });
    clearTimeout(pollTimer);
    clearInterval(timerInterval);
    setSignedOut();
    showNotice("GitHub disconnected from this browser.");
  } catch (error) {
    showNotice(error.message, true);
  }
});

initialize();
