/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const AGENT_PREF = "zen.satori.agent.enabled";
const ENDPOINT_PATH = PathUtils.join(PathUtils.profileDir, "satori-agent.json");

async function agentRequest(endpoint, cmd, args = {}, token = endpoint.token) {
  const response = await fetch(`http://127.0.0.1:${endpoint.port}/cmd`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ cmd, args }),
  });
  return { status: response.status, body: await response.json() };
}

add_task(async function test_agent_follows_settings_toggle_and_protects_tabs() {
  await gZenStartup.promiseInitialized;
  const otherTabs = new Set(gZenWorkspaces.allStoredTabs);
  const otherSpaces = new Set(
    gZenWorkspaces.getWorkspaces().map(ws => ws.uuid)
  );
  const win = await openSettingsWindow(() => ZenSettings.open("advanced"));
  const toggle = toggleFor(win, AGENT_PREF);
  const primary = gZenWorkspaces.getActiveWorkspace();
  const url = "https://example.com/";
  Assert.ok(!toggle.pressed, "Local agent access defaults off");
  Assert.greater(
    toggle.getBoundingClientRect().height,
    0,
    "The agent toggle is visible"
  );
  Assert.ok(
    !(await IOUtils.exists(ENDPOINT_PATH)),
    "Off does not publish an endpoint"
  );

  try {
    await clickToggle(toggle);
    await TestUtils.waitForCondition(
      () => IOUtils.exists(ENDPOINT_PATH),
      "Enabling publishes the endpoint"
    );
    const endpoint = await IOUtils.readJSON(ENDPOINT_PATH);
    const run = async (cmd, args) => {
      const { status, body } = await agentRequest(endpoint, cmd, args);
      Assert.equal(status, 200, `${cmd} succeeds: ${body.error ?? ""}`);
      return body.result;
    };
    Assert.equal(
      (await agentRequest(endpoint, "status", {}, "")).status,
      401,
      "Requests without a token are rejected"
    );
    Assert.equal(
      (await agentRequest(endpoint, "status", {}, "0".repeat(64))).status,
      401,
      "The wrong token is rejected"
    );
    Assert.ok(
      (await run("status")).enabled,
      "A local authenticated command succeeds"
    );

    const first = await run("open", { url, space: primary.uuid });
    const second = await run("open", { url, space: primary.uuid });
    const getTabs = () => run("tabs", { all: true });
    await TestUtils.waitForCondition(async () => {
      const rows = await getTabs();
      return rows.filter(tab => tab.url === url).length === 2;
    }, "Tabs are opened and listed in the requested Space");
    const firstTab = gZenWorkspaces.allStoredTabs.find(
      tab => tab.id === first.id
    );
    const loaded = () =>
      !firstTab.hasAttribute("busy") &&
      firstTab.linkedBrowser.currentURI.spec === url;
    await TestUtils.waitForCondition(loaded, "The fixture finishes loading");
    await run("focus", { id: first.id });
    Assert.equal(gBrowser.selectedTab, firstTab, "Focus uses the existing tab");
    const secondTab = gZenWorkspaces.allStoredTabs.find(
      tab => tab.id === second.id
    );
    await TestUtils.waitForCondition(
      () => !secondTab.hasAttribute("busy"),
      "Duplicate finished loading"
    );
    const duplicates = await run("dedupe", { dryRun: true });
    Assert.deepEqual(
      duplicates.wouldClose.map(tab => tab.id),
      [second.id],
      "Dedupe keeps the active copy and does not close its duplicate"
    );
    Assert.ok(
      secondTab.isConnected,
      "Dedupe preview did not close the duplicate"
    );
    Assert.ok(gBrowser.discardBrowser(secondTab), "Discard the background tab");
    const unloaded = (await getTabs()).find(tab => tab.id === second.id);
    Assert.ok(!unloaded.loaded, "Discarded tab is marked unloaded");
    Assert.equal(unloaded.url, url, "Discarded tab retains its URL");

    const moved = await run("move", {
      ids: [second.id],
      space: "Agent Test",
      create: true,
    });
    Assert.equal(moved.tabs[0].id, second.id, "Moving preserves the tab ID");
    Assert.equal(
      moved.tabs[0].space,
      "Agent Test",
      "Move can create its destination"
    );
    Assert.ok(
      !(await run("tabs", { space: primary.uuid })).some(
        tab => tab.id === second.id
      ),
      "The moved tab no longer appears in its old Space"
    );
    Assert.ok(
      (await run("pin", { id: second.id })).pinned,
      "Inactive tabs can be pinned"
    );
    Assert.equal(
      (await run("unpin", { id: second.id })).spaceId,
      moved.space.id,
      "Unpinning an inactive tab preserves its Space"
    );
    Assert.ok(
      (await run("essential", { id: first.id })).essential,
      "Adds an Essential"
    );
    Assert.ok(
      !(await run("unessential", { id: first.id })).pinned,
      "Removing an Essential unpins it"
    );

    secondTab.updateLastAccessed(Date.now() - 7 * 86400000);
    const plan = await run("stale", { days: 3, close: true, dryRun: true });
    Assert.deepEqual(
      plan.wouldClose.map(tab => tab.id),
      [second.id],
      "Dry-run wins over close"
    );
    Assert.ok(secondTab.isConnected, "Dry-run did not close the stale tab");
    Assert.deepEqual(
      (await run("close", { ids: [second.id] })).closed.map(tab => tab.id),
      [second.id],
      "Explicit close reports what it closed"
    );
    Assert.ok(!secondTab.isConnected, "Close removed the tab from the browser");

    const folder = await gZenFolders.createFolder([firstTab], {
      renameFolder: false,
      label: "Agent Folder",
    });
    try {
      const inFolder = (await getTabs()).find(tab => tab.id === first.id);
      Assert.deepEqual(
        inFolder.folder,
        { id: folder.id, name: "Agent Folder" },
        "Listings identify the tab's folder"
      );
    } finally {
      await folder.delete();
    }

    const privateWindow = await BrowserTestUtils.openNewBrowserWindow({
      private: true,
    });
    try {
      await privateWindow.gZenStartup.promiseInitialized;
      const secret = await BrowserTestUtils.openNewForegroundTab(
        privateWindow.gBrowser,
        "https://example.com/private"
      );
      Assert.ok(
        !(await getTabs()).some(
          tab => tab.url === secret.linkedBrowser.currentURI.spec
        ),
        "Private tabs never appear in the all-Spaces list"
      );
    } finally {
      await BrowserTestUtils.closeWindow(privateWindow);
    }

    await clickToggle(toggle);
    await TestUtils.waitForCondition(
      async () => !(await IOUtils.exists(ENDPOINT_PATH)),
      "Disabling removes the endpoint"
    );
    await Assert.rejects(
      agentRequest(endpoint, "status"),
      /NetworkError/,
      "The old port no longer accepts commands"
    );
  } finally {
    Services.prefs.clearUserPref(AGENT_PREF);
    for (const tab of gZenWorkspaces.allStoredTabs) {
      if (!otherTabs.has(tab) && !tab.hasAttribute("zen-empty-tab")) {
        BrowserTestUtils.removeTab(tab);
      }
    }
    for (const space of gZenWorkspaces.getWorkspaces()) {
      if (!otherSpaces.has(space.uuid)) {
        await gZenWorkspaces.removeWorkspace(space.uuid);
      }
    }
    await BrowserTestUtils.closeWindow(win);
  }
});
