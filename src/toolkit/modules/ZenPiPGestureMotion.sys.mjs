/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Desktop points, top-left origin. Platform adapters own input and window APIs.
const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
const CENTER = { x: 0.5, y: 0.5 };
const STILL = { x: 0, y: 0 };
const COMPONENTS = ["x", "y", "width", "height"];
const PAN_RELEASE_DELTA = 6;
const PAN_VELOCITY_MULTIPLIER = 90;
const MOUSE_RELEASE_SPEED = 350;
const MOUSE_SAMPLE_MS = 80;
const RELEASE_PADDING = 10;
const SPRING_RESPONSE = 0.9;
const SPRING_DAMPING_RATIO = 0.9;
const SPRING_EPSILON = 0.2;
const frequency = (2 * Math.PI) / SPRING_RESPONSE;
const decay = SPRING_DAMPING_RATIO * frequency;
const oscillation = Math.sqrt(frequency ** 2 - decay ** 2);

function scaleLimits(rect, bounds) {
  const max = Math.min(bounds.width / rect.width, bounds.height / rect.height);
  return {
    min: Math.min(max, Math.max(160 / rect.width, 90 / rect.height)),
    max,
  };
}

function scaleAt(rect, scale, anchor) {
  const width = rect.width * scale;
  const height = rect.height * scale;
  return {
    x: rect.x + (rect.width - width) * anchor.x,
    y: rect.y + (rect.height - height) * anchor.y,
    width,
    height,
  };
}

function fitPosition(rect, bounds, correction = 1) {
  // Center oversize axes during the elastic portion of a pinch.
  const x =
    rect.width > bounds.width
      ? bounds.x + (bounds.width - rect.width) / 2
      : clamp(rect.x, bounds.x, bounds.x + bounds.width - rect.width);
  const y =
    rect.height > bounds.height
      ? bounds.y + (bounds.height - rect.height) / 2
      : clamp(rect.y, bounds.y, bounds.y + bounds.height - rect.height);
  return {
    ...rect,
    x: rect.x + (x - rect.x) * correction,
    y: rect.y + (y - rect.y) * correction,
  };
}

function limitOvertravel(rect, bounds, fraction = 1) {
  const fitted = fitPosition(rect, bounds);
  const maxX = Math.min(96, rect.width / 4);
  const maxY = Math.min(96, rect.height / 4);
  return {
    ...rect,
    x: fitted.x + clamp((rect.x - fitted.x) * fraction, -maxX, maxX),
    y: fitted.y + clamp((rect.y - fitted.y) * fraction, -maxY, maxY),
  };
}

export function fitPiPRect(rect, bounds, scale = 1, anchor = CENTER) {
  if (
    ![
      ...COMPONENTS.map((key) => rect[key]),
      ...COMPONENTS.map((key) => bounds[key]),
      scale,
    ].every(Number.isFinite) ||
    Math.min(rect.width, rect.height, bounds.width, bounds.height, scale) <= 0
  ) {
    throw new RangeError("Invalid PiP geometry");
  }
  const { min, max } = scaleLimits(rect, bounds);
  return fitPosition(scaleAt(rect, clamp(scale, min, max), anchor), bounds);
}

export function cornerPiPRect(rect, bounds, padding, dx, dy) {
  // Keep as much padding as fits without shrinking the video.
  const x = Math.min(padding, Math.max(0, (bounds.width - rect.width) / 2));
  const y = Math.min(padding, Math.max(0, (bounds.height - rect.height) / 2));
  return {
    ...rect,
    x: bounds.x + (dx > 0 ? bounds.width - rect.width - x : x),
    y: bounds.y + (dy > 0 ? bounds.height - rect.height - y : y),
  };
}

function releaseCorner(rect, anchor, screen, delta) {
  const x = rect.x + rect.width * anchor.x;
  const y = rect.y + rect.height * anchor.y;
  const heading = Math.atan2(delta.y, delta.x);
  let nearest = null;
  let angle = Math.PI / 4;
  for (const dx of [-1, 1]) {
    for (const dy of [-1, 1]) {
      const ray = Math.atan2(
        screen.y + (dy > 0 ? screen.height : 0) - y,
        screen.x + (dx > 0 ? screen.width : 0) - x,
      );
      const difference = Math.abs(ray - heading);
      const distance = Math.min(difference, 2 * Math.PI - difference);
      if (distance < angle) {
        nearest = { x: dx, y: dy };
        angle = distance;
      }
    }
  }
  return nearest;
}

export class ZenPiPGestureMotion {
  constructor(host) {
    this.host = host;
    this.phase = "idle";
    this.frame = null;
    this.generation = 0;
    this.bounds = null;
  }

  begin(phase, anchor, time = this.host.now()) {
    this.stop();
    this.bounds = { ...this.host.readBounds() };
    this.screen = { ...this.host.readScreen() };
    this.rect = { ...this.host.readRect() };
    this.start = this.rect;
    this.anchor = anchor
      ? {
          x: clamp((anchor.x - this.rect.x) / this.rect.width, 0, 1),
          y: clamp((anchor.y - this.rect.y) / this.rect.height, 0, 1),
        }
      : CENTER;
    this.phase = phase;
    this.travel = STILL;
    this.lastDelta = STILL;
    this.scale = 1;
    this.limit = null;
    this.mouseSamples = [{ time, x: this.rect.x, y: this.rect.y }];
  }

