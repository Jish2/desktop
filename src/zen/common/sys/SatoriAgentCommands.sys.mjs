// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/.

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  BrowserWindowTracker: "resource:///modules/BrowserWindowTracker.sys.mjs",
  SessionStore:
    "moz-src:///browser/components/sessionstore/SessionStore.sys.mjs",
});

const DAY = 86400000;
const MAX_IDS = 256;
const fallbackIds = new WeakMap();

class SatoriAgentError extends Error {
  name = "SatoriAgentError";
}

function requireArgument(test, message) {
  if (!test) {
    throw new SatoriAgentError(message);
  }
}

function text(value, name, limit = 256) {
  requireArgument(
    typeof value === "string" && value.trim() && value.length <= limit,
    `Expected a non-empty ${name} (up to ${limit} characters).`
  );
  return value.trim();
}

function isWebURL(url) {
  return /^https?:\/\//i.test(url);
}

function isEligible(tab) {
  return (
    tab.isConnected &&
    !tab.closing &&
    tab.linkedBrowser &&
    !tab.hasAttribute("zen-empty-tab") &&
    !tab.hasAttribute("zen-glance-tab") &&
    !tab.hasAttribute("glance-id") &&
    tab !== tab.documentGlobal.FirefoxViewHandler.tab
  );
}

function tabURL(tab) {
  const browser = tab.linkedBrowser;
  if (!tab.linkedPanel || tab.hasAttribute("pending")) {
    const url = browser.registeredOpenURI?.spec;
    if (url && url !== "about:blank") {
      return url;
    }
    const state = JSON.parse(lazy.SessionStore.getTabState(tab));
    const entry = state.entries?.[(state.index || state.entries.length) - 1];
    if (entry?.url) {
      return entry.url;
    }
  }
  return browser.currentURI?.spec ?? null;
}

function tabId(tab) {
  if (!tab.id && !fallbackIds.has(tab)) {
    fallbackIds.set(tab, Services.uuid.generateUUID().toString().slice(1, -1));
  }
  return fallbackIds.get(tab) ?? tab.id;
}

function describeTab(tab) {
  const win = tab.documentGlobal;
  const essential = tab.hasAttribute("zen-essential");
  const space = essential
    ? null
    : win.gZenWorkspaces.getWorkspaceFromId(
        tab.getAttribute("zen-workspace-id")
      );
  const folder = tab.closest("zen-folder");
  return {
    id: tabId(tab),
    window: lazy.SessionStore.getWindowId(win),
    title: tab.label,
    url: tabURL(tab),
    space: space?.name ?? null,
    spaceId: space?.uuid ?? null,
    containerId: tab.userContextId,
    pinned: tab.pinned,
    essential,
    folder: folder ? { id: folder.id, name: folder.label } : null,
    lastAccessed: tab.lastAccessed ?? null,
    loaded: !!tab.linkedPanel && !tab.hasAttribute("pending"),
    active: tab.selected || tab.multiselected,
  };
}

function regularWindows() {
  return lazy.BrowserWindowTracker.getOrderedWindows({ private: false }).filter(
    win =>
      !win.closed &&
      !win.closing &&
      win.toolbar.visible &&
      win.gZenStartup?.isReady &&
      win.gZenWorkspaces?.workspaceEnabled
  );
}

function collectTabs(windows) {
  const byId = new Map();
  for (const win of windows) {
    for (const tab of win.gZenWorkspaces.allStoredTabs.filter(isEligible)) {
      const id = tabId(tab);
      const replica = byId.get(id);
      if (replica) {
        replica.tabs.push(tab);
        if (
          !replica.tab.selected &&
          (tab.selected || tab._zenContentsVisible)
        ) {
          replica.tab = tab;
        }
      } else {
        byId.set(id, { tab, tabs: [tab] });
      }
    }
  }
  return byId;
}

