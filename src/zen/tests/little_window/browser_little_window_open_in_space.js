/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const { ZenSessionStore } = ChromeUtils.importESModule(
  "resource:///modules/zen/ZenSessionManager.sys.mjs"
);

add_task(async function test_little_window_open_in_space() {
  ZenSessionStore.saveState(JSON.parse(SessionStore.getBrowserState()), true);
  const win = await openLittleWindowWithPage();

  const { active } = ZenLittleWindow.getSpaces();
  ok(active, "There is a space to open the page in");
  await TestUtils.waitForCondition(
    () =>
      win.document
        .getElementById("zen-little-window-open-label")
        .textContent.includes(active.name),
    "The button names the space the page will open in"
  );

  const tabCount = gBrowser.tabs.length;
  const closed = BrowserTestUtils.windowClosed(win);
  const target = await win.gZenLittleWindow.openInSpace();
  await closed;

  is(target, window, "The page moved to the window with spaces");
  is(gBrowser.tabs.length, tabCount + 1, "The window gained a tab");
  is(
    gBrowser.selectedBrowser.currentURI.spec,
    TEST_URL,
    "The moved page is selected"
  );
  is(
    gBrowser.selectedTab.getAttribute("zen-workspace-id"),
    active.uuid,
    "The page is in the active space"
  );

  BrowserTestUtils.removeTab(gBrowser.selectedTab);
});

add_task(async function test_little_window_open_in_space_shortcut() {
  const win = await openLittleWindowWithPage();
  const tabCount = gBrowser.tabs.length;
  const closed = BrowserTestUtils.windowClosed(win);
  EventUtils.synthesizeKey("o", { accelKey: true }, win);
  await closed;
  is(gBrowser.tabs.length, tabCount + 1, "The shortcut moved the page");

  BrowserTestUtils.removeTab(gBrowser.selectedTab);
});

add_task(async function test_refused_adoption_keeps_the_source() {
  const win = await openLittleWindowWithPage();
  const tab = win.gBrowser.selectedTab;
  const adoptTab = gBrowser.adoptTab;
  let attempted = false;
  try {
    gBrowser.adoptTab = source => {
      is(source, tab, "The source tab was offered to the regular window");
      attempted = true;
      return null;
    };
    is(await win.gZenLittleWindow.openInSpace(), null, "The move was refused");
    ok(attempted, "The destination actually declined the move");
    ok(!win.closed, "The little window remains available");
    is(win.gBrowser.selectedTab, tab, "The page remains in its original tab");
    is(tab.linkedBrowser.currentURI.spec, TEST_URL, "The page is preserved");
  } finally {
    gBrowser.adoptTab = adoptTab;
    if (!win.closed) {
      await BrowserTestUtils.closeWindow(win);
    }
  }
});

add_task(
  async function test_fallback_window_syncs_when_unsynced_is_preferred() {
    const { ZenWindowSync } = ChromeUtils.importESModule(
      "resource:///modules/zen/ZenWindowSync.sys.mjs"
    );
    await SpecialPowers.pushPrefEnv({
      set: [
        ["zen.window-sync.enabled", true],
        ["zen.window-sync.prefer-unsynced-windows", true],
      ],
    });
    const win = await openLittleWindowWithPage();
    const preexistingTabs = new Set(gBrowser.tabs);
    let destination;
    try {
      Object.defineProperty(ZenWindowSync, "firstSyncedWindow", {
        configurable: true,
        get: () => null,
      });
      destination = await win.gZenLittleWindow.openInSpace();
      ok(destination && destination !== window, "A new destination opened");
      ok(
        destination.gZenWorkspaces.currentWindowIsSyncing,
        "The destination has synced Spaces"
      );
      is(
        destination.gBrowser.selectedBrowser.currentURI.spec,
        TEST_URL,
        "The page moved"
      );
    } finally {
      delete ZenWindowSync.firstSyncedWindow;
      if (destination && !destination.closed) {
        await BrowserTestUtils.closeWindow(destination);
      }
      if (!win.closed) {
        await BrowserTestUtils.closeWindow(win);
      }
      // The test window is synced, so its adopted tab can leave a mirror in
      // the original harness window after the destination closes.
      for (const tab of gBrowser.tabs.filter(
        tab => !preexistingTabs.has(tab)
      )) {
        BrowserTestUtils.removeTab(tab);
      }
      await SpecialPowers.popPrefEnv();
    }
  }
);
