// ============================================================
// Storage helpers — always read from storage, never cache.
// Service workers can be killed at any time.
//
// lockedTabs  (local)   tabId → lock data. Tab IDs are only valid for the
//                       current browser session.
// lockedUrls  (local)   normalized URL → lock data. Lets locks survive a
//                       browser restart, when every tab gets a new ID.
// restore     (session) { pending, tabIds, startedAt } for the current startup:
//                       pending = normalized URL → how many tabs may still
//                       take that URL's lock back; tabIds = tabs the browser
//                       created while restoring the session. Only those tabs
//                       can pick up a lock by URL. storage.session is wiped
//                       when the browser closes, so outside a restart nothing
//                       can.
// ============================================================

// Tabs created this long after startup count as restored by the browser;
// anything later was opened by the user.
const RESTORE_WINDOW_MS = 60_000;

// Every read-modify-write of the lock state runs through this queue. Event
// handlers fire concurrently (closing a window removes all its tabs at once),
// and without it each handler would overwrite the others' changes.
let _lockQueue = Promise.resolve();
function exclusive(fn) {
  const run = _lockQueue.then(() => fn(), () => fn());
  _lockQueue = run.catch(() => {});
  return run;
}

async function getRestoreState() {
  try {
    const { restore } = await chrome.storage.session.get('restore');
    return restore ?? null;
  } catch { return null; } // storage.session unavailable
}

async function setRestoreState(restore) {
  try { await chrome.storage.session.set({ restore }); } catch {}
}

// After a tab stops holding `normUrl`, point the persistent URL entry at
// another tab that still holds it, or drop it when none does. Mutates the
// objects passed in; the caller saves them.
function releaseUrl(lockedTabs, lockedUrls, normUrl) {
  const stillHeld = Object.values(lockedTabs).find(ld => normalizeUrl(ld.lockedUrl) === normUrl);
  if (stillHeld) lockedUrls[normUrl] = stillHeld;
  else delete lockedUrls[normUrl];
}

async function getLockData(tabId) {
  const { lockedTabs = {} } = await chrome.storage.local.get('lockedTabs');
  const data = lockedTabs[String(tabId)];
  if (!data) return null;
  if (!data.mode) data.mode = 'hard'; // migrate entries stored before the mode field existed
  return data;
}

async function setLockData(tabId, data) {
  const { lockedTabs = {}, lockedUrls = {} } = await chrome.storage.local.get(['lockedTabs', 'lockedUrls']);
  lockedTabs[String(tabId)] = data;
  lockedUrls[normalizeUrl(data.lockedUrl)] = data;
  await chrome.storage.local.set({ lockedTabs, lockedUrls });
}

async function lockTab(tabId, url, mode = 'hard', pageTitle = null) {
  let groupId = -1; // TAB_GROUP_ID_NONE
  let groupInfo = null;
  let index = null;
  try { index = (await chrome.tabs.get(tabId)).index; } catch {}
  if (chrome.tabGroups) {
    try {
      const tab = await chrome.tabs.get(tabId);
      groupId = tab.groupId ?? -1;
      if (groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE) {
        const group = await chrome.tabGroups.get(groupId);
        groupInfo = { color: group.color, title: group.title || '' };
      }
    } catch {}
  }
  const historyId = await addHistoryEntry({ url, mode, pageTitle, groupInfo });
  await setLockData(tabId, { lockedUrl: url, attemptedUrl: null, mode, rename: null, groupId, groupInfo, historyId, pageTitle, index });
}

async function unlockTab(tabId) {
  const { lockedTabs = {}, lockedUrls = {} } = await chrome.storage.local.get(['lockedTabs', 'lockedUrls']);
  const lockData = lockedTabs[String(tabId)];
  if (!lockData) return;
  await updateHistoryEntry(lockData.historyId, { unlockedAt: Date.now() });
  delete lockedTabs[String(tabId)];
  // Another tab may hold the same URL — its lock must keep surviving restarts.
  releaseUrl(lockedTabs, lockedUrls, normalizeUrl(lockData.lockedUrl));
  await chrome.storage.local.set({ lockedTabs, lockedUrls });
  try {
    await chrome.tabs.sendMessage(Number(tabId), { type: 'HIDE_OVERLAY' });
  } catch { /* tab may be gone or on a restricted page */ }
}

async function setAttemptedUrl(tabId, url) {
  const lockData = await getLockData(tabId);
  if (!lockData) return;
  lockData.attemptedUrl = url;
  await setLockData(tabId, lockData);
}

async function isTabLocked(tabId) {
  return !!(await getLockData(tabId));
}

// ============================================================
// Tab history — persistent log of every lock/unlock session
// ============================================================

const HISTORY_LIMIT = 1000;