function listSpaces(windows) {
  const spaces = new Map();
  for (const win of windows) {
    for (const space of win.gZenWorkspaces.getWorkspaces()) {
      if (!spaces.has(space.uuid)) {
        spaces.set(space.uuid, {
          id: space.uuid,
          name: space.name,
          containerId: space.containerTabId,
          windows: [],
          activeIn: [],
        });
      }
      const info = spaces.get(space.uuid);
      const id = lazy.SessionStore.getWindowId(win);
      info.windows.push(id);
      if (win.gZenWorkspaces.activeWorkspace === space.uuid) {
        info.activeIn.push(id);
      }
    }
  }
  return [...spaces.values()];
}

function resolveSpace(spaces, value) {
  const name = text(value, "Space name or ID");
  const exact = spaces.find(space => space.id === name);
  if (exact) {
    return exact;
  }
  const matches = spaces.filter(
    space => space.name.toLowerCase() === name.toLowerCase()
  );
  requireArgument(
    matches.length < 2,
    "Multiple Spaces have that name. Use a Space ID from `satori spaces`."
  );
  return matches[0];
}

function findTabs(byId, ids) {
  requireArgument(
    Array.isArray(ids) && ids.length && ids.length <= MAX_IDS,
    `Provide 1 to ${MAX_IDS} tab IDs.`
  );
  return [...new Set(ids)].map(id => {
    const record = byId.get(text(id, "tab ID"));
    requireArgument(
      record,
      `Tab ${id} no longer exists. Run \`satori tabs --all\` again.`
    );
    return record;
  });
}

function tabsInSpace(records, space) {
  return records.filter(({ tab }) => {
    if (!tab.hasAttribute("zen-essential")) {
      return tab.getAttribute("zen-workspace-id") === space.id;
    }
    const ws = tab.documentGlobal.gZenWorkspaces;
    return (
      ws.workspaceElement(space.id) &&
      ws._shouldShowTab(tab, space.id, space.containerId, ws.getWorkspaces())
    );
  });
}

async function openTab(windows, spaces, args, checkActive) {
  const value = text(args.url, "URL", 8192);
  let uri;
  try {
    uri = Services.io.newURI(value);
  } catch {
    throw new SatoriAgentError("Provide a valid http:// or https:// URL.");
  }
  requireArgument(
    isWebURL(value) && uri.host && !uri.userPass,
    "Only HTTP(S) URLs without embedded credentials can be opened."
  );
  const target =
    args.space === undefined ? null : resolveSpace(spaces, args.space);
  requireArgument(
    args.space === undefined || target,
    "Space not found. Run `satori spaces`."
  );
  const win = target
    ? windows.find(candidate =>
        candidate.gZenWorkspaces.workspaceElement(target.id)
      )
    : windows[0];
  const { gBrowser, gZenWorkspaces, gZenSpaceRoutingManager } = win;
  const workspace = target
    ? gZenWorkspaces.getWorkspaceFromId(target.id)
    : gZenWorkspaces.getActiveWorkspace();
  const userContextId = Number(workspace.containerTabId) || 0;
  const triggeringPrincipal =
    Services.scriptSecurityManager.createNullPrincipal({ userContextId });
  checkActive();
  if (gZenWorkspaces.activeWorkspace !== workspace.uuid) {
    await gZenWorkspaces.changeWorkspace(workspace);
    checkActive();
  }
  requireArgument(
    !win.closed && gZenWorkspaces.activeWorkspace === workspace.uuid,
    "Could not activate the requested Space."
  );
  const tab = gBrowser.addTab("about:blank", {
    inBackground: true,
    skipRoute: true,
    userContextId,
    triggeringPrincipal,
  });
  requireArgument(tab, "Zen could not open a tab.");
  gZenWorkspaces.moveTabToWorkspace(tab, workspace.uuid);
  gZenSpaceRoutingManager.loadExplicitAgentURL(tab, uri, triggeringPrincipal);
  return { ...describeTab(tab), url: uri.spec };
}

