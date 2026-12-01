/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const { gZenExternalDuplicatePrompt } = ChromeUtils.importESModule(
  "resource:///modules/zen/ZenExternalDuplicatePrompt.sys.mjs"
);

const MATCH_URL = "https://example.com/?zen-dup-prompt=1&view=a";
const OTHER_QUERY_URL = "https://example.com/?zen-dup-prompt=1&view=b";
const OTHER_HOST_URL = "https://example.org/?zen-dup-prompt=1";
const FRAGMENT_URL = `${MATCH_URL}#section`;

/**
 * Hands a URI to the prompt the way the command-line handler does, and records
 * whether a new tab was opened as a result.
 *
 * @param {string} uriString - The URI to offer to the prompt
 * @returns {Promise<object>} The decision and a way to read the new-tab flag
 */
async function offerExternalLink(uriString) {
  const uri = Services.io.newURI(uriString);
  let openedInNewTab = false;

  const decision = gZenExternalDuplicatePrompt.maybePrompt(
    uri,
    window,
    Services.scriptSecurityManager.getSystemPrincipal(),
    () => {
      openedInNewTab = true;
    },
    Ci.nsIBrowserDOMWindow.OPEN_DEFAULTWINDOW
  );

  return { decision, openedInNewTab: () => openedInNewTab };
}

function promptIsOpen() {
  return gDialogBox.isOpen;
}

/**
 * The prompt's document, once the chrome XHTML behind it has actually loaded.
 *
 * `gDialogBox.dialog` exists as soon as the subdialog frame is created, but the
 * frame still holds about:blank until the XHTML arrives. Reading the document
 * from there yields a stub whose `getElementById` finds nothing, which reads
 * as "the prompt never rendered" further down.
 *
 * @returns {Promise<Document>} The loaded prompt document
 */
async function waitForPrompt() {
  await TestUtils.waitForCondition(promptIsOpen, "Wait for the prompt to open");

  let doc;
  await TestUtils.waitForCondition(() => {
    doc = gDialogBox.dialog?._frame?.contentDocument;
    return doc?.documentElement?.localName === "window" && promptDialog(doc);
  }, "Wait for the prompt document to load");
  return doc;
}

/**
 * The `<dialog>` that owns the prompt's buttons.
 *
 * `#zenDuplicatePromptDialog` is on the `<window>` element; the `<dialog>` is
 * its unnamed child, so it is found by element name rather than by id.
 *
 * @param {Document} doc - The document returned by waitForPrompt
 * @returns {Element|null} The dialog element
 */
function promptDialog(doc) {
  return doc.querySelector("dialog");
}

/**
 * @param {Document} doc - The document returned by waitForPrompt
 * @param {string} dlgtype - "accept", "extra1" or "cancel"
 * @returns {Element} The button that answers with that choice
 */
function getPromptButton(doc, dlgtype) {
  const dlg = promptDialog(doc);
  Assert.ok(dlg, "The prompt document has a dialog");
  const button = dlg.getButton(dlgtype);
  Assert.ok(button, `The prompt has a ${dlgtype} button`);
  return button;
}

function clickPromptButton(doc, dlgtype) {
  const button = getPromptButton(doc, dlgtype);
  Assert.ok(!button.hidden, `The ${dlgtype} button is shown`);
  button.click();
}

async function waitForPromptClosed() {
  await TestUtils.waitForCondition(
    () => !promptIsOpen(),
    "Wait for the prompt to close"
  );
}

async function withDuplicatePromptEnabled(task) {
  const previous = Services.prefs.getBoolPref(
    "zen.tabs.external-duplicate-prompt",
    true
  );
  Services.prefs.setBoolPref("zen.tabs.external-duplicate-prompt", true);
  try {
    await task();
  } finally {
    Services.prefs.setBoolPref(
      "zen.tabs.external-duplicate-prompt",
      previous
    );
  }
}

add_setup(async function () {
  await gZenWorkspaces.promiseInitialized;
  await TestUtils.waitForCondition(
    () => gZenStartup?.isReady,
    "The window finished starting up"
  );
});

add_task(async function test_prompt_appears_for_a_duplicate() {
  await withDuplicatePromptEnabled(async () => {
    const existing = await addTab(MATCH_URL);
    try {
      await BrowserTestUtils.switchTab(gBrowser, existing);

      // Counted here rather than assumed: the test starts on a blank tab, so
      // the absolute number of tabs is not the test's business.
      const tabCount = gBrowser.tabs.length;
      const { decision, openedInNewTab } = await offerExternalLink(
        FRAGMENT_URL
      );
      Assert.ok(decision.handled, "The prompt took the link");

      const dialog = await waitForPrompt();
      const urlElement = dialog.getElementById("zen-duplicate-prompt-url");
      await TestUtils.waitForCondition(
        () => urlElement?.textContent,
        "The prompt shows the URL"
      );
      Assert.equal(
        urlElement.textContent,
        FRAGMENT_URL,
        "The prompt shows the URL that was handed to it"
      );
      Assert.ok(
        urlElement.getBoundingClientRect().height > 0,
        "The URL is laid out, not merely in the DOM"
      );

      const acceptButton = getPromptButton(dialog, "accept");
      Assert.ok(
        acceptButton.hasAttribute("default"),
        "Go to existing tab is the default button, so Enter picks it"
      );
      Assert.notEqual(
        dialog.defaultView.getComputedStyle(acceptButton).display,
        "none",
        "Go to existing tab is visible"
      );
      Assert.ok(
        acceptButton.getBoundingClientRect().height > 0,
        "Go to existing tab is laid out"
      );

      clickPromptButton(dialog, "cancel");
      await waitForPromptClosed();
      Assert.ok(
        !openedInNewTab(),
        "Cancelling drops the link instead of opening a tab"
      );
      Assert.equal(gBrowser.tabs.length, tabCount, "No tab was created");
    } finally {
      await BrowserTestUtils.removeTab(existing);
    }
  });
});