function generateId() {
  return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

async function addHistoryEntry({ url, mode, pageTitle, groupInfo }) {
  const { tabHistory = [] } = await chrome.storage.local.get('tabHistory');
  const entry = {
    id: generateId(),
    url,
    pageTitle: pageTitle || null,
    rename: null,
    mode,
    groupInfo: groupInfo || null,
    lockedAt: Date.now(),
    unlockedAt: null,
  };
  tabHistory.unshift(entry);
  if (tabHistory.length > HISTORY_LIMIT) tabHistory.length = HISTORY_LIMIT;
  await chrome.storage.local.set({ tabHistory });
  return entry.id;
}

async function updateHistoryEntry(historyId, updates) {
  if (!historyId) return;
  const { tabHistory = [] } = await chrome.storage.local.get('tabHistory');
  const idx = tabHistory.findIndex(e => e.id === historyId);
  if (idx !== -1) {
    Object.assign(tabHistory[idx], updates);
    await chrome.storage.local.set({ tabHistory });
  }
}

// ============================================================
// URL helpers
// ============================================================

// Strip hash fragment for comparison — allows in-page anchor navigation.
// The redirect always uses the raw lockedUrl (with hash) to restore position.
function normalizeUrl(url) {
  try {
    const u = new URL(url);
    u.hash = '';
    return u.href;
  } catch {
    return url;
  }
}

function isLockableUrl(url) {
  return /^(https?|file):\/\//.test(url ?? '');
}

// ============================================================
// Icon drawing — used for both toolbar icon and favicon overlay
// ============================================================

function drawLockIcon(ctx, size, state) {
  const s = size;
  const isLocked   = state === 'locked';
  const isSoft     = state === 'soft';
  const isUnlocked = !isLocked && !isSoft;
  // White-filled lock for every state; the accent (border + shackle + keyhole)
  // signals the mode: hard = red, soft = yellow, unlocked = white with no border.
  const accent       = isLocked ? '#DC2626' : isSoft ? '#EAB308' : '#FFFFFF';
  const bodyColor    = '#FFFFFF';
  const shackleColor = accent;
  const keyholeColor = accent;
  const borderColor  = isUnlocked ? null : accent;

  ctx.clearRect(0, 0, s, s);

  // Drop shadow — keeps the icon readable on light toolbars
  ctx.shadowColor   = 'rgba(0,0,0,0.30)';
  ctx.shadowBlur    = s * 0.12;
  ctx.shadowOffsetY = s * 0.04;

  // Lock body — white fill, with a coloured border on the soft/hard locks
  const bw = s * 0.68;
  const bh = s * 0.50;
  const bx = (s - bw) / 2;
  const by = s * 0.44;
  const br = s * 0.09;
  ctx.beginPath();
  ctx.roundRect(bx, by, bw, bh, br);
  ctx.fillStyle = bodyColor;
  ctx.fill();

  ctx.shadowColor = 'transparent'; // clear shadow before detail layers

  if (borderColor) {
    ctx.strokeStyle = borderColor;
    ctx.lineWidth = Math.max(1.5, s * 0.08);
    ctx.stroke();
  }

  // Keyhole
  ctx.fillStyle = keyholeColor;
  const kr = bw * 0.12;
  const kx = s / 2;
  const ky = by + bh * 0.38;
  ctx.beginPath();
  ctx.arc(kx, ky, kr, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillRect(kx - kr * 0.65, ky, kr * 1.3, bh * 0.32);

  // Shackle
  const sw = bw * 0.52;
  const sh = s * 0.38;
  const sy = by + s * 0.02;
  ctx.strokeStyle = shackleColor;
  ctx.lineWidth = Math.max(2, s * 0.10);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.moveTo(s / 2 - sw / 2, sy);
  ctx.lineTo(s / 2 - sw / 2, sy - sh * 0.55);
  ctx.arc(s / 2, sy - sh * 0.55, sw / 2, Math.PI, 0);
  if (isLocked) {
    ctx.lineTo(s / 2 + sw / 2, sy);
  } else {
    ctx.lineTo(s / 2 + sw / 2, sy - sh * 0.40);
  }
  ctx.stroke();
}

// ============================================================
// Toolbar icon — set per-tab via OffscreenCanvas
// ============================================================

function renderIconImageData(state) {
  const imageData = {};
  for (const size of [16, 32, 48, 128]) {
    const canvas = new OffscreenCanvas(size, size);
    const ctx = canvas.getContext('2d');
    drawLockIcon(ctx, size, state);
    imageData[size] = ctx.getImageData(0, 0, size, size);
  }
  return imageData;
}

// Set the GLOBAL default toolbar icon (no tabId). The manifest's default_icon
// points at static PNGs from the old cyan design, which flash before a per-tab
// icon is drawn. Overriding the default at runtime makes every tab show the
// current 'unlocked' design instead.
async function setDefaultIcon() {
  try {
    await chrome.action.setIcon({ imageData: renderIconImageData('unlocked') });
  } catch { /* canvas/action unavailable */ }
}

async function updateToolbarIcon(tabId) {
  try {
    const lockData = await getLockData(tabId);
    const state = lockData?.mode === 'hard' ? 'locked'
                : lockData?.mode === 'soft' ? 'soft'
                : 'unlocked';
    await chrome.action.setIcon({ imageData: renderIconImageData(state), tabId });
    await chrome.action.setTitle({
      title: state === 'locked' ? 'Tab Anchor — Hard locked (click to unlock)'
           : state === 'soft'   ? 'Tab Anchor — Soft locked (click for hard lock)'
           : 'Tab Anchor — click to lock this tab',
      tabId
    });
  } catch { /* tab may be closed or on a restricted page */ }
}

// ============================================================
// Favicon lock overlay — composites a lock badge onto the
// page's existing favicon and returns it as a data URL.
// Called by the GET_FAVICON_DATA message handler.
// ============================================================

const _faviconCache = new Map();

// Badge styling per lock mode (same corner; distinguished by colour + shackle):
//  - hard: solid red,    white shackle, CLOSED  (strong, enforced lock)
//  - soft: solid yellow, white shackle, OPEN    (loose, advisory lock)
const BADGE_STYLE = {
  hard: { body: '#DC2626', shackle: '#FFFFFF', corner: 'br', open: false },
  soft: { body: '#EAB308', shackle: '#FFFFFF', corner: 'br', open: true  },
};

async function generateLockedFavicon(originalFaviconUrl, mode = 'hard') {
  const style = BADGE_STYLE[mode] ?? BADGE_STYLE.hard;
  const cacheKey = `${mode}|${originalFaviconUrl ?? ''}`;
  if (_faviconCache.has(cacheKey)) {
    return _faviconCache.get(cacheKey);
  }

  // We can only badge a favicon we can actually draw. If the real icon can't be
  // fetched/decoded (e.g. some .ico files, or no URL available), return null so
  // the content script leaves the page's own favicon untouched — never replace a
  // real logo with a blank placeholder.
  if (!originalFaviconUrl) return null;

  let bitmap;
  try {
    const response = await fetch(originalFaviconUrl);
    const blob = await response.blob();
    bitmap = await createImageBitmap(blob);
  } catch {
    return null;
  }

  const size = 32;
  const canvas = new OffscreenCanvas(size, size);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bitmap, 0, 0, size, size);

  // Badge corner — left or right edge depending on mode
  const bs = 18;
  const bx = style.corner === 'bl' ? 0 : size - bs;
  const by = size - bs;

  // Semi-transparent dark backdrop for contrast against any favicon
  ctx.fillStyle = 'rgba(0,0,0,0.55)';
  ctx.beginPath();
  ctx.arc(bx + bs / 2, by + bs / 2, bs / 2, 0, Math.PI * 2);
  ctx.fill();

  // Mini lock body
  ctx.fillStyle = style.body;
  ctx.beginPath();
  ctx.roundRect(bx + 3.5, by + 8.5, 11, 8, 2);
  ctx.fill();

  // Mini shackle — closed (full arc down both sides) for hard,
  // open (right leg lifted) for soft.
  ctx.strokeStyle = style.shackle;
  ctx.lineWidth = 2.2;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  if (style.open) {
    // Open padlock: left leg meets the body, arch over, right leg left hanging
    // in the air (a visible gap above the body) so the lock reads as unlatched.
    ctx.moveTo(bx + 5, by + 8.5);
    ctx.lineTo(bx + 5, by + 6.5);
    ctx.arc(bx + 9, by + 6.5, 4, Math.PI, 0);
    // current point is the right end of the arch — no downstroke to the body
  } else {
    // Closed padlock: symmetric arch landing on the body on both sides
    ctx.moveTo(bx + 5, by + 8.5);
    ctx.lineTo(bx + 5, by + 6.5);
    ctx.arc(bx + 9, by + 6.5, 4, Math.PI, 0);
    ctx.lineTo(bx + 13, by + 8.5);
  }
  ctx.stroke();

  const blob = await canvas.convertToBlob({ type: 'image/png' });
  const dataUrl = await new Promise((resolve) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(reader.result);
    reader.readAsDataURL(blob);
  });
  _faviconCache.set(cacheKey, dataUrl);
  return dataUrl;
}