async function moveTabs(records, spaces, args, checkActive) {
  const name = text(args.space, "Space name or ID");
  const tabs = records.map(({ tab }) => tab);
  for (const tab of tabs) {
    requireArgument(
      !tab.hasAttribute("zen-essential"),
      "Unessential the tab before moving it to a Space."
    );
    requireArgument(
      !tab.splitview && !tab.group?.hasAttribute("split-view-group"),
      "Move split-view tabs in the browser UI."
    );
  }
  let space = resolveSpace(spaces, name);
  if (!space && args.create === true) {
    const win = tabs[0].documentGlobal;
    requireArgument(
      tabs.every(
        tab => tab.documentGlobal.gZenWorkspaces.currentWindowIsSyncing
      ),
      "Create Spaces for unsynced windows in the browser UI."
    );
    checkActive();
    const created = await win.gZenWorkspaces.createAndSaveWorkspace(
      name,
      undefined,
      true
    );
    space = { id: created.uuid, name: created.name };
  }
  requireArgument(space, "Space not found. Use --create to create it.");
  const perWindow = new Map();
  for (const tab of tabs) {
    const win = tab.documentGlobal;
    requireArgument(
      isEligible(tab) && win.gZenWorkspaces.workspaceElement(space.id),
      "The destination Space is unavailable in a tab's window."
    );
    if (tab.getAttribute("zen-workspace-id") === space.id) {
      continue;
    }
    if (!perWindow.has(win)) {
      perWindow.set(win, []);
    }
    perWindow.get(win).push(tab);
  }
  for (const [win, moving] of perWindow) {
    checkActive();
    requireArgument(
      moving.every(isEligible),
      "A tab disappeared during the move. List tabs again."
    );
    const ws = win.gZenWorkspaces;
    const selected = moving.find(tab => tab.selected);
    ws.moveTabsToWorkspace(moving, space.id);
    if (selected && ws.activeWorkspace !== space.id) {
      await ws.switchTabIfNeeded(selected);
    }
  }
  return { space, tabs: tabs.filter(isEligible).map(describeTab) };
}

function changePin(tab, command) {
  const { gBrowser, gZenWorkspaces, gZenPinnedTabManager } = tab.documentGlobal;
  const essential = tab.hasAttribute("zen-essential");
  const source = tab.getAttribute("zen-workspace-id");
  requireArgument(
    !tab.splitview && !tab.group?.hasAttribute("split-view-group"),
    "Change split-view pins in the browser UI."
  );
  if (command === "essential") {
    requireArgument(
      essential || gZenPinnedTabManager.addToEssentials(tab),
      "Zen could not add this tab to Essentials. Check the Essentials limit and active Space's container."
    );
  } else if (essential) {
    gZenPinnedTabManager.removeEssentials(tab, command !== "pin");
  } else if (command !== "unessential") {
    const pin = command === "pin";
    if (tab.pinned !== pin) {
      if (pin) {
        gBrowser.pinTab(tab);
      } else {
        gBrowser.unpinTab(tab);
      }
      // Native pin/unpin inserts into the active Space's strip.
      if (source && source !== gZenWorkspaces.activeWorkspace) {
        gZenWorkspaces.moveTabToWorkspace(tab, source);
      }
    }
  }
  return describeTab(tab);
}

function protectedFromCleanup({ tab, tabs }, info) {
  return (
    !isWebURL(info.url) ||
    info.pinned ||
    !info.spaceId ||
    tabs.some(
      candidate =>
        candidate.group ||
        candidate.splitview ||
        candidate.hidden ||
        candidate.multiselected ||
        candidate.hasAttribute("busy") ||
        candidate.hasAttribute("sharing") ||
        candidate.hasAttribute("soundplaying") ||
        candidate.hasTabNote ||
        candidate.hasAttribute("activemedia-blocked") ||
        candidate.querySelector(".tabbrowser-tab[glance-id]") ||
        tab.closing
    )
  );
}

