/* xcat - X の共有リンクコピー時に不要なクエリパラメータを除去する (MAIN world) */
(() => {
  "use strict";

  if (window.__xcatShareCleanInstalled) return;
  window.__xcatShareCleanInstalled = true;

  const RESERVED_ROOTS = new Set([
    "home", "explore", "notifications", "messages", "bookmarks",
    "search", "settings", "compose", "login", "logout", "signup",
    "tos", "privacy", "jobs", "grok", "i", "intent", "oauth", "account",
  ]);

  function isEnabled() {
    const root = document.documentElement;
    return !root || root.dataset.xcatCleanShare !== "0";
  }

  function isFunctionalPath(pathname) {
    if (/^\/(search|intent|compose|settings|explore|notifications|messages|home|oauth|account)(\/|$)/i.test(pathname)) {
      return true;
    }
    return /^\/i\/(flow|grok|oauth|redirect|connect|bookmarks)(\/|$)/i.test(pathname);
  }

  function isShareablePath(pathname) {
    if (/^\/([^/]+|i\/web|i)\/status\/\d+(\/|$)/i.test(pathname)) return true;
    if (/^\/([^/]+\/article|i\/articles)\/\d+(\/|$)/i.test(pathname)) return true;
    if (/^\/i\/(spaces|lists|communities|broadcasts|events|moments)\/[^/]+(\/|$)/i.test(pathname)) return true;
    const m = pathname.match(/^\/([A-Za-z0-9_]{1,15})(?:\/(with_replies|highlights|media|likes))?\/?$/i);
    return Boolean(m && !RESERVED_ROOTS.has(m[1].toLowerCase()));
  }

  function cleanShareUrl(text) {
    if (typeof text !== "string" || !text || /\s/.test(text)) return text;

    let u;
    try {
      u = new URL(text);
    } catch {
      return text;
    }

    if (u.protocol !== "https:" && u.protocol !== "http:") return text;
    if (!/^(mobile\.)?(x|twitter)\.com$/i.test(u.hostname)) return text;
    if (!u.search) return text;
    if (isFunctionalPath(u.pathname)) return text;

    const hasShareParam = u.searchParams.has("s") || u.searchParams.has("t");
    if (!isShareablePath(u.pathname) && !hasShareParam) return text;

    u.search = "";
    return u.toString();
  }

  // navigator.clipboard.writeText のフック
  const clipProto = typeof Clipboard !== "undefined" ? Clipboard.prototype : null;
  const origWriteText = clipProto && clipProto.writeText;
  if (typeof origWriteText === "function") {
    clipProto.writeText = function writeText(text) {
      const next = isEnabled() ? cleanShareUrl(text) : text;
      return origWriteText.call(this, next);
    };
  }

  // document.execCommand("copy") フォールバックのフック
  let execCommandCopyDepth = 0;

  function getSelectedText() {
    const el = document.activeElement;
    if (el && (el.tagName === "TEXTAREA" || el.tagName === "INPUT")) {
      const start = typeof el.selectionStart === "number" ? el.selectionStart : 0;
      const end = typeof el.selectionEnd === "number" ? el.selectionEnd : 0;
      if (end > start) return el.value.slice(start, end);
    }
    return window.getSelection()?.toString() || "";
  }

  const dtProto = typeof DataTransfer !== "undefined" ? DataTransfer.prototype : null;
  const origSetData = dtProto && dtProto.setData;
  if (typeof origSetData === "function") {
    dtProto.setData = function setData(format, data) {
      if (execCommandCopyDepth > 0 && isEnabled() && (format === "text/plain" || format === "text")) {
        data = cleanShareUrl(data);
      }
      return origSetData.call(this, format, data);
    };
  }

  const origExecCommand = Document.prototype.execCommand;
  if (typeof origExecCommand === "function") {
    Document.prototype.execCommand = function execCommand(commandId) {
      const isCopy = String(commandId).toLowerCase() === "copy";
      if (isCopy) execCommandCopyDepth++;
      try {
        return origExecCommand.apply(this, arguments);
      } finally {
        if (isCopy) execCommandCopyDepth--;
      }
    };
  }

  document.addEventListener("copy", (e) => {
    if (execCommandCopyDepth <= 0 || !isEnabled() || e.defaultPrevented || !e.clipboardData) return;
    const raw = getSelectedText();
    const cleaned = cleanShareUrl(raw);
    if (cleaned !== raw) {
      e.clipboardData.setData("text/plain", cleaned);
      e.preventDefault();
    }
  }, false);
})();