  pan(dx, dy, terminal = false) {
    if (this.phase !== "pan" || ![dx, dy].every(Number.isFinite)) {
      return;
    }
    if (!terminal) {
      this.lastDelta = { x: dx, y: dy };
    }
    this.travel = { x: this.travel.x + dx, y: this.travel.y + dy };
    const requested = {
      ...this.start,
      x: this.start.x + this.travel.x,
      y: this.start.y + this.travel.y,
    };
    // Keep the accumulated gesture relative to its start even over an edge.
    // Limit visible overtravel so a rapid swipe cannot lose the whole window.
    this.write(limitOvertravel(requested, this.bounds, 0.35));
  }

  // AppKit owns mouse movement. Observe actual positions until release.
  observePosition(rect, time = this.host.now()) {
    if (this.phase !== "mouse") {
      return;
    }
    if (rect.x !== this.rect.x || rect.y !== this.rect.y) {
      this.mouseSamples.push({ time, x: rect.x, y: rect.y });
      while (
        this.mouseSamples.length > 2 &&
        this.mouseSamples[1].time < time - MOUSE_SAMPLE_MS
      ) {
        this.mouseSamples.shift();
      }
    }
    this.rect = { ...rect };
  }

  mouseVelocity(time) {
    const first = this.mouseSamples[0];
    const last = this.mouseSamples.at(-1);
    if (time - last.time >= MOUSE_SAMPLE_MS || time <= first.time) {
      return STILL;
    }
    const seconds = (time - first.time) / 1000;
    return { x: (last.x - first.x) / seconds, y: (last.y - first.y) / seconds };
  }

  pinch(scale) {
    if (this.phase !== "pinch" || !Number.isFinite(scale) || scale <= 0) {
      return;
    }
    // Bound the accumulator against malformed extremes, while keeping a
    // continuous reversible scale in the practical range of the gesture.
    this.scale = clamp(this.scale * scale, 1e-6, 1e6);
    const { min, max } = scaleLimits(this.start, this.bounds);
    const limit = this.scale < min ? min : this.scale > max ? max : null;
    if (limit !== null && limit !== this.limit) {
      this.host.onPinchLimit?.();
    }
    this.limit = limit;
    const elastic =
      limit === null
        ? this.scale
        : limit + (Math.min(this.scale, 2 * max) - limit) * 0.1;
    this.write(
      fitPosition(scaleAt(this.start, elastic, this.anchor), this.bounds, 0.6),
    );
  }

  write(rect) {
    this.rect = rect;
    this.host.writeRect(rect);
  }

  end(time = this.host.now(), { cancelled = false } = {}) {
    if (this.phase === "idle" || this.phase === "spring") {
      return;
    }
    const source = this.phase;
    const reducedMotion = this.host.reduceMotion();
    const delta =
      source === "mouse" ? this.mouseVelocity(time) : this.lastDelta;
    const threshold =
      source === "mouse" ? MOUSE_RELEASE_SPEED : PAN_RELEASE_DELTA;
    const fling =
      !cancelled &&
      source !== "pinch" &&
      Math.hypot(delta.x, delta.y) > threshold &&
      !(source === "mouse" && reducedMotion);
    const corner = fling
      ? releaseCorner(this.rect, this.anchor, this.screen, delta)
      : null;
    let target =
      source === "pinch"
        ? fitPiPRect(this.start, this.bounds, this.scale, this.anchor)
        : fitPiPRect(this.rect, this.bounds);
    if (corner) {
      target = cornerPiPRect(
        target,
        this.bounds,
        RELEASE_PADDING,
        corner.x,
        corner.y,
      );
    }
    if (!cancelled && (source === "pinch" || (source === "pan" && fling))) {
      this.host.onCursorTarget?.(target);
    }
    const multiplier = source === "pan" ? PAN_VELOCITY_MULTIPLIER : 1;
    const velocity =
      fling && !reducedMotion
        ? { x: delta.x * multiplier, y: delta.y * multiplier }
        : STILL;
    this.spring(target, velocity, time, reducedMotion);
  }

  spring(target, velocity, startTime, immediate) {
    const start = this.rect;
    if (
      immediate ||
      (velocity === STILL &&
        COMPONENTS.every(
          (key) => Math.abs(start[key] - target[key]) < SPRING_EPSILON,
        ))
    ) {
      this.stop();
      this.write(target);
      return;
    }
    this.phase = "spring";
    const generation = this.generation;
    const tick = (time) => {
      if (generation !== this.generation) {
        return;
      }
      this.frame = null;
      const elapsed = Math.max(0, time - startTime) / 1000;
      const envelope = Math.exp(-decay * elapsed);
      const sin = Math.sin(oscillation * elapsed);
      const cos = Math.cos(oscillation * elapsed);
      const rect = {};
      let atRest = true;
      for (const key of COMPONENTS) {
        const offset = start[key] - target[key];
        const tangent = ((velocity[key] ?? 0) + decay * offset) / oscillation;
        rect[key] = target[key] + envelope * (offset * cos + tangent * sin);
        atRest &&= envelope * Math.hypot(offset, tangent) < SPRING_EPSILON;
      }
      if (atRest) {
        this.stop();
        this.write(target);
      } else {
        this.write(limitOvertravel(rect, this.bounds));
        if (this.generation === generation) {
          this.frame = this.host.requestFrame(tick);
        }
      }
    };
    this.frame = this.host.requestFrame(tick);
  }

  stop() {
    if (this.frame !== null) {
      this.host.cancelFrame(this.frame);
      this.frame = null;
    }
    this.generation++;
    this.phase = "idle";
  }
}