function cleanupPlan(records, command, args) {
  const rows = records.map(record => ({
    record,
    info: describeTab(record.tab),
  }));
  const selected = record =>
    record.tabs.some(tab => tab.selected || tab.multiselected);
  if (command === "stale") {
    requireArgument(
      Number.isFinite(args.days) && args.days > 0 && args.days <= 36500,
      "Use --older with a positive duration in days (up to 36500d)."
    );
    const cutoff = Date.now() - args.days * DAY;
    return rows.filter(
      ({ record, info }) =>
        !selected(record) &&
        !protectedFromCleanup(record, info) &&
        info.lastAccessed > 0 &&
        info.lastAccessed < cutoff
    );
  }

  rows.sort(
    (a, b) =>
      Number(selected(b.record)) - Number(selected(a.record)) ||
      (b.info.lastAccessed ?? 0) - (a.info.lastAccessed ?? 0)
  );
  const seen = new Set();
  return rows.filter(({ record, info }) => {
    if (protectedFromCleanup(record, info)) {
      return false;
    }
    const key = JSON.stringify([
      info.window,
      info.spaceId,
      info.containerId,
      info.url,
    ]);
    const duplicate = seen.has(key);
    seen.add(key);
    return duplicate && !selected(record);
  });
}

function closeTabs(records, checkActive) {
  const closed = [];
  const notClosed = [];
  for (const { tab } of records) {
    checkActive();
    if (!isEligible(tab)) {
      continue;
    }
    const info = describeTab(tab);
    tab.documentGlobal.gBrowser.removeTab(tab, {
      animate: false,
      closeWindowWithLastTab: false,
    });
    (tab.closing || !tab.isConnected ? closed : notClosed).push(info);
  }
  return { closed, notClosed };
}

export async function runAgentCommand(data, checkActive) {
  requireArgument(
    data && typeof data.cmd === "string" && !Array.isArray(data),
    "Expected {cmd, args}."
  );
  const { cmd, args = {} } = data;
  requireArgument(
    args && typeof args === "object" && !Array.isArray(args),
    "Expected an args object."
  );
  const windows = regularWindows();
  if (cmd === "status") {
    return { version: 1, enabled: true, windows: windows.length };
  }
  requireArgument(
    windows.length,
    "No regular Satori window is ready. Open one and try again."
  );
  const spaces = listSpaces(windows);
  if (cmd === "spaces") {
    return spaces;
  }
  if (cmd === "open") {
    return openTab(windows, spaces, args, checkActive);
  }
  const byId = collectTabs(windows);
  switch (cmd) {
    case "tabs": {
      const space =
        args.space === undefined
          ? spaces.find(
              item => item.id === windows[0].gZenWorkspaces.activeWorkspace
            )
          : resolveSpace(spaces, args.space);
      const records = [...byId.values()];
      if (args.all === true) {
        return records.map(({ tab }) => describeTab(tab));
      }
      requireArgument(space, "Space not found. Run `satori spaces`.");
      return tabsInSpace(records, space).map(({ tab }) => describeTab(tab));
    }
    case "move":
      return moveTabs(findTabs(byId, args.ids), spaces, args, checkActive);
    case "focus": {
      const [{ tab }] = findTabs(byId, [args.id]);
      const win = tab.documentGlobal;
      checkActive();
      win.focus();
      await win.gZenWorkspaces.switchTabIfNeeded(tab);
      requireArgument(
        tab.selected,
        "Zen could not select that tab. Try again after the Space has settled."
      );
      return describeTab(tab);
    }
    case "pin":
    case "unpin":
    case "essential":
    case "unessential": {
      const [{ tab }] = findTabs(byId, [args.id]);
      checkActive();
      return changePin(tab, cmd);
    }
    case "close":
      return closeTabs(findTabs(byId, args.ids), checkActive);
    case "dedupe":
    case "stale": {
      const plan = cleanupPlan([...byId.values()], cmd, args);
      if (args.close === true && args.dryRun !== true) {
        return {
          dryRun: false,
          ...closeTabs(
            plan.map(({ record }) => record),
            checkActive
          ),
        };
      }
      return { dryRun: true, wouldClose: plan.map(({ info }) => info) };
    }
    default:
      throw new SatoriAgentError("Unknown Satori agent command.");
  }
}