// Tell the content script to apply or remove the favicon overlay.
async function notifyFaviconState(tabId) {
  try {
    const lockData = await getLockData(tabId);
    if (lockData) {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      await chrome.tabs.sendMessage(tabId, {
        type: 'APPLY_LOCK_FAVICON',
        mode: lockData.mode,
        favIconUrl: tab?.favIconUrl || null,
      });
    } else {
      await chrome.tabs.sendMessage(tabId, { type: 'REMOVE_LOCK_FAVICON' });
    }
  } catch { /* content script not available on this tab */ }
}

// ============================================================
// Context menu
// ============================================================

// "tab" context (right-click on tab strip) is Firefox-only.
// Chrome validates context values in its bindings layer before JS can catch
// the error, so we must branch before calling contextMenus.create.
const IS_FIREFOX = navigator.userAgent.includes('Firefox');

function setupContextMenus() {
  // Chrome supports 'action' (extension icon right-click); Firefox does not.
  // Firefox supports 'tab' (tab-strip right-click); Chrome validates against
  // the bindings layer before JS can catch it, so we must branch.
  const contexts = IS_FIREFOX ? ['page', 'tab'] : ['page', 'action'];
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'toggleLock',     title: 'Lock Tab',          contexts });
    chrome.contextMenus.create({ id: 'toggleSoftLock', title: 'Soft Lock Tab',     contexts });
    chrome.contextMenus.create({ id: 'goToPinnedUrl',  title: 'Go to Pinned URL',  contexts, enabled: false });
    chrome.contextMenus.create({ id: 'renameTab',      title: 'Rename Tab',        contexts });
    chrome.contextMenus.create({ id: 'sep-history',    type: 'separator',          contexts });
    chrome.contextMenus.create({ id: 'openHistory',    title: 'Tab History',       contexts });
  });
}

