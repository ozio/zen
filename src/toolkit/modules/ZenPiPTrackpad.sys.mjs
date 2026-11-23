/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import {
  ZenPiPGestureMotion,
  cornerPiPRect,
  fitPiPRect,
} from "./ZenPiPGestureMotion.sys.mjs";

const PREF = "zen.pip.trackpad.enabled";
const PHASE_START = "MozZenPiPTrackpadStart";
const PHASE_END = "MozZenPiPTrackpadEnd";
const PHASE_CANCEL = "MozZenPiPTrackpadCancel";
const NATIVE_PAN = "MozZenPiPTrackpadPan";
const NATIVE_PINCH = "MozZenPiPTrackpadPinch";
const MOUSE_START = "MozZenPiPMouseStart";
const MOUSE_MOVE = "MozZenPiPMouseMove";
const MOUSE_END = "MozZenPiPMouseEnd";
const LIVE_RESIZE = "MozZenPiPLiveResize";
const CAPTURE_ATTRIBUTE = "zen-pip-trackpad-capture";
const EXCLUDED_TARGETS =
  "input,select,textarea,[role=slider],#settings,#playbackRateSettings";
const EVENTS = [
  "wheel",
  PHASE_START,
  PHASE_END,
  PHASE_CANCEL,
  NATIVE_PAN,
  NATIVE_PINCH,
  MOUSE_START,
  MOUSE_MOVE,
  MOUSE_END,
  LIVE_RESIZE,
  "pointerdown",
  "keydown",
  "resize",
  "MozDOMFullscreen:Entered",
  "MozDOMFullscreen:Exited",
  "unload",
];

export class ZenPiPTrackpad {
  constructor(window, { platform, prefs, onMove = () => {} }) {
    this.window = window;
    this.platform = platform;
    this.prefs = prefs;
    this.destroyed = false;
    this.fullscreenPending = false;
    this.lastSize = null;
    this.geometryFrame = null;
    this.pendingRect = null;
    this.pinchLimit = false;
    this.nativeGesture = null;
    this.onMove = onMove;
    this.reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    this.motion = new ZenPiPGestureMotion({
      now: () => window.performance.now(),
      readRect: () => this.readRect(),
      readBounds: () => this.readBounds(),
      readScreen: () => ({
        x: window.screen.left,
        y: window.screen.top,
        width: window.screen.width,
        height: window.screen.height,
      }),
      reduceMotion: () => this.reducedMotion.matches,
      writeRect: (rect) => {
        if (this.nativeGesture === "pan" || this.nativeGesture === "pinch") {
          // Keep all input deltas in the model. Present one rectangle per
          // refresh regardless of how many AppKit events arrived this frame.
          this.pendingRect = rect;
          this.geometryFrame ??= window.requestAnimationFrame(() => {
            this.geometryFrame = null;
            this.flushGeometry();
          });
        } else {
          this.applyGeometry(rect);
        }
      },
      onPinchLimit: () => {
        this.pinchLimit = true;
      },
      onCursorTarget: (rect) => {
        this.setNativeFrame(rect, true);
      },
      requestFrame: (callback) =>
        window.requestAnimationFrame((time) => {
          if (this.enabled && this.sameScreenBounds) {
            callback(time);
          } else {
            this.cancelGesture();
          }
        }),
      cancelFrame: (frame) => window.cancelAnimationFrame(frame),
    });

    if (platform === "macosx") {
      for (const type of EVENTS) {
        window.addEventListener(type, this, { capture: true, passive: false });
      }
      prefs.addObserver(PREF, this);
    }
  }

  get enabled() {
    return (
      !this.destroyed &&
      this.platform === "macosx" &&
      !this.fullscreenPending &&
      this.prefs.getBoolPref(PREF, true) &&
      !this.window.closed &&
      !this.window.fullScreen &&
      !this.window.document.fullscreenElement
    );
  }

  readRect() {
    const { x, y, width, height } = this.window.windowUtils.getZenPiPFrame();
    return { x, y, width, height };
  }

