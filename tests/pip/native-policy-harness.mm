/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// The test runner inserts the actual imported methods. These doubles exercise
// their state transitions without creating an NSApplication or native window.
#import <AppKit/AppKit.h>
#include <cstdio>
#include <cstdlib>

static int sRouted = 0, sFinished = 0, sSent = 0, sNotified = 0;
static bool sClaim = false;

@interface TestWindow : NSObject
@property NSWindowStyleMask styleMask;
@property BOOL isKeyWindow;
@end
@implementation TestWindow
@end

@interface TestEvent : NSObject
@property NSEventType type;
@property short subtype;
@end
@implementation TestEvent
@end

@interface TestApplicationBase : NSObject
- (void)sendEvent:(TestEvent*)event;
@end
@implementation TestApplicationBase
- (void)sendEvent:(TestEvent*)event { ++sSent; }
@end

@interface TestApplication : TestApplicationBase
@property BOOL isActive;
@end
static TestApplication* sTestApplication;

#define NSApp sTestApplication
#define NSEvent TestEvent
#define NS_OBJC_BEGIN_TRY_IGNORE_BLOCK
#define NS_OBJC_END_TRY_IGNORE_BLOCK
template <typename T> using RefPtr = T*;
template <typename T> using nsCOMPtr = T*;
struct nsAutoRetainCocoaObject {
  explicit nsAutoRetainCocoaObject(id) {}
};
namespace Preferences {
static bool sEnabled = true;
static bool GetBool(const char*, bool) { return sEnabled; }
}
enum class PiPType { MediaPiP, Other };

class nsCocoaWindow {
 public:
  bool mIsPiPTrackpadWindow = true, mOnDestroyCalled = false;
  bool mInFullScreenMode = false, mFloatsOverFullscreenApplications = false;
  bool mSupportsNativeFullscreen = true;
  PiPType mPiPType = PiPType::MediaPiP;
  TestWindow* mWindow = nil;
  bool FloatsOverFullscreenApplications() const {
    return mFloatsOverFullscreenApplications;
  }
  void SetSupportsNativeFullscreen(bool value) {
    mSupportsNativeFullscreen = value;
  }
  void UpdatePiPTrackpadWindowStyle();
  void SetFloatsOverFullscreenApplications(bool);
  static bool RoutePiPTrackpadEvent(TestEvent*) { ++sRouted; return sClaim; }
  static void FinishPiPMouseDrag(TestEvent*) { ++sFinished; }
};

struct nsIObserverService {
  void NotifyObservers(void*, const char*, void*) { ++sNotified; }
};
namespace mozilla {
struct HangMonitor { void NotifyActivity() {} };
static HangMonitor BackgroundHangMonitor() { return {}; }
namespace services {
static nsIObserverService* GetObserverService() {
  static nsIObserverService observer;
  return &observer;
}
}
}
static const short kEventSubtypeNativeTest = 100;

// POLICY_METHODS

@implementation TestApplication
// SEND_EVENT_METHOD
@end

static void Require(bool value, const char* message) {
  if (!value) { std::fprintf(stderr, "%s\n", message); std::exit(1); }
}
static bool Nonactivating(const nsCocoaWindow& widget) {
  return widget.mWindow.styleMask & NSWindowStyleMaskNonactivatingPanel;
}

int main() {
  @autoreleasepool {
    sTestApplication = [TestApplication new];
    sTestApplication.isActive = YES;
    nsCocoaWindow pip;
    pip.mWindow = [TestWindow new];
    pip.mWindow.isKeyWindow = YES;
    pip.mWindow.styleMask = NSWindowStyleMaskTitled;
    pip.SetFloatsOverFullscreenApplications(true);
    Require(!Nonactivating(pip), "focused PiP loses physical pinch after opt-in");
    pip.SetFloatsOverFullscreenApplications(true);
    Require(!Nonactivating(pip), "attribute resync disables physical pinch");
    Require(pip.mWindow.styleMask & NSWindowStyleMaskTitled, "unrelated style lost");
    Require(!pip.mSupportsNativeFullscreen, "floating window lost Auxiliary policy");

    pip.mWindow.isKeyWindow = NO;
    pip.UpdatePiPTrackpadWindowStyle();
    Require(Nonactivating(pip), "blurred PiP cannot float over fullscreen");
    pip.mWindow.isKeyWindow = YES;
    sTestApplication.isActive = NO;
    pip.UpdatePiPTrackpadWindowStyle();
    Require(Nonactivating(pip), "inactive PiP cannot float over fullscreen");
    sTestApplication.isActive = YES;
    Preferences::sEnabled = false;
    pip.UpdatePiPTrackpadWindowStyle();
    Require(Nonactivating(pip), "disabled trackpad changed background policy");
    Preferences::sEnabled = true;
    pip.UpdatePiPTrackpadWindowStyle();
    Require(!Nonactivating(pip), "re-enabled trackpad cannot receive pinch");
    pip.mInFullScreenMode = true;
    pip.UpdatePiPTrackpadWindowStyle();
    Require(Nonactivating(pip), "fullscreen PiP lost its background style");
    pip.mInFullScreenMode = false;
    pip.SetFloatsOverFullscreenApplications(false);
    pip.mWindow.isKeyWindow = NO;
    pip.UpdatePiPTrackpadWindowStyle();
    Require(!Nonactivating(pip), "explicit float opt-out was ignored");

    nsCocoaWindow little;
    little.mIsPiPTrackpadWindow = false;
    little.mPiPType = PiPType::Other;
    little.mWindow = [TestWindow new];
    little.mWindow.isKeyWindow = YES;
    little.SetFloatsOverFullscreenApplications(true);
    Require(Nonactivating(little), "Little Zen inherited PiP pinch workaround");

    TestEvent* event = [TestEvent new];
    event.type = NSEventTypeApplicationDefined;
    event.subtype = kEventSubtypeNativeTest;
    [sTestApplication sendEvent:event];
    Require(sNotified == 1 && sRouted == 0 && sSent == 0 && sFinished == 0,
            "Firefox native test event escaped its interception");
    event.type = NSEventTypeScrollWheel;
    sClaim = true;
    [sTestApplication sendEvent:event];
    Require(sRouted == 1 && sSent == 0 && sFinished == 0,
            "claimed PiP input was also sent to AppKit");
    sClaim = false;
    [sTestApplication sendEvent:event];
    Require(sRouted == 2 && sSent == 1 && sFinished == 1,
            "ordinary input or native drag completion was lost");
    [event release];
    [little.mWindow release];
    [pip.mWindow release];
    [sTestApplication release];
    std::puts("NATIVE_PIP_POLICY_PASSED");
  }
}
