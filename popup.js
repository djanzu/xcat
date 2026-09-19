const DEFAULTS = { autoMerge: true, minQuality: 0.35, displayName: "large" };
const $ = (id) => document.getElementById(id);

chrome.storage.sync.get(DEFAULTS, (s) => {
  $("autoMerge").checked = s.autoMerge;
  $("minQuality").value = s.minQuality;
  $("thOut").textContent = s.minQuality;
  $("displayName").value = s.displayName;
});

$("autoMerge").addEventListener("change", (e) =>
  chrome.storage.sync.set({ autoMerge: e.target.checked }));
$("minQuality").addEventListener("input", (e) => {
  $("thOut").textContent = e.target.value;
  chrome.storage.sync.set({ minQuality: parseFloat(e.target.value) });
});
$("displayName").addEventListener("change", (e) =>
  chrome.storage.sync.set({ displayName: e.target.value }));
