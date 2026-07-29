const API_ROOT = "https://api.lovable.dev";
const LOVABLE_ORIGIN = "https://lovable.dev";

const elements = {
  projectId: document.querySelector("#projectId"),
  messages: document.querySelector("#messages"),
  emptyState: document.querySelector("#emptyState"),
  attachments: document.querySelector("#attachments"),
  composer: document.querySelector("#composer"),
  input: document.querySelector("#messageInput"),
  attach: document.querySelector("#attachButton"),
  fileInput: document.querySelector("#fileInput"),
  send: document.querySelector("#sendButton"),
  status: document.querySelector("#status"),
};

const state = { projectId: null, auth: null, sessionId: null, files: [], busy: false };
let statusTimer;

function extractProjectId(rawUrl) {
  try {
    const url = new URL(rawUrl);
    if (!/(^|\.)lovable\.dev$/.test(url.hostname)) return null;
    const parts = url.pathname.split("/").filter(Boolean);
    const projectMarker = parts.findIndex((part) => ["projects", "project"].includes(part));
    if (projectMarker >= 0 && parts[projectMarker + 1]) return decodeURIComponent(parts[projectMarker + 1]);
    if (url.hostname !== "lovable.dev" && url.hostname.endsWith(".lovable.dev")) {
      return url.hostname.slice(0, -".lovable.dev".length);
    }
    return url.searchParams.get("projectId") || null;
  } catch {
    return null;
  }
}

