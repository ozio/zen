# PiP trackpad gestures on macOS

Drag the video with two fingers, pinch around the point under the cursor, and throw it toward a corner. The shared motion model uses desktop points. Cocoa owns native gesture capture, cursor visibility and window updates. The adapter is enabled on macOS. Windows and Linux need their own input and window adapters.

## Input and release

- Cocoa claims phase-bearing precise scroll and magnify only on the privileged media PiP player. Sliders and settings receive their ordinary input. The original owner retains the gesture when the video moves away from the pointer. The last finger event contributes to movement, and the OS momentum tail is consumed once the fingers lift.
- Pan accumulates from the initial frame. Over the screen edge, 35% of the excess contributes to visible movement. The preceding delivered delta must exceed 6 points to qualify for a throw. Ended can move the window but leaves that sample intact. The starting spring velocity on each axis is 90 times the preceding delta.
- A throw aims from the current grab point to the nearest corner direction within 45° of travel. It uses the full monitor frame to choose the corner and the available area for the destination. The release gap is 10 points, compressed when the window nearly fills an axis. The explicit Cmd+drag corner command keeps its own 16-point default preference.
- AppKit moves the window during an ordinary mouse drag. The adapter samples native positions for release velocity. A fresh speed above 350 points per second can throw to a corner. Reduce Motion suppresses the mouse throw and applies the finger release target immediately.
- Pinch accumulates incremental AppKit magnification relative to the initial size and anchors it under the initial pointer. Limits pass through 10% of the excess scale, with feedback on crossing and a spring back into range. The final maximum is the entire work area, fitted to the video's ratio. Live pinch applies 60% of the correction required to stay onscreen. A standalone Ctrl+pixel wheel retains its centered resize shortcut.
- The release spring animates position and size together with a 0.9-second response and damping ratio 0.9. The next gesture starts from the actual frame. The native live-resize delegate, a screen change, fullscreen, or closure can stop animation.

The reference for the release parameters and cursor timing is the [Arc binary research](arc-pip-research.md). The implementation uses the existing Gecko video clone and PiP controls. The source video retains its normal ended, loop and explicit Play behavior.

## Cursor and native geometry

At accepted pan Began, AppKit hides the cursor until the mouse moves. An eligible throw can warp it to the original grab offset inside the **destination** before the spring runs. The native bridge checks that the mouse location still matches its initial location and that the gesture lasted at least 150 ms or follows a previous warp without a mouse move. A following pinch can use that retained warp state and maps the grab offset proportionally into the new size. The cursor stays hidden after a successful warp until the next mouse movement. Cancellation, Escape, click, application deactivation, preference disable and closing the player clear the native cursor state.

Each live gesture submits at most one position and size per refresh, plus the final pending frame at release. The chrome adapter calls `window.windowUtils.setZenPiPFrame` on the media PiP widget. Cocoa submits the fractional rectangle in one `setFrame:display:` call. For that call, the player skips AppKit's default screen clamp so brief elastic movement can reach the visible window. The existing AppKit delegates propagate movement and resize to Gecko, and the spring starts from the actual frame AppKit reports. A resize notification compares against the last actual native size. Native border resizing keeps ownership in AppKit.

The foreground-window style workaround from Firefox 159 remains in place. A scoped NSEvent global monitor can finish an owned gesture if events reach another app. Mouse movement in this monitor only clears outstanding cursor state. Delivery of physical magnify while another application has focus remains a separate limitation. [Prior macOS validation](pip-trackpad-validation.md#focused-player-regression-3-november-2026)

## Reviewed upstream references

This is an independent implementation informed by both closed PRs. Neither original PR is merged wholesale into the fork.

| PR | Author | Reviewed head | Ideas and findings |
|---|---|---|---|
| [13828](https://github.com/zen-browser/desktop/pull/13828) | Laurie / laurienicholas | `7f7f5816b0124180776bb430e774fe465b959f12` | Direct wheel movement and centered wheel resize; no release/inertia lifecycle, incomplete aspect/height bounds |
| [15176](https://github.com/zen-browser/desktop/pull/15176) | Dolgirev Leonid / dlgrv | `20afb0d2683ad55a5f3b2d196d84cf426f73d208` | macOS corner animation and preference idea; distance/quiet-time snap instead of the requested live pan, pinch and release velocity |

PR 13828's reviewed base is `8f905e7abd9d4b0c145ea9f5ad3b02190308831f`; PR 15176's is `e89bd7796e2dcecaf0c483a795225ed9ec549bbd`. The first head includes an upstream-only merge; its original PiP feature commit is `26af9a794759966931f73d4006b7a3e50d5e94b1`. Discussions and exact pinned diffs were reviewed. Both were closed under upstream's generated-code policy; neither has successful CI evidence at the reviewed head. Those facts do not establish technical correctness. Original Gecko/Zen behavior and MPL licensing are retained.

## Verification

Run `node --test tests/pip/gestures.test.mjs tests/pip/auto-popout.test.mjs` with the managed Node. The tests cover terminal samples, directional release, the spring, resistance, pointer anchoring, wide size limits, refresh rates, resize ownership and gesture interruption.

Import fresh patches and run a full build before packaging an isolated Playground candidate. The loopback `/pip` fixture served by `tools/compatibility/probe_server.py` provides a synthetic video. Verify trusted scroll and magnify phases against the native widget and measure cursor coordinates separately from window geometry. Follow with physical trackpad and mouse checks for cursor visibility, resize quality, 60 Hz and ProMotion, and a second display. [Build controls](../DEVELOPMENT.md)