async function updateContextMenuTitles(tabId) {
  try {
    const lockData = await getLockData(tabId);
    chrome.contextMenus.update('toggleLock',     { title: lockData?.mode === 'hard' ? 'Unlock Tab'       : 'Lock Tab'      });
    chrome.contextMenus.update('toggleSoftLock', { title: lockData?.mode === 'soft' ? 'Remove Soft Lock' : 'Soft Lock Tab' });
    chrome.contextMenus.update('goToPinnedUrl',  { enabled: !!lockData?.lockedUrl });
    chrome.contextMenus.update('renameTab',      { title: lockData?.rename          ? 'Clear Tab Name'  : 'Rename Tab'    });
  } catch { /* context menus may not be ready yet */ }
}

// ============================================================
// Core toggle — shared by icon click and context menu
// ============================================================

async function toggleLock(tabId, url, pageTitle = null) {
  const lockData = await getLockData(tabId);
  if (lockData?.mode === 'hard') {
    await unlockTab(tabId);
  } else {
    if (lockData) await unlockTab(tabId); // remove soft lock before applying hard lock
    await lockTab(tabId, url, 'hard', pageTitle);
  }
  await updateToolbarIcon(tabId);
  await notifyFaviconState(tabId);
  await updateContextMenuTitles(tabId);
}

// ============================================================
// Startup reconciliation — handles cases where the service
// worker was killed while tabs were still locked.
// ============================================================

async function reconcileLockedTabs() {
  // At browser startup the previous session's tab IDs are meaningless — and on
  // some browsers (Firefox) they are reused for *different* restored tabs. So we
  // must NOT trust the old lockedTabs keys: doing so makes a tab appear locked to
  // another tab's URL. Discard all tab-ID bindings and rebuild them purely by
  // matching each live tab's actual URL against the persistent lockedUrls index.
  const { lockedTabs = {}, lockedUrls = {} } = await chrome.storage.local.get(['lockedTabs', 'lockedUrls']);

  // How many tabs held each URL when the browser last ran: exactly that many
  // restored tabs may take the lock back. A tab that merely shows the same URL
  // (one that was never locked) stays unlocked.
  const pending = {};
  for (const ld of Object.values(lockedTabs)) {
    const normUrl = normalizeUrl(ld.lockedUrl);
    if (lockedUrls[normUrl]) pending[normUrl] = (pending[normUrl] ?? 0) + 1;
  }
  // A URL whose tab wasn't restored last session keeps one slot.
  for (const normUrl of Object.keys(lockedUrls)) pending[normUrl] ??= 1;

  const startedAt = Date.now();
  const rebuilt = {};
  const tabIds = [];
  const tabs = await chrome.tabs.query({});
  for (const tab of tabs) {
    if (tab.id == null) continue;
    tabIds.push(tab.id);
    const url = tab.url || tab.pendingUrl;
    if (!url) continue; // not known yet — recovered on page load instead
    const normUrl = normalizeUrl(url);
    if (!(pending[normUrl] > 0)) continue;
    rebuilt[String(tab.id)] = await adoptStoredLock(lockedUrls[normUrl]);
    pending[normUrl]--;
  }

  // Replace stale tab-ID bindings wholesale. Tabs not covered here (lazy-loaded
  // on restore) take their slot later through recoverLockByUrl.
  await chrome.storage.local.set({ lockedTabs: rebuilt });
  await setRestoreState({
    pending: Object.fromEntries(Object.entries(pending).filter(([, n]) => n > 0)),
    tabIds,
    startedAt,
  });
}

// Session restore can keep creating tabs after onStartup; those count too.
chrome.tabs.onCreated.addListener((tab) => exclusive(async () => {
  const restore = await getRestoreState();
  if (!restore || Date.now() - restore.startedAt > RESTORE_WINDOW_MS) return;
  if (restore.tabIds.includes(tab.id)) return;
  restore.tabIds.push(tab.id);
  await setRestoreState(restore);
}));

// Lock data for a tab taking over a stored lock, with a fresh history entry
// (the stored one belongs to the previous session's tab).
async function adoptStoredLock(stored) {
  const historyId = await addHistoryEntry({
    url: stored.lockedUrl,
    mode: stored.mode,
    pageTitle: stored.pageTitle ?? null,
    groupInfo: stored.groupInfo ?? null,
  });
  // Clear transient flags — the tab is sitting at its locked URL, so there's
  // no pending navigation or close warning.
  return { ...stored, historyId, attemptedUrl: null, showCloseWarning: false };
}

async function updateAllTabIcons() {
  const tabs = await chrome.tabs.query({});
  for (const tab of tabs) {
    if (tab.id != null) await updateToolbarIcon(tab.id);
  }
}

// ============================================================
// URL-based lock recovery after a browser restart.
//
// reconcileLockedTabs can't see every restored tab's URL (Chrome lazy-loads
// restored tabs), so a restored tab also claims its lock when its page loads.
// It may only do so while the URL still has a restore slot from this
// startup: a lock never moves to another tab just because it shows the
// same URL while the browser is running.
// ============================================================

