function sanitizeFilename(name) {
  if (!name) return "transcript";
  return name.replace(/[\\/:*?"<>|]+/g, "").replace(/\s+/g, " ").trim();
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.type !== "downloadTranscript") return;

  const titlePart = sanitizeFilename(message.title || "video");
  const filename = `${titlePart}.txt`;
  const content = message.text || "";
  const url = "data:text/plain;charset=utf-8," + encodeURIComponent(content);

  chrome.downloads.download({
    url,
    filename,
    saveAs: false,
    conflictAction: "uniquify"
  }, (downloadId) => {
    if (chrome.runtime.lastError) {
      sendResponse({ ok: false, error: chrome.runtime.lastError.message || "Download failed." });
      return;
    }
    sendResponse({ ok: Boolean(downloadId), downloadId });
  });

  return true;
});

chrome.action.onClicked.addListener((tab) => {
  if (!tab || !tab.id) return;

  const url = tab.url || "";
  if (!url.startsWith("https://www.youtube.com/")) return;

  chrome.scripting.executeScript({
    target: { tabId: tab.id },
    files: ["content_script.js"]
  });
});