  readBounds() {
    const { availLeft, availTop, availWidth, availHeight } = this.window.screen;
    return {
      x: availLeft,
      y: availTop,
      width: availWidth,
      height: availHeight,
    };
  }

  get sameScreenBounds() {
    const bounds = this.motion.bounds;
    const current = this.readBounds();
    return (
      !bounds ||
      Object.keys(current).every((key) => bounds[key] === current[key])
    );
  }

  observe() {
    if (!this.enabled) {
      this.cancelGesture();
    }
  }

  suspendForFullscreen() {
    this.cancelGesture(true);
    this.fullscreenPending = true;
  }

  resumeAfterFullscreen() {
    this.fullscreenPending = false;
    this.cancelGesture();
  }

  setNativeFrame({ x, y, width, height }, releaseCursor, haptic = false) {
    return this.window.windowUtils.setZenPiPFrame(
      x,
      y,
      width,
      height,
      releaseCursor,
      haptic,
    );
  }

  applyGeometry(rect, haptic) {
    // The widget updates its AppKit frame synchronously. DOM resize events
    // can coalesce, so compare against the actual most recent native size.
    this.lastSize = this.setNativeFrame(rect, false, haptic);
    this.onMove();
  }

  flushGeometry() {
    if (this.geometryFrame !== null) {
      this.window.cancelAnimationFrame(this.geometryFrame);
      this.geometryFrame = null;
    }
    const rect = this.pendingRect;
    const haptic = this.pinchLimit;
    this.pendingRect = null;
    this.pinchLimit = false;
    if (rect && this.enabled) {
      if (this.sameScreenBounds) {
        this.applyGeometry(rect, haptic);
      } else {
        this.cancelGesture();
      }
    }
  }

  releaseCapture() {
    this.nativeGesture = null;
    this.window.document.documentElement.removeAttribute(CAPTURE_ATTRIBUTE);
  }

  cancelGesture(fit = false) {
    this.releaseCapture();
    if (this.geometryFrame !== null) {
      this.window.cancelAnimationFrame(this.geometryFrame);
      this.geometryFrame = null;
    }
    this.pendingRect = null;
    this.pinchLimit = false;
    const active = this.motion.phase !== "idle";
    this.motion.stop();
    if (fit && active && this.enabled && this.sameScreenBounds) {
      this.applyGeometry(fitPiPRect(this.readRect(), this.motion.bounds));
    }
  }

  moveToCorner(dx, dy) {
    if (!this.enabled) {
      return false;
    }
    this.cancelGesture();
    const bounds = this.readBounds();
    const padding = Math.max(
      0,
      this.prefs.getIntPref("zen.pip.trackpad.edge-padding", 16),
    );
    this.applyGeometry(
      cornerPiPRect(
        fitPiPRect(this.readRect(), bounds),
        bounds,
        padding,
        dx,
        dy,
      ),
    );
    return true;
  }

  acceptsInput(event, target = event.target) {
    return (
      event.deltaMode === 0 &&
      !event.metaKey &&
      !event.altKey &&
      !event.shiftKey &&
      !event.buttons &&
      Number.isFinite(event.deltaX) &&
      Number.isFinite(event.deltaY) &&
      !target?.closest?.(EXCLUDED_TARGETS)
    );
  }