function randomId(prefix = "msg") {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const value = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${prefix}_${value}`;
}

async function getBrowserSessionId() {
  const stored = await chrome.storage.local.get("browserSessionId");
  if (stored.browserSessionId) return stored.browserSessionId;
  const browserSessionId = randomId("browser");
  await chrome.storage.local.set({ browserSessionId });
  return browserSessionId;
}

async function loadAuth() {
  const cookies = await chrome.cookies.getAll({ domain: "lovable.dev" });
  const named = new Map(cookies.map((cookie) => [cookie.name, cookie.value]));
  const token = named.get("lovable-session-id-v2") || named.get("sb-access-token");
  if (!token) throw new Error("Sign in to Lovable.dev, then reopen this popup.");
  return {
    token,
    cookieString: cookies.map(({ name, value }) => `${name}=${value}`).join("; "),
  };
}

function apiHeaders(includeSession = false) {
  const headers = {
    Authorization: `Bearer ${state.auth.token}`,
    Cookie: state.auth.cookieString,
    Origin: LOVABLE_ORIGIN,
    Referer: `${LOVABLE_ORIGIN}/`,
    "Content-Type": "application/json",
  };
  if (includeSession) headers["x-browser-session-id"] = state.sessionId;
  return headers;
}

async function apiPost(path, body, includeSession = false) {
  // Chromium owns restricted request headers (notably Cookie) and may normalize
  // them; credentials ensures the same authenticated cookie jar is also attached.
  const response = await fetch(`${API_ROOT}${path}`, {
    method: "POST",
    headers: apiHeaders(includeSession),
    credentials: "include",
    referrer: `${LOVABLE_ORIGIN}/`,
    referrerPolicy: "strict-origin-when-cross-origin",
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { text }; }
  if (!response.ok) throw new Error(data.message || data.error || text || `Request failed (${response.status})`);
  return data;
}

function showStatus(message, type = "info", persistent = false) {
  clearTimeout(statusTimer);
  elements.status.textContent = message;
  elements.status.className = `status ${type}`;
  elements.status.hidden = false;
  if (!persistent) statusTimer = setTimeout(() => { elements.status.hidden = true; }, 3500);
}

function setBusy(busy) {
  state.busy = busy;
  elements.input.disabled = busy;
  elements.attach.disabled = busy;
  elements.send.disabled = busy;
  elements.composer.classList.toggle("loading", busy);
}

function appendMessage(role, text, files = []) {
  elements.emptyState?.remove();
  const wrapper = document.createElement("article");
  wrapper.className = `message ${role}`;
  const label = document.createElement("span");
  label.className = "message-label";
  label.textContent = role === "user" ? "You" : "Lovable";
  const bubble = document.createElement("div");
  bubble.className = "bubble";
  bubble.textContent = text;
  if (files.length) {
    const summary = document.createElement("div");
    summary.className = "bubble-files";
    summary.textContent = `📎 ${files.map((file) => file.name).join(", ")}`;
    bubble.append(summary);
  }
  wrapper.append(label, bubble);
  elements.messages.append(wrapper);
  elements.messages.scrollTop = elements.messages.scrollHeight;
}

function renderAttachments() {
  elements.attachments.replaceChildren();
  elements.attachments.hidden = state.files.length === 0;
  state.files.forEach((item, index) => {
    const card = document.createElement("div");
    card.className = "attachment";
    card.innerHTML = `<div class="attachment-head"><span aria-hidden="true">📄</span><span class="attachment-name"></span><button class="remove-file" type="button" aria-label="Remove attachment">×</button></div><div class="progress-track"><div class="progress-bar"></div></div><span class="attachment-status"></span>`;
    card.querySelector(".attachment-name").textContent = item.file.name;
    card.querySelector(".progress-bar").style.width = `${item.progress}%`;
    card.querySelector(".attachment-status").textContent = item.status;
    card.querySelector(".remove-file").disabled = state.busy;
    card.querySelector(".remove-file").addEventListener("click", () => {
      state.files.splice(index, 1);
      renderAttachments();
    });
    elements.attachments.append(card);
  });
}

function updateFile(item, progress, status) {
  item.progress = progress;
  item.status = status;
  renderAttachments();
}

function normalizeUploadHeaders(value) {
  const source = value && typeof value === "object" ? value : {};
  const blocked = new Set(["host", "content-length", "cookie", "origin", "referer"]);
  return Object.fromEntries(Object.entries(source).filter(([key]) => !blocked.has(key.toLowerCase())));
}

async function uploadWithFetch(url, headers, file) {
  const response = await fetch(url, { method: "PUT", headers, body: new Uint8Array(await file.arrayBuffer()) });
  if (!response.ok) throw new Error(`Storage fetch failed (${response.status})`);
}

function uploadWithXhr(url, headers, file, onProgress) {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open("PUT", url);
    Object.entries(headers).forEach(([key, value]) => request.setRequestHeader(key, value));
    request.upload.onprogress = (event) => event.lengthComputable && onProgress(event.loaded / event.total);
    request.onload = () => request.status >= 200 && request.status < 300 ? resolve() : reject(new Error(`Storage XHR failed (${request.status})`));
    request.onerror = () => reject(new Error("Storage XHR failed"));
    request.send(file);
  });
}

async function uploadViaBackground(url, headers, file) {
  const bytes = Array.from(new Uint8Array(await file.arrayBuffer()));
  const result = await chrome.runtime.sendMessage({ action: "uploadToStorage", url, headers, bytes });
  if (!result?.success) throw new Error(result?.error || `Background upload failed (${result?.status || 0})`);
}

async function uploadWithFallback(url, headers, file, onProgress) {
  try {
    await uploadWithFetch(url, headers, file);
    onProgress(1);
    return;
  } catch (fetchError) {
    try {
      await uploadWithXhr(url, headers, file, onProgress);
      return;
    } catch (xhrError) {
      try {
        await uploadViaBackground(url, headers, file);
        onProgress(1);
      } catch (backgroundError) {
        throw new Error(`Upload failed after all methods: ${backgroundError.message || xhrError.message || fetchError.message}`);
      }
    }
  }
}

function splitFileId(fileId) {
  const clean = String(fileId).replace(/^\/+|\/+$/g, "");
  const separator = clean.lastIndexOf("/");
  if (separator < 0) return { dir_name: "", file_name: clean };
  return { dir_name: clean.slice(0, separator), file_name: clean.slice(separator + 1) };
}

async function uploadFile(item) {
  const file = item.file;
  updateFile(item, 5, "Preparing upload…");
  const generated = await apiPost(`/projects/${encodeURIComponent(state.projectId)}/files/generate-upload-url`, {
    original_file_name: file.name,
    content_type: file.type || "application/octet-stream",
    file_size_bytes: file.size,
    original_file_size_bytes: file.size,
  }, true);
  const fileId = generated.file_id || generated.fileId;
  const uploadUrl = generated.upload_url || generated.signed_url || generated.url;
  const uploadHeaders = normalizeUploadHeaders(generated.headers || generated.upload_headers);
  if (!fileId || !uploadUrl) throw new Error("Lovable returned an incomplete upload response.");

  updateFile(item, 15, "Uploading…");
  await uploadWithFallback(uploadUrl, uploadHeaders, file, (ratio) => updateFile(item, 15 + Math.round(ratio * 75), "Uploading…"));
  updateFile(item, 92, "Creating link…");
  const path = splitFileId(fileId);
  const download = await apiPost("/files/generate-download-url", path);
  const downloadUrl = download.download_url || download.signed_url || download.public_url || download.url;
  if (!downloadUrl) throw new Error("Lovable did not return a download URL.");
  updateFile(item, 100, "Ready");
  return {
    id: fileId,
    file_id: fileId,
    name: file.name,
    file_name: file.name,
    content_type: file.type || "application/octet-stream",
    size: file.size,
    url: downloadUrl,
    download_url: downloadUrl,
  };
}

function buildChatBody(message, files) {
  const messageId = randomId();
  return {
    id: messageId,
    message,
    files,
    selected_elements: [],
    chat_only: false,
    optimisticImageUrls: files.filter((file) => file.content_type.startsWith("image/")).map((file) => file.url),
    intent: "chat",
    message_intent_metadata: null,
    contains_error: false,
    error_ids: [],
    ai_message_id: randomId("ai"),
    thread_id: null,
    current_page: "/",
    current_viewport_width: 1440,
    current_viewport_height: 900,
    current_viewport_dpr: 1,
    view: "preview",
    view_description: "Lovable Chat Assistant Chrome extension",
    model: null,
    network_requests: [],
    runtime_errors: [],
    integration_metadata: {},
  };
}

function extractAiText(response) {
  if (typeof response === "string") return response;
  return response.message?.content || response.message || response.content || response.response || response.text || response.ai_message?.content || "Lovable received your message.";
}

async function sendMessage(event) {
  event.preventDefault();
  const message = elements.input.value.trim();
  if (state.busy || (!message && !state.files.length)) return;
  if (!state.projectId || !state.auth) return showStatus("Open a Lovable project and sign in first.", "error");

  const pending = [...state.files];
  appendMessage("user", message || "Attached files", pending.map(({ file }) => file));
  elements.input.value = "";
  setBusy(true);
  renderAttachments();
  showStatus(pending.length ? "Uploading attachments…" : "Sending to Lovable…", "info", true);
  try {
    const files = [];
    for (const item of pending) files.push(await uploadFile(item));
    showStatus("Waiting for Lovable…", "info", true);
    const response = await apiPost(`/projects/${encodeURIComponent(state.projectId)}/chat`, buildChatBody(message, files), true);
    appendMessage("ai", extractAiText(response));
    state.files = [];
    renderAttachments();
    showStatus("Message sent", "success");
  } catch (error) {
    appendMessage("ai", `I couldn't complete that request. ${error.message}`);
    showStatus(error.message, "error");
  } finally {
    setBusy(false);
    renderAttachments();
    elements.input.focus();
  }
}

async function initialize() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    state.projectId = extractProjectId(tab?.url);
    elements.projectId.textContent = state.projectId ? `Project · ${state.projectId}` : "No Lovable project detected";
    if (!state.projectId) throw new Error("Open a Lovable project tab to start chatting.");
    [state.auth, state.sessionId] = await Promise.all([loadAuth(), getBrowserSessionId()]);
    showStatus("Connected to your Lovable session", "success");
    elements.input.focus();
  } catch (error) {
    setBusy(true);
    showStatus(error.message, "error", true);
  }
}

elements.attach.addEventListener("click", () => elements.fileInput.click());
elements.fileInput.addEventListener("change", () => {
  state.files.push(...Array.from(elements.fileInput.files, (file) => ({ file, progress: 0, status: `${Math.max(1, Math.round(file.size / 1024))} KB` })));
  elements.fileInput.value = "";
  renderAttachments();
});
elements.composer.addEventListener("submit", sendMessage);
elements.input.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    elements.composer.requestSubmit();
  }
});
elements.input.addEventListener("input", () => {
  elements.input.style.height = "auto";
  elements.input.style.height = `${Math.min(elements.input.scrollHeight, 100)}px`;
});

initialize();
