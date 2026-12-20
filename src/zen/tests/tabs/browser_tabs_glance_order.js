/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const { openGlanceOnTab } = ChromeUtils.importESModule(
  "resource://testing-common/GlanceTestUtils.sys.mjs"
);

/**
 * The tab list as the strip rebuilds it, without the cached copy.
 *
 * @returns {Tab[]}
 */
function rebuiltTabs() {
  gBrowser.tabContainer._invalidateCachedTabs();
  return [...gBrowser.tabs];
}

async function withOrdinaryTabs(callback) {
  const original = gBrowser.selectedTab;
  const baseline = [...gBrowser.tabs];
  const opened = [];
  try {
    for (let i = 0; i < 3; i++) {
      opened.push(
        await BrowserTestUtils.openNewForegroundTab(gBrowser, "about:blank")
      );
    }
    // Zen may insert new tabs at the top or bottom of the strip.
    const tabs = [...baseline, ...opened].sort((a, b) =>
      a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1
    );
    await callback(tabs, opened[1]);
  } finally {
    await BrowserTestUtils.switchTab(gBrowser, original);
    for (const tab of opened) {
      await BrowserTestUtils.removeTab(tab);
    }
  }
}

add_task(async function test_ordinary_tabs_rebuild_in_order() {
  await withOrdinaryTabs(tabs => {
    ok(
      tabs.every(tab => !tab.hasAttribute("glance-id")),
      "No glance is attached"
    );
    Assert.deepEqual(rebuiltTabs(), tabs, "The tab list keeps the strip order");
  });
});

add_task(async function test_glance_tab_follows_its_parent() {
  await withOrdinaryTabs(async (tabs, parent) => {
    await BrowserTestUtils.switchTab(gBrowser, parent);
    await openGlanceOnTab(window, glanceTab => {
      ok(parent.hasAttribute("glance-id"), "The parent knows it has a glance");
      ok(
        glanceTab.hasAttribute("zen-glance-tab"),
        "The glance is marked as a glance tab"
      );
      const expected = [...tabs];
      expected.splice(tabs.indexOf(parent) + 1, 0, glanceTab);
      Assert.deepEqual(
        rebuiltTabs(),
        expected,
        "The glance follows its parent and all ordinary tabs keep their order"
      );
    });
  });
});