  handleEvent(event) {
    if (!event.isTrusted) {
      return;
    }
    switch (event.type) {
      case "unload":
        this.destroy();
        return;
      case "MozDOMFullscreen:Entered":
      case "MozDOMFullscreen:Exited":
        this.resumeAfterFullscreen();
        return;
      case "pointerdown":
      case LIVE_RESIZE:
        this.cancelGesture(event.type === "pointerdown");
        this.lastSize = null;
        return;
      case "keydown":
        if (event.key === "Escape") {
          this.cancelGesture(true);
        }
        return;
      case "resize": {
        if (!this.enabled || this.motion.phase === "idle") {
          return;
        }
        const { width, height } = this.readRect();
        if (
          width !== this.lastSize?.width ||
          height !== this.lastSize?.height ||
          !this.sameScreenBounds
        ) {
          this.cancelGesture();
        }
        return;
      }
    }
    if (!this.enabled) {
      return;
    }
    const time = this.window.performance.now();
    switch (event.type) {
      case MOUSE_START:
      case PHASE_START: {
        const target = this.window.document.elementFromPoint(
          event.clientX,
          event.clientY,
        );
        if (!event.cancelable || !target || !this.acceptsInput(event, target)) {
          return;
        }
        this.cancelGesture();
        const type =
          event.type === MOUSE_START
            ? "mouse"
            : event.ctrlKey
              ? "pinch"
              : "pan";
        this.motion.begin(type, { x: event.screenX, y: event.screenY }, time);
        this.lastSize = this.motion.rect;
        this.nativeGesture = type;
        this.window.document.documentElement.setAttribute(
          CAPTURE_ATTRIBUTE,
          type,
        );
        event.preventDefault();
        break;
      }
      case MOUSE_MOVE:
      case MOUSE_END:
        if (this.nativeGesture !== "mouse") {
          return;
        }
        if (!this.sameScreenBounds || !this.acceptsInput(event)) {
          this.cancelGesture();
          return;
        }
        this.motion.observePosition(this.readRect(), time);
        if (event.type === MOUSE_END) {
          this.releaseCapture();
          this.motion.end(time);
        }
        event.preventDefault();
        break;
      case PHASE_END:
      case PHASE_CANCEL: {
        const cancelled = event.type === PHASE_CANCEL;
        if (!this.nativeGesture) {
          if (cancelled) {
            this.cancelGesture(true);
          }
          return;
        }
        if (
          !this.sameScreenBounds ||
          (cancelled && this.nativeGesture === "mouse")
        ) {
          this.cancelGesture();
        } else {
          if (cancelled) {
            // Discard input that never appeared onscreen.
            this.pendingRect = null;
            this.pinchLimit = false;
          }
          this.flushGeometry();
          // Start the spring at the visible AppKit frame, including any
          // quantization of the last requested rectangle.
          this.motion.rect = this.readRect();
          if (cancelled && this.nativeGesture === "pinch") {
            this.motion.scale =
              this.motion.rect.width / this.motion.start.width;
          }
          this.releaseCapture();
          this.motion.end(time, { cancelled });
        }
        event.preventDefault();
        break;
      }
      case NATIVE_PAN:
      case NATIVE_PINCH: {
        const pinch = event.type === NATIVE_PINCH;
        if (
          this.nativeGesture !== (pinch ? "pinch" : "pan") ||
          !this.sameScreenBounds ||
          !this.acceptsInput(event)
        ) {
          return;
        }
        if (pinch) {
          // NSEvent magnification is incremental. The model accumulates it
          // against the original frame and fixed pointer anchor.
          this.motion.pinch(1 + event.deltaY);
        } else {
          this.motion.pan(event.deltaX, event.deltaY, event.detail === 1);
        }
        event.preventDefault();
        event.stopPropagation();
        break;
      }
      case "wheel": {
        // Keep the existing unphased pixel-wheel path. A native finger
        // gesture has its own owner and its OS momentum is never reapplied.
        if (!this.acceptsInput(event) || this.nativeGesture) {
          return;
        }
        if (!event.mozIsMomentum) {
          this.cancelGesture();
          const rect = this.readRect();
          const bounds = this.readBounds();
          if (event.ctrlKey) {
            const scale = Math.exp(
              Math.max(-2, Math.min(2, -event.deltaY / 100)),
            );
            this.applyGeometry(fitPiPRect(rect, bounds, scale));
          } else {
            this.applyGeometry(
              fitPiPRect(
                {
                  ...rect,
                  x: rect.x - event.deltaX,
                  y: rect.y - event.deltaY,
                },
                bounds,
              ),
            );
          }
        }
        event.preventDefault();
        event.stopPropagation();
        break;
      }
    }
  }

  destroy() {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.cancelGesture();
    if (this.platform === "macosx") {
      for (const type of EVENTS) {
        this.window.removeEventListener(type, this, { capture: true });
      }
      this.prefs.removeObserver(PREF, this);
    }
  }
}