async function recoverLockByUrl(tabId, url) {
  if (tabId == null || !url) return null;
  const normUrl = normalizeUrl(url);
  const restore = await getRestoreState();
  if (!restore || !restore.tabIds.includes(tabId)) return null; // opened by the user
  if (!(restore.pending[normUrl] > 0)) return null;

  const { lockedUrls = {} } = await chrome.storage.local.get('lockedUrls');
  const stored = lockedUrls[normUrl];
  if (!stored) return null; // unlocked meanwhile

  // GET_LOCK_STATUS and onUpdated both call this; whichever ran first wins.
  const existing = await getLockData(tabId);
  if (existing) return existing;

  const recovered = await adoptStoredLock(stored);
  restore.pending[normUrl]--;
  if (restore.pending[normUrl] <= 0) delete restore.pending[normUrl];
  await setRestoreState(restore);
  await setLockData(tabId, recovered);
  await updateToolbarIcon(tabId);
  await updateContextMenuTitles(tabId);
  return recovered;
}

// ============================================================
// Hard-lock navigation handling — shared by the content-script
// click interception and the onUpdated fallback.
// ============================================================

async function getLinkBehavior() {
  const { settings = {} } = await chrome.storage.local.get('settings');
  return settings.linkBehavior ?? 'block';
}

// tabId → { url, at } of the last navigation we intercepted. A redirect chain
// (or a click caught by both paths) must not open the same link twice.
const _recentIntercepts = new Map();

function isDuplicateIntercept(tabId, url) {
  const prev = _recentIntercepts.get(tabId);
  const now = Date.now();
  _recentIntercepts.set(tabId, { url, at: now });
  return !!prev && prev.url === url && now - prev.at < 2000;
}

// `tab` is the locked tab. `alreadyNavigating` is true when the tab has
// already started leaving its pinned URL (onUpdated fallback) and must be sent
// back; false when the content script cancelled the click before it navigated.
async function handleLockedNavigation(tab, url, lockData, { alreadyNavigating }) {
  const tabId = tab.id;
  const linkBehavior = await getLinkBehavior();

  if (alreadyNavigating) {
    chrome.tabs.update(tabId, { url: lockData.lockedUrl }).catch(() => {});
  }

  if (linkBehavior === 'block') {
    // Record the attempted URL (powers "Unlock & Go") and show the banner.
    await setAttemptedUrl(tabId, url);
    try {
      await chrome.tabs.sendMessage(tabId, { type: 'SHOW_WARNING', attemptedUrl: url, lockedUrl: lockData.lockedUrl });
    } catch { /* page is mid-navigation — Phase 2 / GET_LOCK_STATUS will show it */ }
    return;
  }

  await openLinkInNewTab(tab, url, lockData, linkBehavior);
}

async function openLinkInNewTab(sourceTab, url, lockData, linkBehavior) {
  let newTab;
  try {
    newTab = await chrome.tabs.create({
      url,
      windowId: sourceTab.windowId,
      index: sourceTab.index + 1,
      openerTabId: sourceTab.id,
    });
  } catch { return; }

  if (!chrome.tabGroups) return;
  const NONE = chrome.tabGroups.TAB_GROUP_ID_NONE;
  // Prefer the live group of the tab over the stored one.
  const groupId = sourceTab.groupId ?? lockData.groupId ?? NONE;
  try {
    if (linkBehavior === 'new-tab-same-group') {
      if (groupId !== NONE && newTab.groupId !== groupId) {
        await chrome.tabs.group({ tabIds: [newTab.id], groupId });
      }
    } else if (newTab.groupId != null && newTab.groupId !== NONE) {
      // Inserting next to a grouped tab can auto-join that group — honour "no group".
      await chrome.tabs.ungroup(newTab.id);
    }
  } catch { /* group gone or API unsupported */ }
}

// ============================================================
// Event listeners
// ============================================================

chrome.runtime.onInstalled.addListener(async () => {
  setupContextMenus();
  await setDefaultIcon();
  await updateAllTabIcons();
});

chrome.runtime.onStartup.addListener(async () => {
  setupContextMenus();
  await setDefaultIcon();
  await exclusive(reconcileLockedTabs);
  await updateAllTabIcons();
});

// Icon click cycles: unlocked → soft lock → hard lock → unlocked
chrome.action.onClicked.addListener((tab) => exclusive(async () => {
  if (!isLockableUrl(tab.url)) return;
  const lockData = await getLockData(tab.id);
  console.log('[TabAnchor] icon click, mode=', lockData?.mode ?? 'none');

  if (!lockData) {
    console.log('[TabAnchor] → soft locking');
    await lockTab(tab.id, tab.url, 'soft', tab.title);
    try {
      await chrome.tabs.sendMessage(tab.id, { type: 'SHOW_SOFT_CHIP', lockedUrl: tab.url, atHome: true });
    } catch {}
  } else if (lockData.mode === 'soft') {
    console.log('[TabAnchor] → switching to hard');
    await unlockTab(tab.id);
    await lockTab(tab.id, tab.url, 'hard', tab.title);
  } else {
    console.log('[TabAnchor] → unlocking (was hard)');
    await unlockTab(tab.id); // hard → unlocked
  }

  await updateToolbarIcon(tab.id);
  await notifyFaviconState(tab.id);
  await updateContextMenuTitles(tab.id);
}));

