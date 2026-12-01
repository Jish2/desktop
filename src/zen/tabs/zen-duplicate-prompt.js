/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

"use strict";

{
  const args = window.arguments?.[0] || {};

  window.addEventListener(
    "load",
    () => {
      const url = document.getElementById("zen-duplicate-prompt-url");
      if (url && args.uri) {
        url.textContent = args.uri;
        // The block truncates long URLs to keep the frame height stable, so the
        // full address is only reachable on hover.
        url.setAttribute("title", args.uri);
      }

      // Written before the dialog closes, because the opener only sees `args`
      // once the subdialog has gone away. Only accept and cancel close the
      // dialog on their own, so extra1 has to close it itself.
      document.addEventListener("dialogaccept", () => {
        args.answer = "existing";
      });
      document.addEventListener("dialogextra1", () => {
        args.answer = "new-tab";
        window.close();
      });
    },
    { once: true }
  );
}
