chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.action !== "uploadToStorage") return false;

  (async () => {
    try {
      const bytes = new Uint8Array(message.bytes);
      const response = await fetch(message.url, {
        method: "PUT",
        headers: message.headers || {},
        body: bytes,
      });
      sendResponse({
        success: response.ok,
        status: response.status,
        error: response.ok ? null : (await response.text()) || response.statusText,
      });
    } catch (error) {
      sendResponse({ success: false, status: 0, error: error.message });
    }
  })();

  return true;
});