// Right-click tab strip menu
chrome.contextMenus.onClicked.addListener((info, tab) => exclusive(async () => {
  if (info.menuItemId === 'openHistory') {
    chrome.runtime.openOptionsPage();
    return;
  }

  if (!isLockableUrl(tab.url)) return;

  if (info.menuItemId === 'toggleLock') {
    await toggleLock(tab.id, tab.url, tab.title);

  } else if (info.menuItemId === 'toggleSoftLock') {
    const lockData = await getLockData(tab.id);
    if (lockData?.mode === 'soft') {
      await unlockTab(tab.id); // unlockTab sends HIDE_OVERLAY which hides the chip
    } else {
      if (lockData) await unlockTab(tab.id); // remove any existing hard lock first
      await lockTab(tab.id, tab.url, 'soft', tab.title);
      // Page is already loaded — show the chip immediately without waiting for a page event
      try {
        await chrome.tabs.sendMessage(tab.id, {
          type: 'SHOW_SOFT_CHIP',
          lockedUrl: tab.url,
          atHome: true
        });
      } catch {}
    }
    await updateToolbarIcon(tab.id);
    await notifyFaviconState(tab.id);
    await updateContextMenuTitles(tab.id);

  } else if (info.menuItemId === 'goToPinnedUrl') {
    const lockData = await getLockData(tab.id);
    if (lockData?.lockedUrl) chrome.tabs.update(tab.id, { url: lockData.lockedUrl });

  } else if (info.menuItemId === 'renameTab') {
    let lockData = await getLockData(tab.id);
    if (!lockData) {
      await lockTab(tab.id, tab.url, 'hard', tab.title);
      await updateToolbarIcon(tab.id);
      await notifyFaviconState(tab.id);
      lockData = await getLockData(tab.id);
    }
    if (lockData.rename) {
      lockData.rename = null;
      await setLockData(tab.id, lockData);
      try { await chrome.tabs.sendMessage(tab.id, { type: 'APPLY_RENAME', name: null }); } catch {}
    } else {
      try { await chrome.tabs.sendMessage(tab.id, { type: 'SHOW_RENAME_DIALOG' }); } catch {}
    }
    await updateContextMenuTitles(tab.id);
  }
}));

// Update toolbar icon and menu titles whenever the active tab changes
chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  await updateToolbarIcon(tabId);
  await updateContextMenuTitles(tabId);
});

// Navigation interception — the core of the extension
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => exclusive(async () => {
  // Sync group membership whenever a locked tab is moved in/out of a group
  if (chrome.tabGroups && 'groupId' in changeInfo) {
    const lockData = await getLockData(tabId);
    if (lockData) {
      lockData.groupId = changeInfo.groupId;
      lockData.groupInfo = null;
      if (changeInfo.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE) {
        try {
          const group = await chrome.tabGroups.get(changeInfo.groupId);
          lockData.groupInfo = { color: group.color, title: group.title || '' };
        } catch {}
      }
      await setLockData(tabId, lockData);
    }
  }

  // Phase 1 — URL is changing: intercept if the tab is hard-locked.
  // This is the FALLBACK path. Link clicks are normally caught earlier by the
  // content script (LOCKED_LINK_CLICK), before the tab navigates at all. By the
  // time onUpdated reports a new URL the navigation has already started, so the
  // only remedy here is to send the tab back to its pinned URL — which reloads it.
  // It still catches what the content script can't: form posts, scripted
  // location changes, typed URLs, history.pushState in SPAs.
  if (changeInfo.url) {
    const lockData = await getLockData(tabId);
    if (!lockData) return;
    // Allow navigation if the URL (ignoring hash) matches the lock target
    if (normalizeUrl(changeInfo.url) === normalizeUrl(lockData.lockedUrl)) return;
    // Soft lock: allow navigation freely — chip is updated in Phase 2
    if (lockData.mode !== 'hard') return;
    // Redirect chains can report several URLs for one navigation — handle once.
    if (isDuplicateIntercept(tabId, changeInfo.url)) return;
    console.log('[TabAnchor] Phase1 intercept', { tabId, url: changeInfo.url });
    await handleLockedNavigation(tab, changeInfo.url, lockData, { alreadyNavigating: true });
    return;
  }

  // Phase 2 — Page fully loaded
  if (changeInfo.status === 'complete') {
    let lockData = await getLockData(tabId);

    // Self-heal after a browser restart: if this tab lost its lock entry (new
    // tab ID) but its URL is still in the persistent lockedUrls index, rebind it.
    // The content script's GET_LOCK_STATUS also recovers — whichever runs first
    // wins; the second sees the lock already set and skips (no duplicate history).
    if (!lockData && tab.url) {
      lockData = await recoverLockByUrl(tabId, tab.url);
    }

    if (!lockData) return;
    console.log('[TabAnchor] Phase2 complete', { tabId, mode: lockData.mode, attemptedUrl: lockData.attemptedUrl });
    // Keep the toolbar icon in sync (catches tabs loaded before activation)
    await updateToolbarIcon(tabId);
    // Notify the user if this tab was just recreated after being closed
    if (lockData.showCloseWarning) {
      lockData.showCloseWarning = false;
      await setLockData(tabId, lockData);
      try { await chrome.tabs.sendMessage(tabId, { type: 'SHOW_CLOSE_WARNING' }); } catch {}
    }
    if (lockData.mode === 'hard' && lockData.attemptedUrl) {
      try {
        await chrome.tabs.sendMessage(tabId, {
          type: 'SHOW_WARNING',
          attemptedUrl: lockData.attemptedUrl,
          lockedUrl: lockData.lockedUrl
        });
        console.log('[TabAnchor] Phase2 SHOW_WARNING sent');
      } catch (e) {
        console.log('[TabAnchor] Phase2 SHOW_WARNING failed', e?.message);
      }
    } else if (lockData.mode === 'soft') {
      const atHome = normalizeUrl(tab.url) === normalizeUrl(lockData.lockedUrl);
      try {
        await chrome.tabs.sendMessage(tabId, {
          type: 'SHOW_SOFT_CHIP',
          lockedUrl: lockData.lockedUrl,
          atHome
        });
      } catch {}
    }
    if (lockData.rename) {
      try {
        await chrome.tabs.sendMessage(tabId, { type: 'APPLY_RENAME', name: lockData.rename });
      } catch {}
    }
  }
}));