add_task(async function test_go_to_existing_tab() {
  await withDuplicatePromptEnabled(async () => {
    const originalTab = gBrowser.selectedTab;
    const existing = await addTab(MATCH_URL);
    const middle = await addTab(OTHER_HOST_URL);
    try {
      await BrowserTestUtils.switchTab(gBrowser, middle);

      const { decision, openedInNewTab } = await offerExternalLink(MATCH_URL);
      Assert.ok(decision.handled, "The prompt took the link");

      const dialog = await waitForPrompt();
      const tabCount = gBrowser.tabs.length;
      clickPromptButton(dialog, "accept");
      await waitForPromptClosed();

      await TestUtils.waitForCondition(
        () => gBrowser.selectedTab === existing,
        "The existing tab is selected"
      );
      Assert.ok(!openedInNewTab(), "No new tab was requested");
      Assert.equal(gBrowser.tabs.length, tabCount, "No tab was created");
    } finally {
      for (const tab of [middle, existing]) {
        if (!tab.closing) {
          await BrowserTestUtils.removeTab(tab);
        }
      }
      if (!originalTab.closing) {
        await BrowserTestUtils.switchTab(gBrowser, originalTab);
      }
    }
  });
});

add_task(async function test_open_in_a_new_tab() {
  await withDuplicatePromptEnabled(async () => {
    const existing = await addTab(MATCH_URL);
    try {
      await BrowserTestUtils.switchTab(gBrowser, existing);

      const { decision, openedInNewTab } = await offerExternalLink(MATCH_URL);
      Assert.ok(decision.handled, "The prompt took the link");

      const dialog = await waitForPrompt();
      clickPromptButton(dialog, "extra1");
      await waitForPromptClosed();

      Assert.ok(openedInNewTab(), "The link is opened in a new tab");
    } finally {
      await BrowserTestUtils.removeTab(existing);
    }
  });
});

add_task(async function test_no_prompt_for_a_different_page() {
  await withDuplicatePromptEnabled(async () => {
    const existing = await addTab(MATCH_URL);
    try {
      await BrowserTestUtils.switchTab(gBrowser, existing);

      const differentQuery = await offerExternalLink(OTHER_QUERY_URL);
      Assert.ok(
        !differentQuery.decision.handled,
        "A different query is not a duplicate"
      );

      const differentHost = await offerExternalLink(OTHER_HOST_URL);
      Assert.ok(
        !differentHost.decision.handled,
        "A different host is not a duplicate"
      );
      Assert.ok(!promptIsOpen(), "No prompt was shown");
    } finally {
      await BrowserTestUtils.removeTab(existing);
    }
  });
});

add_task(async function test_no_prompt_in_another_container() {
  await withDuplicatePromptEnabled(async () => {
    const existing = await addTab(MATCH_URL, { userContextId: 1 });
    try {
      await BrowserTestUtils.switchTab(gBrowser, existing);

      // The guessed container comes from the open tab, so a link to the same
      // host resolves to container 1 and does match here. What must not match
      // is a tab in a container the link would not be opened in.
      const manager = gZenDuplicateTabsManager;
      Assert.strictEqual(
        manager.findDuplicateForURI(MATCH_URL, {
          userContextId: 2,
          workspaceId: gZenWorkspaces.activeWorkspace,
        }),
        null,
        "A link destined for another container does not match"
      );

      const match = manager.findDuplicateForURI(MATCH_URL, {
        userContextId: 1,
        workspaceId: gZenWorkspaces.activeWorkspace,
      });
      Assert.equal(match, existing, "The same container does match");
    } finally {
      await BrowserTestUtils.removeTab(existing);
    }
  });
});

add_task(async function test_pref_disables_the_prompt() {
  const existing = await addTab(MATCH_URL);
  const previous = Services.prefs.getBoolPref(
    "zen.tabs.external-duplicate-prompt",
    true
  );
  Services.prefs.setBoolPref("zen.tabs.external-duplicate-prompt", false);
  try {
    await BrowserTestUtils.switchTab(gBrowser, existing);
    const { decision } = await offerExternalLink(MATCH_URL);
    Assert.ok(!decision.handled, "The prompt is skipped when the pref is off");
    Assert.ok(!promptIsOpen(), "No prompt was shown");
  } finally {
    Services.prefs.setBoolPref(
      "zen.tabs.external-duplicate-prompt",
      previous
    );
    await BrowserTestUtils.removeTab(existing);
  }
});
