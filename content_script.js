(() => {
  if (window.__ytTranscriptInjected) return;
  window.__ytTranscriptInjected = true;
  const STATE = {
    videoId: null,
    title: "",
    captionTracks: [],
    lastUrl: location.href,
    uiMounted: false,
    uiEnabled: true
  };

  function log(...args) {
    // Keep quiet by default; uncomment if needed.
    // console.log("[YT Transcript]", ...args);
  }

  function getVideoIdFromUrl(url) {
    try {
      const u = new URL(url);
      return u.searchParams.get("v");
    } catch {
      return null;
    }
  }

  function isWatchPage(url) {
    try {
      const u = new URL(url);
      return u.pathname === "/watch";
    } catch {
      return false;
    }
  }

  function sanitizeFilename(name) {
    if (!name) return "transcript";
    return name.replace(/[\\/:*?"<>|]+/g, "").replace(/\s+/g, " ").trim();
  }

  function createFloatingButton() {
    if (!STATE.uiEnabled) return;
    if (document.getElementById("yt-transcript-download-btn")) return;

    const btn = document.createElement("button");
    btn.id = "yt-transcript-download-btn";
    btn.textContent = "Download transcript";
    btn.style.cssText = [
      "position: fixed",
      "bottom: 18px",
      "right: 18px",
      "z-index: 999999",
      "background: #111",
      "color: #fff",
      "border: 1px solid #333",
      "border-radius: 999px",
      "padding: 10px 16px",
      "font: 600 14px/1.2 system-ui, sans-serif",
      "cursor: pointer",
      "box-shadow: 0 6px 20px rgba(0,0,0,0.25)"
    ].join(";");

    btn.addEventListener("click", async () => {
      btn.disabled = true;
      btn.textContent = "Fetching...";
      try {
        await downloadCurrentTranscript();
        btn.textContent = "Downloaded";
        setTimeout(() => {
          btn.textContent = "Download transcript";
          btn.disabled = false;
        }, 1500);
      } catch (err) {
        alert(err?.message || "Could not fetch transcript.");
        btn.textContent = "Download transcript";
        btn.disabled = false;
      }
    });

    document.documentElement.appendChild(btn);
  }


  function updateStateFromDocument() {
    STATE.videoId = getVideoIdFromUrl(location.href) || STATE.videoId;
    STATE.title = document.title || STATE.title;
  }

  function selectBestTrack(tracks) {
    if (!tracks || !tracks.length) return null;
    const en = tracks.find(t => (t.languageCode || "").toLowerCase().startsWith("en"));
    return en || tracks[0];
  }

  function extractTranscriptFromDom() {
    const segments = document.querySelectorAll(
      "ytd-transcript-segment-renderer, ytd-transcript-body-renderer ytd-transcript-segment-renderer"
    );
    if (!segments.length) return "";

    const lines = [];
    let last = "";
    segments.forEach((seg) => {
      if (seg.offsetParent === null && seg.getClientRects().length === 0) return;
      const textEl =
        seg.querySelector("#segment-text") ||
        seg.querySelector(".segment-text") ||
        seg.querySelector("yt-formatted-string") ||
        seg;
      const text = (textEl.textContent || "").trim();
      if (!text) return;
      if (text === last) return;
      lines.push(text);
      last = text;
    });

    const text = lines.join(" ").replace(/\s+/g, " ").trim();
    return dedupeFullRepeat(text);
  }

  function dedupeFullRepeat(text) {
    if (!text) return text;
    const trimmed = text.trim();
    const len = trimmed.length;
    if (len < 20) return trimmed;

    // Exact full duplication (A + A)
    if (len % 2 === 0) {
      const half = len / 2;
      if (trimmed.slice(0, half) === trimmed.slice(half)) return trimmed.slice(0, half).trim();
    }

    // Duplication with a single space boundary (A + " " + A)
    const spaceMid = Math.floor(len / 2);
    const left = trimmed.slice(0, spaceMid).trim();
    const right = trimmed.slice(spaceMid).trim();
    if (left && right && left === right) return left;

    return trimmed;
  }

  async function fetchTranscriptFromTrack(track) {
    const baseUrl = track.baseUrl;
    if (!baseUrl) throw new Error("No transcript URL found for this video.");

    let url = baseUrl;
    if (url.includes("fmt=")) {
      url = url.replace(/fmt=[^&]+/, "fmt=json3");
    } else {
      url = `${url}&fmt=json3`;
    }
    let res = await fetchWithRetry(url);
    if (res.ok) {
      try {
        const data = await res.json();
        const events = data.events || [];
        let out = "";
        for (const ev of events) {
          if (!ev.segs) continue;
          for (const seg of ev.segs) {
            if (typeof seg.utf8 === "string") out += seg.utf8;
          }
          out += " ";
        }
        out = out.replace(/\u200b/g, "").replace(/\s+/g, " ").trim();
        if (out) return out;
      } catch {
        // Fall through to XML attempt.
      }
    }

    // Fallback: XML timedtext without fmt=json3
    const xmlUrl = baseUrl.replace(/&fmt=[^&]+/, "");
    res = await fetchWithRetry(xmlUrl);
    if (!res.ok) throw new Error("Transcript fetch failed.");
    const xmlText = await res.text();
    return parseTranscriptXml(xmlText);
  }

  function parseTranscriptXml(xmlText) {
    const doc = new DOMParser().parseFromString(xmlText, "text/xml");
    const nodes = Array.from(doc.getElementsByTagName("text"));
    const parts = nodes.map((n) => (n.textContent || "").trim()).filter(Boolean);
    const out = parts.join(" ").replace(/\s+/g, " ").trim();
    if (!out) throw new Error("Transcript appears to be empty.");
    return out;
  }

  async function downloadCurrentTranscript() {
    updateStateFromDocument();

    const videoId = STATE.videoId || getVideoIdFromUrl(location.href);

    // Fast path: open transcript panel and grab DOM text first (usually quickest).
    await ensureTranscriptPanelOpen();
    const domTextQuick = await waitForTranscriptDom();
    if (domTextQuick) {
      await sendDownload(domTextQuick, videoId || STATE.videoId, STATE.title);
      return;
    }

    // Pull fresh tracks from the watch page HTML (works even if transcript panel is closed).
    let tracks = [];
    let pageTitle = STATE.title;
    if (videoId) {
      try {
        const info = await fetchTracksForVideo(videoId);
        tracks = info.tracks || [];
        pageTitle = info.title || pageTitle;
      } catch (err) {
        // Fall back to in-page player response if fetch fails.
        tracks = STATE.captionTracks || [];
      }
    } else {
      tracks = STATE.captionTracks || [];
    }

    let track = selectBestTrack(tracks);
    if (!track) {
      // Try to load transcript UI and scrape text
      const domText = await waitForTranscriptDom();
      if (!domText) throw new Error("No transcript track found for this video.");
      await sendDownload(domText, videoId || STATE.videoId, pageTitle || STATE.title);
      return;
    }

    try {
      const text = await fetchTranscriptFromTrack(track);
      await sendDownload(text, videoId || STATE.videoId, pageTitle || STATE.title);
    } catch (err) {
      const domText = await waitForTranscriptDom();
      if (!domText) throw err;
      await sendDownload(domText, videoId || STATE.videoId, pageTitle || STATE.title);
    }
  }

  async function waitForTranscriptDom(timeoutMs = 4000) {
    const immediate = extractTranscriptFromDom();
    if (immediate) return immediate;

    return new Promise((resolve) => {
      let done = false;
      const finish = (text) => {
        if (done) return;
        done = true;
        observer.disconnect();
        clearTimeout(timer);
        resolve(text || "");
      };

      const observer = new MutationObserver(() => {
        const text = extractTranscriptFromDom();
        if (text) finish(text);
      });

      observer.observe(document.documentElement, { childList: true, subtree: true });

      const timer = setTimeout(() => {
        finish(extractTranscriptFromDom());
      }, timeoutMs);
    });
  }

  async function fetchWithRetry(url) {
    const delays = [0, 800, 1600, 2500];
    let lastRes = null;
    for (let i = 0; i < delays.length; i++) {
      if (delays[i]) await wait(delays[i]);
      try {
        const res = await fetch(url, { credentials: "include" });
        lastRes = res;
        if (res.status !== 429) return res;
      } catch {
        // keep trying
      }
    }
    return lastRes || fetch(url, { credentials: "include" });
  }

  async function ensureTranscriptPanelOpen() {
    // Try to open the transcript panel via the "more actions" menu.
    if (document.querySelector("ytd-transcript-renderer")) return;

    const menuBtn =
      document.querySelector("ytd-watch-metadata #actions button[aria-label*=\"More actions\" i]") ||
      document.querySelector("ytd-watch-metadata #actions ytd-menu-renderer button") ||
      document.querySelector("button[aria-label*=\"More actions\" i]") ||
      document.querySelector("ytd-menu-renderer button");

    if (menuBtn) {
      menuBtn.click();
      await wait(250);

      const items = Array.from(document.querySelectorAll("ytd-menu-service-item-renderer, tp-yt-paper-item"));
      const transcriptItem = items.find((el) => /transcript/i.test(el.textContent || ""));
      if (transcriptItem) {
        transcriptItem.click();
        await wait(400);
        return;
      }
    }

    // Try engagement panel button if present
    const panelButton = Array.from(
      document.querySelectorAll("ytd-engagement-panel-title-header-renderer button, ytd-watch-metadata button")
    ).find((btn) => /transcript/i.test(btn.textContent || btn.getAttribute("aria-label") || ""));
    if (panelButton) panelButton.click();
    await wait(300);
  }

  async function sendDownload(text, videoId, title) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage({
        type: "downloadTranscript",
        text,
        videoId: sanitizeFilename(videoId || "video"),
        title: sanitizeFilename(title || "Transcript")
      }, (resp) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        if (!resp || !resp.ok) {
          reject(new Error(resp?.error || "Download failed."));
          return;
        }
        resolve();
      });
    });
  }

  function wait(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }


  async function fetchTracksForVideo(videoId) {
    const url = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
    const res = await fetchWithRetry(url);
    if (!res.ok) throw new Error("Failed to load video page.");
    const html = await res.text();

    const json = extractJsonByMarker(html, "ytInitialPlayerResponse");
    if (!json) throw new Error("Could not read player response.");
    const data = JSON.parse(json);

    const details = data.videoDetails || {};
    const tracks = data.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
    return { title: details.title || videoId, tracks };
  }

  function extractJsonByMarker(html, marker) {
    const idx = html.indexOf(marker);
    if (idx === -1) return null;
    const start = html.indexOf("{", idx);
    if (start === -1) return null;

    let depth = 0;
    let inString = false;
    let escape = false;

    for (let i = start; i < html.length; i++) {
      const ch = html[i];
      if (inString) {
        if (escape) {
          escape = false;
        } else if (ch === "\\") {
          escape = true;
        } else if (ch === '"') {
          inString = false;
        }
      } else {
        if (ch === '"') {
          inString = true;
        } else if (ch === "{") {
          depth++;
        } else if (ch === "}") {
          depth--;
          if (depth === 0) {
            return html.slice(start, i + 1);
          }
        }
      }
    }
    return null;
  }

  function handleUrlChange() {
    const currentUrl = location.href;
    if (STATE.lastUrl === currentUrl) return;
    STATE.lastUrl = currentUrl;

    if (isWatchPage(currentUrl)) {
      updateStateFromDocument();
      createFloatingButton();
    }
  }

  function init() {
    if (STATE.uiMounted) return;
    STATE.uiMounted = true;

    if (isWatchPage(location.href)) {
      updateStateFromDocument();
      createFloatingButton();
    }

    const observer = new MutationObserver(() => handleUrlChange());
    observer.observe(document.documentElement, { childList: true, subtree: true });

    window.addEventListener("yt-navigate-finish", () => handleUrlChange());
    window.addEventListener("popstate", () => handleUrlChange());

    setInterval(() => {
      if (location.href !== STATE.lastUrl) handleUrlChange();
    }, 1000);
  }

  init();

})();
