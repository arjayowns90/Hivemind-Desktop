// v2.2.0 Single-Audio-Source Auto-Pause & Read Aloud text cleaner.
// Pure, zero-DOM-dependency module (unit-tested in Node):
//   - Only one audio source plays at a time across built-in Browser tabs, Read Aloud, and Voice replies.
//   - When a new Browser tab starts playing audio, any currently playing Browser tab is auto-paused and pushed onto a
//     LIFO resume stack; when the new tab pauses, ends, mutes, navigates away, or closes, the previous tab auto-resumes.
//   - When Read Aloud or Voice starts speaking, playing Browser tabs are auto-paused and resume once speech finishes.
//   - Manual user pauses are never auto-resumed (only tabs that THIS coordinator paused).

/** Default anti-bounce window (ms): our own pauseTab() triggers a WebView2 audio=false event shortly after. */
export const AUDIO_PAUSE_GRACE_MS = 1800;

/**
 * Clean a Markdown reply into natural spoken prose for Read Aloud.
 * Drops fenced code bodies (replaced with a short spoken cue), unwraps links to their label, removes raw formatting
 * symbols, URLs and HTML tags, and collapses whitespace cleanly.
 */
export function markdownToSpeech(text) {
  let s = String(text || "").replace(/\r\n/g, "\n");
  if (!s.trim()) return "";
  // Replace fenced code blocks (including an unterminated trailing fence) with a brief natural pause cue
  s = s.replace(/```[^\n]*\n[\s\S]*?(?:```|$)/g, "\nCode block omitted.\n");
  // Inline images ![alt](url) -> alt (or omit if empty)
  s = s.replace(/!\[([^\]]*)\]\([^)]+\)/g, (_, alt) => (alt.trim() ? alt.trim() : ""));
  // Markdown links [label](url) -> label (skip raw URLs as label)
  s = s.replace(/\[([^\]]+)\]\([^)]+\)/g, (_, label) => (/^https?:\/\//i.test(label.trim()) ? "" : label));
  // Bare URLs & file:/// links
  s = s.replace(/\b(?:https?|file):\/\/\S+/gi, "");
  // Inline code backticks -> keep inner words
  s = s.replace(/`([^`]+)`/g, "$1");
  // HTML tags only (never eat prose comparisons like "a < b and c > d")
  s = s.replace(/<\/?[a-zA-Z][^>]*>/g, " ");
  // Headings, blockquotes, list bullets, horizontal rules, table pipes
  s = s.replace(/^\s{0,3}#{1,6}\s+/gm, "");
  s = s.replace(/^\s*>\s?/gm, "");
  s = s.replace(/^\s*[-*+]\s+/gm, "");
  s = s.replace(/^\s*\d+\.\s+/gm, "");
  s = s.replace(/^\s*[-*_]{3,}\s*$/gm, "\n");
  s = s.replace(/^\s*\|[-:\s|]+\|\s*$/gm, "");
  s = s.replace(/\|/g, ", ");
  // Bold / italic / strikethrough markers
  s = s.replace(/(\*\*|__|~~)(.*?)\1/g, "$2");
  s = s.replace(/(^|[\s(])[*_]([^*_\n]+)[*_](?=[\s).,!?;:]|$)/g, "$1$2");
  // Collapse whitespace and trim
  s = s.replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  return s;
}

/**
 * Pure single-audio-source coordinator across Browser tabs and app speech (Read Aloud / Voice).
 */
export function createAudioFocus({
  enabled = true,
  pauseTab = () => {},
  resumeTab = () => {},
  stopSpeech = () => {},
  isTabEligible = () => true,
  now = () => Date.now(),
  graceMs = AUDIO_PAUSE_GRACE_MS,
} = {}) {
  let on = Boolean(enabled);
  const playingTabs = new Set();
  const pausedStack = []; // LIFO array of tabId strings auto-paused by this coordinator
  const pendingPause = new Map(); // tabId -> expiresAt (ignores self-triggered audio=false bounce)
  let activeSpeech = null; // null | "read_aloud" | "voice"

  const removeFromStack = (tabId) => {
    for (let i = pausedStack.length - 1; i >= 0; i--) {
      if (pausedStack[i] === tabId) pausedStack.splice(i, 1);
    }
  };

  const pushPaused = (tabId) => {
    removeFromStack(tabId);
    pausedStack.push(tabId);
  };

  const pausePlayingTabs = (exceptTabId = null) => {
    const t = now();
    const toPause = [...playingTabs].filter((id) => id !== exceptTabId);
    for (const id of toPause) {
      playingTabs.delete(id);
      pendingPause.set(id, t + graceMs);
      pushPaused(id);
      try { pauseTab(id); } catch { /* ignore */ }
    }
  };

  const resumePreviousTab = () => {
    if (!on || activeSpeech || playingTabs.size > 0) return null;
    while (pausedStack.length > 0) {
      const id = pausedStack.pop();
      if (!id) continue;
      let ok = true;
      try { ok = Boolean(isTabEligible(id)); } catch { ok = false; }
      if (!ok) continue;
      pendingPause.delete(id);
      try { resumeTab(id); } catch { /* ignore */ }
      return id;
    }
    return null;
  };

  function setEnabled(next) {
    on = Boolean(next);
    if (!on) {
      pausedStack.length = 0;
      pendingPause.clear();
    }
  }

  /** Called when a Browser tab reports WebView2 IsDocumentPlayingAudioChanged. */
  function onTabAudio(tabId, playing, { muted = false } = {}) {
    if (!tabId) return;
    const isPlaying = Boolean(playing);
    if (isPlaying && !muted) {
      pendingPause.delete(tabId);
      removeFromStack(tabId);
      // Register incoming owner BEFORE stopSpeech() so a synchronous onSpeechEnd() never resumes a stacked tab over tabId.
      playingTabs.add(tabId);
      if (on) {
        if (activeSpeech) {
          const prevSpeech = activeSpeech;
          activeSpeech = null;
          try { stopSpeech(prevSpeech); } catch { /* ignore */ }
        }
        pausePlayingTabs(tabId);
      }
      return;
    }
    // Audio stopped (or tab is muted)
    const wasPlaying = playingTabs.delete(tabId);
    const exp = pendingPause.get(tabId);
    if (exp != null) {
      pendingPause.delete(tabId);
      if (now() <= exp) return; // self-triggered pause bounce: never resume another tab
    }
    if (wasPlaying) resumePreviousTab();
  }

  /** Called when a Browser tab is muted or unmuted. */
  function onTabMuted(tabId, muted, { playing = false } = {}) {
    if (!tabId) return;
    if (muted) {
      removeFromStack(tabId);
      const wasPlaying = playingTabs.delete(tabId);
      pendingPause.delete(tabId);
      if (wasPlaying) resumePreviousTab();
    } else if (playing) {
      // Unmuting an already-playing tab makes it audible without a new WebView2 audio event: enforce exclusivity now.
      onTabAudio(tabId, true, { muted: false });
    }
  }

  /** Called when a Browser tab navigates to a new page or closes. */
  function onTabGone(tabId) {
    if (!tabId) return;
    removeFromStack(tabId);
    pendingPause.delete(tabId);
    const wasPlaying = playingTabs.delete(tabId);
    if (wasPlaying) resumePreviousTab();
  }

  /** Called when app speech ("read_aloud" or "voice") begins playing audio. */
  function onSpeechStart(kind = "read_aloud") {
    const prev = activeSpeech;
    // Set new speech owner BEFORE stopSpeech(prev) so a synchronous onSpeechEnd(prev) never resumes a paused tab.
    activeSpeech = kind;
    if (prev && prev !== kind) {
      try { stopSpeech(prev); } catch { /* ignore */ }
    }
    if (on) pausePlayingTabs(null);
  }

  /** Called when app speech finishes or is stopped by the user. */
  function onSpeechEnd(kind = "read_aloud") {
    if (activeSpeech && activeSpeech !== kind) return;
    activeSpeech = null;
    resumePreviousTab();
  }

  return {
    get enabled() { return on; },
    setEnabled,
    onTabAudio,
    onTabMuted,
    onTabGone,
    onSpeechStart,
    onSpeechEnd,
    snapshot: () => ({ enabled: on, activeSpeech, playingTabs: [...playingTabs], pausedStack: [...pausedStack] }),
  };
}
