/* Any copyright is dedicated to the Public Domain.
   https://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const { gZenSpaceRoutingManager } = ChromeUtils.importESModule(
  "resource:///modules/zen/spacerouting/ZenSpaceRoutingManager.sys.mjs"
);

const LITTLE_WINDOW_ROUTE = "little-window";
const MOST_RECENT_SPACE_ROUTE = "most-recent-space";

function openExternalLink(url, openerWindow = window) {
  const uri = Services.io.newURI(url);
  const principal = Services.scriptSecurityManager.createNullPrincipal({});
  return gZenSpaceRoutingManager.openExternalURI(
    uri,
    openerWindow,
    (target, routed) =>
      target.browserDOMWindow.openURI(
        uri,
        null,
        routed
          ? Ci.nsIBrowserDOMWindow.OPEN_NEWTAB
          : Ci.nsIBrowserDOMWindow.OPEN_DEFAULTWINDOW,
        Ci.nsIBrowserDOMWindow.OPEN_EXTERNAL,
        principal
      ),
    undefined,
    { allowLittleWindow: true, triggeringPrincipal: principal }
  );
}

add_setup(async function setup_external_routing() {
  await gZenSpaceRoutingManager.ready;
  const original = gZenSpaceRoutingManager.getDefaultExternalRoute();
  registerCleanupFunction(() =>
    gZenSpaceRoutingManager.setDefaultExternalRoute(original)
  );
});

add_task(async function test_external_links_can_use_a_little_window() {
  gZenSpaceRoutingManager.setDefaultExternalRoute(LITTLE_WINDOW_ROUTE);
  is(
    gZenSpaceRoutingManager.getDefaultExternalRoute(),
    LITTLE_WINDOW_ROUTE,
    "Links from other applications follow an explicit LittleZen destination"
  );

  const opened = BrowserTestUtils.domWindowOpenedAndLoaded();
  await openExternalLink(TEST_URL);
  const win = await opened;
  ok(ZenLittleWindow.isLittleWindow(win), "And it is a little window");
  await BrowserTestUtils.browserLoaded(
    win.gBrowser.selectedBrowser,
    false,
    TEST_URL
  );
  ok(!win.gZenLittleWindow.isUrlbarOnly, "Showing the page");
  await BrowserTestUtils.closeWindow(win);
});

add_task(async function test_external_links_follow_the_setting() {
  gZenSpaceRoutingManager.setDefaultExternalRoute(MOST_RECENT_SPACE_ROUTE);
  const regular = BrowserTestUtils.waitForNewTab(gBrowser, TEST_URL);
  await openExternalLink(TEST_URL);
  BrowserTestUtils.removeTab(await regular);
  gZenSpaceRoutingManager.setDefaultExternalRoute(LITTLE_WINDOW_ROUTE);
});

add_task(async function test_external_links_without_a_window() {
  gZenSpaceRoutingManager.setDefaultExternalRoute(LITTLE_WINDOW_ROUTE);
  ok(
    gZenSpaceRoutingManager.takesExternalUrisWithoutWindow,
    "Links that arrive with no window open are handed over"
  );
  // The command line uses a pending window promise on a cold launch.
  const pending = Promise.resolve(window);
  const opened = BrowserTestUtils.domWindowOpenedAndLoaded();
  await openExternalLink(TEST_URL, pending);
  const win = await opened;
  ok(ZenLittleWindow.isLittleWindow(win), "The link got a little window");
  await BrowserTestUtils.closeWindow(win);

  gZenSpaceRoutingManager.setDefaultExternalRoute(MOST_RECENT_SPACE_ROUTE);
  const tabOpened = BrowserTestUtils.waitForNewTab(gBrowser, TEST_URL);
  await openExternalLink(TEST_URL, pending);
  BrowserTestUtils.removeTab(await tabOpened);
  ok(true, "And a tab in the regular window when a space is what was picked");
  gZenSpaceRoutingManager.setDefaultExternalRoute(LITTLE_WINDOW_ROUTE);
});

add_task(async function test_external_link_for_a_window_still_starting() {
  gZenSpaceRoutingManager.setDefaultExternalRoute(LITTLE_WINDOW_ROUTE);
  await SpecialPowers.pushPrefEnv({
    set: [["zen.window-sync.enabled", false]],
  });
  const starting = OpenBrowserWindow();
  const opened = TestUtils.topicObserved(
    "browser-delayed-startup-finished",
    subject => ZenLittleWindow.isLittleWindow(subject)
  );
  const routed = openExternalLink(TEST_URL, starting);
  ok(!starting.gZenStartup?.isReady, "The source window is still starting");
  await routed;
  const [win] = await opened;
  ok(true, "And gets a little window");
  await BrowserTestUtils.closeWindow(win);
  await starting.gZenStartup.promiseInitialized;
  await BrowserTestUtils.closeWindow(starting);
  await SpecialPowers.popPrefEnv();
});

add_task(async function test_external_link_from_the_command_line() {
  gZenSpaceRoutingManager.setDefaultExternalRoute(LITTLE_WINDOW_ROUTE);
  const handler = Cc["@mozilla.org/browser/final-clh;1"].getService(
    Ci.nsICommandLineHandler
  );
  const opened = TestUtils.topicObserved(
    "browser-delayed-startup-finished",
    subject => ZenLittleWindow.isLittleWindow(subject)
  );
  handler.handle(
    Cu.createCommandLine(
      ["-url", TEST_URL],
      null,
      Ci.nsICommandLine.STATE_REMOTE_EXPLICIT
    )
  );
  const [win] = await opened;
  await BrowserTestUtils.browserLoaded(
    win.gBrowser.selectedBrowser,
    false,
    TEST_URL
  );
  ok(true, "A link handed to the running application opens a little window");
  await BrowserTestUtils.closeWindow(win);
});

add_task(async function test_manual_rule_can_choose_a_little_window() {
  gZenSpaceRoutingManager.setDefaultExternalRoute("first-space");
  const route = gZenSpaceRoutingManager.createNewRoute();
  Object.assign(route, {
    reference: TEST_URL,
    matchType: "equal-to",
    openIn: LITTLE_WINDOW_ROUTE,
  });
  gZenSpaceRoutingManager.updateRoute(route);
  try {
    const opened = BrowserTestUtils.domWindowOpenedAndLoaded();
    await openExternalLink(TEST_URL);
    const win = await opened;
    ok(
      ZenLittleWindow.isLittleWindow(win),
      "A manual LittleZen rule takes precedence over the fallback"
    );
    await BrowserTestUtils.closeWindow(win);
  } finally {
    gZenSpaceRoutingManager.removeRoute(route.id);
  }
});

add_task(async function test_background_little_window_route_uses_a_space() {
  gZenSpaceRoutingManager.setDefaultExternalRoute(LITTLE_WINDOW_ROUTE);
  const first = gZenWorkspaces.getWorkspaces()[0];
  const active = gZenWorkspaces.activeWorkspace;
  const opened = BrowserTestUtils.waitForNewTab(gBrowser, TEST_URL);
  const handler = Cc["@mozilla.org/browser/final-clh;1"].getService(
    Ci.nsICommandLineHandler
  );
  handler.handle(
    Cu.createCommandLine(
      ["-url-background", TEST_URL],
      null,
      Ci.nsICommandLine.STATE_REMOTE_EXPLICIT
    )
  );
  const tab = await opened;
  await TestUtils.waitForCondition(
    () => tab.getAttribute("zen-workspace-id") === first.uuid,
    "Background uses the first Space instead of a foreground little window"
  );
  is(
    tab.userContextId,
    first.containerTabId ?? 0,
    "The initial load has that Space's container"
  );
  is(
    gZenWorkspaces.activeWorkspace,
    active,
    "Background keeps the active Space"
  );
  BrowserTestUtils.removeTab(tab);
});
