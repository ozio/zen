/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const TEST_URL = "https://example.com/";

function findPageTab(aWindow, aUrl) {
  return aWindow.gBrowser.tabs.find(
    tab =>
      tab.linkedBrowser?.currentURI?.spec === aUrl ||
      SessionStore.getTabState(tab).includes(aUrl)
  );
}

function isLiveEssential(aTab) {
  return (
    !!aTab &&
    aTab.isConnected &&
    !aTab.closing &&
    aTab.hasAttribute("zen-essential")
  );
}

add_task(async function test_moveEssentialToNewWindowKeepsEssential() {
  await withNewSyncedWindow(async syncedWin => {
    const essential = gBrowser.addTrustedTab(TEST_URL, { inBackground: true });
    await BrowserTestUtils.browserLoaded(essential.linkedBrowser);
    gBrowser.pinTab(essential);
    gZenPinnedTabManager.addToEssentials(essential);
    const essentialId = essential.id;

    await TestUtils.waitForCondition(
      () =>
        isLiveEssential(
          gZenWindowSync.getItemFromWindow(syncedWin, essentialId)
        ),
      "The Essential is mirrored into the other synced window"
    );

    const newWindowPromise = BrowserTestUtils.waitForNewWindow();
    gBrowser.replaceTabsWithWindow(essential);
    const newWin = await newWindowPromise;
    try {
      await newWin.gZenWorkspaces.promiseInitialized;
      await TestUtils.waitForCondition(
        () => findPageTab(newWin, TEST_URL),
        "The new window shows the Essential's page"
      );
      await new Promise(resolve => window.requestIdleCallback(resolve));
      await new Promise(resolve => syncedWin.requestIdleCallback(resolve));

      Assert.ok(
        isLiveEssential(gZenWindowSync.getItemFromWindow(window, essentialId)),
        "The Essential is still in Essentials in the source window"
      );
      Assert.ok(
        isLiveEssential(
          gZenWindowSync.getItemFromWindow(syncedWin, essentialId)
        ),
        "The Essential is still in Essentials in the other synced window"
      );
      const movedTab = findPageTab(newWin, TEST_URL);
      Assert.ok(
        !movedTab.hasAttribute("zen-essential") && !movedTab.pinned,
        "The new window gets a regular tab, not another Essential"
      );
    } finally {
      await BrowserTestUtils.closeWindow(newWin);
      const leftover = gZenWindowSync.getItemFromWindow(window, essentialId);
      if (leftover?.isConnected && !leftover.closing) {
        gZenPinnedTabManager.removeEssentials(leftover);
        BrowserTestUtils.removeTab(leftover);
      }
    }
  });

  await SpecialPowers.popPrefEnv();
});

add_task(async function test_detachEssentialsWaitsForEveryDuplicateState() {
  const { TabStateFlusher } = ChromeUtils.importESModule(
    "moz-src:///browser/components/sessionstore/TabStateFlusher.sys.mjs"
  );
  await withNewSyncedWindow(async syncedWin => {
    const urls = [
      "https://example.com/?essential=first",
      "https://example.com/?essential=second",
    ];
    const essentials = [];
    const copies = [];
    const gates = urls.map(() => Promise.withResolvers());
    let newWin;
    const originalFlush = TabStateFlusher.flush;
    const originalDuplicate = gBrowser.duplicateTab;
    try {
      for (const url of urls) {
        const tab = gBrowser.addTrustedTab(url, { inBackground: true });
        await BrowserTestUtils.browserLoaded(tab.linkedBrowser);
        gBrowser.pinTab(tab);
        gZenPinnedTabManager.addToEssentials(tab);
        essentials.push(tab);
      }
      await TestUtils.waitForCondition(
        () =>
          essentials.every(tab =>
            isLiveEssential(gZenWindowSync.getItemFromWindow(syncedWin, tab.id))
          ),
        "Both Essentials are mirrored before detaching"
      );
      const browserGates = new Map(
        essentials.map((tab, index) => [tab.linkedBrowser, gates[index]])
      );
      TabStateFlusher.flush = function (browser) {
        const nativeFlush = originalFlush.call(this, browser);
        const gate = browserGates.get(browser);
        return gate ? nativeFlush.then(() => gate.promise) : nativeFlush;
      };
      gBrowser.duplicateTab = function (...args) {
        const copy = originalDuplicate.apply(this, args);
        copies.push(copy);
        return copy;
      };
      gBrowser.selectedTab = essentials[0];
      gBrowser.clearMultiSelectedTabs();
      for (const tab of essentials) gBrowser.addToMultiSelectedTabs(tab);
      const newWindowPromise = BrowserTestUtils.waitForNewWindow();
      const expectedWin = gBrowser.replaceTabsWithWindow(essentials[0]);
      gBrowser.duplicateTab = originalDuplicate;
      newWin = await newWindowPromise;
      Assert.equal(
        newWin,
        expectedWin,
        "Detach still returns its browser window synchronously"
      );
      await TestUtils.waitForCondition(
        () => newWin.gBrowserInit.delayedStartupFinished,
        "The destination UI can finish startup while duplicate state is pending"
      );
      Assert.equal(
        copies.length,
        2,
        "Both selected Essentials get regular copies"
      );
      if (!copies.every(tab => tab.isConnected && !tab.closing)) {
        ok(
          false,
          "In-flight duplicate tabs must survive until their state is available"
        );
        return;
      }
      ok(
        true,
        "In-flight duplicate tabs survive until their state is available"
      );
      const firstRestoring = BrowserTestUtils.waitForEvent(
        copies[0],
        "SSTabRestoring"
      );
      gates[0].resolve();
      await firstRestoring;
      await TestUtils.waitForTick();
      if (!copies.every(tab => tab.isConnected && !tab.closing)) {
        ok(
          false,
          "Adoption must wait for every duplicate, including the second Essential"
        );
        return;
      }
      ok(true, "One restored duplicate does not trigger premature adoption");
      gates[1].resolve();
      await TestUtils.waitForCondition(
        () => urls.every(url => findPageTab(newWin, url)),
        "Both complete pages reach the destination after their state is ready"
      );
      for (let index = 0; index < essentials.length; index++) {
        const essential = essentials[index];
        Assert.ok(
          isLiveEssential(
            gZenWindowSync.getItemFromWindow(window, essential.id)
          ),
          "The original Essential remains in the source"
        );
        Assert.ok(
          isLiveEssential(
            gZenWindowSync.getItemFromWindow(syncedWin, essential.id)
          ),
          "The original Essential remains in the synced window"
        );
        const moved = findPageTab(newWin, urls[index]);
        Assert.ok(
          !moved.pinned && !moved.hasAttribute("zen-essential"),
          "The destination copy is a regular tab"
        );
      }
    } finally {
      TabStateFlusher.flush = originalFlush;
      gBrowser.duplicateTab = originalDuplicate;
      for (const gate of gates) gate.resolve();
      if (newWin && !newWin.closed) await BrowserTestUtils.closeWindow(newWin);
      gBrowser.clearMultiSelectedTabs();
      for (const tab of copies) {
        if (tab.isConnected && !tab.closing)
          await BrowserTestUtils.removeTab(tab);
      }
      for (const tab of essentials) {
        if (tab.isConnected && !tab.closing) {
          gZenPinnedTabManager.removeEssentials(tab);
          await BrowserTestUtils.removeTab(tab);
        }
      }
    }
  });
});