// When a window with locked tabs closes, wait this long before deciding it
// was only that window (lock released) and not the whole browser quitting
// (lock kept for restore). On quit the worker is torn down before the timer
// fires, which leaves the lock in place — the safe outcome.
const WINDOW_CLOSE_GRACE_MS = 1500;

// The window holding these locks was closed while the browser kept running:
// the tabs are gone for good, so release their URLs. Without this, the next
// tab opened at such a URL would come back locked after a restart.
async function releaseClosedWindowLocks(closedLocks) {
  let windows = [];
  try { windows = await chrome.windows.getAll({ windowTypes: ['normal'] }); } catch {}
  if (windows.length === 0) return; // browser is shutting down — keep for restore

  await exclusive(async () => {
    const { lockedTabs = {}, lockedUrls = {} } = await chrome.storage.local.get(['lockedTabs', 'lockedUrls']);
    for (const ld of closedLocks) {
      await updateHistoryEntry(ld.historyId, { unlockedAt: Date.now() });
      releaseUrl(lockedTabs, lockedUrls, normalizeUrl(ld.lockedUrl));
    }
    await chrome.storage.local.set({ lockedUrls });
  });
}

let _closedWindowLocks = [];
let _closedWindowTimer = null;

// Record each locked tab's current position so a closed tab can be reopened in
// the same spot (removeInfo does not include the tab's index).
async function refreshLockedTabIndexes() {
  // Query live tabs first so the storage read-modify-write below has no awaits
  // in between; a stale write would clobber concurrent lock updates.
  const indexById = new Map((await chrome.tabs.query({})).map(t => [String(t.id), t.index]));
  const { lockedTabs = {} } = await chrome.storage.local.get('lockedTabs');
  let changed = false;
  for (const [idStr, ld] of Object.entries(lockedTabs)) {
    const index = indexById.get(idStr);
    if (index != null && ld.index !== index) {
      ld.index = index;
      changed = true;
    }
  }
  if (changed) await chrome.storage.local.set({ lockedTabs });
}

for (const evt of ['onCreated', 'onMoved', 'onAttached', 'onDetached', 'onActivated']) {
  chrome.tabs[evt].addListener(() => { refreshLockedTabIndexes().catch(() => {}); });
}
// Backfill positions for locks created before indexes were tracked, and after
// the service worker restarts.
refreshLockedTabIndexes().catch(() => {});

