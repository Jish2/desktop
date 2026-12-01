// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/.

/**
 * Asks before opening a link from another application in a tab that already
 * shows the same page.
 *
 * The prompt is a window-modal dialog with three answers: go to the tab that is
 * already open, open a second copy in a new tab, or drop the link. "Go to the
 * existing tab" is the default, so Enter does the least surprising thing.
 *
 * Only the window that will receive the link is searched, and only the space
 * that window displays, so a link never jumps into another space or container.
 * A link that arrives while the browser is starting up is not prompted for.
 */

import { XPCOMUtils } from "resource://gre/modules/XPCOMUtils.sys.mjs";

const lazy = {};

XPCOMUtils.defineLazyPreferenceGetter(
  lazy,
  "enabled",
  "zen.tabs.external-duplicate-prompt",
  true
);

ChromeUtils.defineESModuleGetters(lazy, {
  PrivateBrowsingUtils: "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
  URILoadingHelper: "resource:///modules/URILoadingHelper.sys.mjs",
});

/** The dialog every window shares, so a second link waits for the first. */
const DIALOG_URL =
  "chrome://browser/content/zen-components/windows/zen-duplicate-prompt.xhtml";

/** The answers the dialog writes onto its `args` object. */
const ANSWER_EXISTING = "existing";
const ANSWER_NEW_TAB = "new-tab";

/**
 * @typedef {object} nsZenExternalDuplicateDecision
 * @property {boolean} handled
 *   True when the link was taken off the caller's hands, either because the
 *   prompt is showing or because it was answered with a cancel.
 */

class nsZenExternalDuplicatePromptService {
  /**
   * Offers an externally opened URI the tab that already shows it, instead of
   * being opened straight away.
   *
   * Never prompts when the browser is not ready, when the window is already
   * showing a dialog, or when the link would arrive in a private window, so
   * this stays safe to call from the command-line handler.
   *
   * @param {nsIURI} uri - The URI another application asked to have opened
   * @param {Window} win - The window the URI was routed to
   * @param {nsIPrincipal} triggeringPrincipal - The principal to load it with
   * @param {Function} openLink
   *   Opens the URI the way the caller would have, keeping its own flags and
   *   destination. Called for "open in a new tab", and as a fallback when the
   *   prompt cannot be shown.
   * @param {number} location - The nsIBrowserDOMWindow where the caller was
   *   asked to put the URI. Only the "whatever you normally do" answer is
   *   worth questioning; an explicit new tab is left alone.
   * @returns {nsZenExternalDuplicateDecision}
   */
  maybePrompt(uri, win, triggeringPrincipal, openLink, location) {
    const notHandled = { handled: false };
    if (
      !lazy.enabled ||
      location !== Ci.nsIBrowserDOMWindow.OPEN_DEFAULTWINDOW ||
      !this.#canPrompt(uri, win)
    ) {
      return notHandled;
    }

    let duplicate;
    try {
      duplicate = this.#findDuplicate(uri, win);
    } catch (err) {
      console.error(
        "[ZenDuplicatePrompt]: could not look for a duplicate tab:",
        err
      );
      return notHandled;
    }
    if (!duplicate) {
      return notHandled;
    }

    this.#ask(uri, win, duplicate, openLink).catch(err =>
      console.error("[ZenDuplicatePrompt]: prompt failed:", err)
    );
    return { handled: true };
  }

  /**
   * @param {nsIURI} uri - The URI about to be opened
   * @param {Window} win - The window it was routed to
   * @returns {boolean} Whether a prompt may be shown for it
   */
  #canPrompt(uri, win) {
    if (!uri || uri.spec === "about:blank" || uri.schemeIs("chrome")) {
      return false;
    }
    if (!win || win.closed || !win.document) {
      return false;
    }
    // The tab a duplicate would be matched against only exists in a window
    // that has finished starting up.
    if (
      !win.gBrowser ||
      !win.gZenStartup?.isReady ||
      !win.gZenDuplicateTabsManager
    ) {
      return false;
    }
    if (lazy.PrivateBrowsingUtils.isWindowPrivate(win)) {
      return false;
    }
    // A modal dialog already owns the window. Opening a second one would queue
    // behind it and drop the link instead of asking about it.
    return !win.gDialogBox?.isOpen && !win.windowUtils.isInModalState();
  }

  /**
   * @param {nsIURI} uri - The URI about to be opened
   * @param {Window} win - The window it was routed to
   * @returns {Element|null} The tab already showing that URI in that window
   */
  #findDuplicate(uri, win) {
    // The container the tab would be given, so a link is never matched against
    // a tab in a container it would not have gone into.
    const userContextId =
      lazy.URILoadingHelper.guessUserContextId(uri) ??
      win.gZenWorkspaces?.getActiveWorkspaceFromCache()?.containerTabId ??
      0;
    return win.gZenDuplicateTabsManager.findDuplicateForURI(uri.spec, {
      userContextId,
      workspaceId: win.gZenWorkspaces?.activeWorkspace,
    });
  }

  /**
   * Shows the dialog and carries out the answer.
   *
   * @param {nsIURI} uri - The URI about to be opened
   * @param {Window} win - The window it was routed to
   * @param {Element} duplicate - The tab already showing that URI
   * @param {Function} openLink - Opens the URI the way the caller would have
   * @returns {Promise<void>} Resolves once the answer has been carried out
   */
  async #ask(uri, win, duplicate, openLink) {
    const args = { answer: null, uri: uri.spec };

    try {
      win.focus();
      await win.gDialogBox.open(DIALOG_URL, args);
    } catch (err) {
      console.error("[ZenDuplicatePrompt]: could not show the prompt:", err);
      openLink();
      return;
    }

    switch (args.answer) {
      case ANSWER_EXISTING:
        await this.#goToTab(win, duplicate);
        break;
      case ANSWER_NEW_TAB:
        openLink();
        break;
      default:
        // Cancel: the link is dropped, and clicking it again asks again.
        break;
    }
  }

  /**
   * Selects the tab that is already open, switching spaces when it lives in
   * another one.
   *
   * @param {Window} win - The window holding the tab
   * @param {Element} tab - The tab to select
   * @returns {Promise<void>} Resolves once the tab has been selected
   */
  async #goToTab(win, tab) {
    if (tab.closing || !tab.isConnected) {
      return;
    }
    win.focus();
    await win.gZenWorkspaces.switchTabIfNeeded(tab);
  }
}

export const gZenExternalDuplicatePrompt =
  new nsZenExternalDuplicatePromptService();