// When a tab is closed, clean up state.
// For locked tabs (hard or soft), reopen the tab at the pinned URL (unless the whole window is closing).
chrome.tabs.onRemoved.addListener((tabId, removeInfo) => exclusive(async () => {
  _recentIntercepts.delete(tabId);
  const { lockedTabs = {} } = await chrome.storage.local.get('lockedTabs');
  const lockData = lockedTabs[String(tabId)];
  if (!lockData) {
    // A neighbouring tab closed — positions of locked tabs shift
    refreshLockedTabIndexes().catch(() => {});
    return;
  }

  delete lockedTabs[String(tabId)];
  await chrome.storage.local.set({ lockedTabs });
  // lockedUrls stays for now: the tab is either reopened below (closing one
  // tab), or its window closed and releaseClosedWindowLocks decides.

  if (removeInfo.isWindowClosing) {
    // Batch every tab of the closing window into one deferred check.
    _closedWindowLocks.push(lockData);
    clearTimeout(_closedWindowTimer);
    _closedWindowTimer = setTimeout(() => {
      const batch = _closedWindowLocks;
      _closedWindowLocks = [];
      releaseClosedWindowLocks(batch).catch(() => {});
    }, WINDOW_CLOSE_GRACE_MS);
    return;
  }

  try {
    const newTab = await chrome.tabs.create({
      url: lockData.lockedUrl,
      windowId: removeInfo.windowId,
      ...(lockData.index != null ? { index: lockData.index } : {}),
    });
    await lockTab(newTab.id, lockData.lockedUrl, lockData.mode);

    // Restore rename and group into the new lock entry
    const ld = await getLockData(newTab.id);
    if (lockData.rename) ld.rename = lockData.rename;
    ld.showCloseWarning = true;

    if (chrome.tabGroups && lockData.groupId != null && lockData.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE) {
      try {
        // Group still exists — add the new tab to it
        await chrome.tabs.group({ tabIds: [newTab.id], groupId: lockData.groupId });
        ld.groupId = lockData.groupId;
        ld.groupInfo = lockData.groupInfo;
      } catch {
        // Group was deleted (last tab in it) — recreate with same colour/title
        const newGroupId = await chrome.tabs.group({ tabIds: [newTab.id] });
        if (lockData.groupInfo) {
          await chrome.tabGroups.update(newGroupId, {
            color: lockData.groupInfo.color,
            title: lockData.groupInfo.title,
          });
        }
        ld.groupId = newGroupId;
        ld.groupInfo = lockData.groupInfo;
      }
    }

    await setLockData(newTab.id, ld);
    await updateToolbarIcon(newTab.id);
    await updateContextMenuTitles(newTab.id);
  } catch { /* window may have already closed */ }
}));

// ============================================================
// Message handler — from content.js
// ============================================================

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // Favicon compositing only reads lock state and can be slow (network fetch),
  // so it skips the queue; everything else may write and goes through it.
  const run = msg.type === 'GET_FAVICON_DATA'
    ? handleMessage(msg, sender)
    : exclusive(() => handleMessage(msg, sender));
  run
    .then(sendResponse)
    .catch(() => sendResponse({ error: true }));
  return true; // keep message channel open for async response
});

async function handleMessage(msg, sender) {
  const senderTabId = sender.tab?.id;

  switch (msg.type) {
    case 'GET_LOCK_STATUS': {
      const tabId = msg.tabId ?? senderTabId;
      let lockData = await getLockData(tabId);
      // Self-heal after a browser restart: if this tab has no lock entry but its
      // URL is in the persistent lockedUrls index, rebind the lock to this tab.
      if (!lockData) {
        const url = msg.url ?? sender.tab?.url ?? sender.url ?? null;
        lockData = await recoverLockByUrl(tabId, url);
      }
      const tab = lockData ? await chrome.tabs.get(tabId).catch(() => null) : null;
      return {
        locked: !!lockData,
        mode: lockData?.mode ?? null,
        lockedUrl: lockData?.lockedUrl ?? null,
        attemptedUrl: lockData?.attemptedUrl ?? null,
        rename: lockData?.rename ?? null,
        favIconUrl: tab?.favIconUrl || null,
      };
    }

    case 'UNLOCK_AND_CONTINUE': {
      const lockData = await getLockData(senderTabId);
      const target = lockData?.attemptedUrl;
      await unlockTab(senderTabId);
      await updateToolbarIcon(senderTabId);
      await updateContextMenuTitles(senderTabId);
      if (target) chrome.tabs.update(senderTabId, { url: target });
      return { ok: true };
    }

    case 'LOCKED_LINK_CLICK': {
      // The content script already cancelled the click, so the tab never left
      // its pinned URL — no redirect (and no reload) needed.
      const lockData = await getLockData(senderTabId);
      if (!lockData || lockData.mode !== 'hard' || !msg.url || !sender.tab) return { ok: false };
      if (isDuplicateIntercept(senderTabId, msg.url)) return { ok: true };
      await handleLockedNavigation(sender.tab, msg.url, lockData, { alreadyNavigating: false });
      return { ok: true };
    }

    case 'DISMISS_WARNING': {
      await setAttemptedUrl(senderTabId, null);
      return { ok: true };
    }

    case 'GET_FAVICON_DATA': {
      // Fall back to the sender tab's actual lock mode if the caller didn't specify.
      const mode = msg.mode ?? (await getLockData(msg.tabId ?? senderTabId))?.mode ?? 'hard';
      const dataUrl = await generateLockedFavicon(msg.originalFaviconUrl ?? null, mode);
      return { faviconDataUrl: dataUrl };
    }

    case 'SET_RENAME': {
      const lockData = await getLockData(senderTabId);
      if (!lockData) return { ok: false };
      lockData.rename = msg.name || null;
      await setLockData(senderTabId, lockData);
      await updateHistoryEntry(lockData.historyId, { rename: lockData.rename });
      await updateContextMenuTitles(senderTabId);
      return { ok: true };
    }

    case 'GO_BACK_TO_LOCKED': {
      const lockData = await getLockData(senderTabId);
      if (lockData?.lockedUrl) chrome.tabs.update(senderTabId, { url: lockData.lockedUrl });
      return { ok: true };
    }

    case 'REMOVE_SOFT_LOCK': {
      await unlockTab(senderTabId);
      await updateToolbarIcon(senderTabId);
      await updateContextMenuTitles(senderTabId);
      return { ok: true };
    }
  }

  return { ok: false };
}
