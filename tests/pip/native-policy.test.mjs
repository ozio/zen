import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
// Explicit input lets an archive-materialized candidate exercise its exact
// source before the full engine is prepared. The default checks imported code.
const nativeSource =
  process.env.ZEN_PIP_NATIVE_SOURCE ??
  join(here, "../../engine/widget/cocoa/nsCocoaWindow.mm");
const appShellSource = join(dirname(nativeSource), "nsAppShell.mm");
const unavailable =
  process.platform !== "darwin" ||
  !existsSync(nativeSource) ||
  !existsSync(appShellSource);

function method(source, signature) {
  const start = source.indexOf(signature);
  assert.notEqual(start, -1, signature);
  const open = source.indexOf("{", start);
  let depth = 1;
  let end = open + 1;
  for (; end < source.length && depth; end++) {
    if (source[end] === "{") depth++;
    if (source[end] === "}") depth--;
  }
  assert.equal(depth, 0, `Unbalanced method ${signature}`);
  return source.slice(start, end);
}

test(
  "native float policy preserves focused PiP, Little Zen and AppKit event routing",
  {
    skip:
      unavailable &&
      "requires macOS and imported or ZEN_PIP_NATIVE_SOURCE source",
  },
  () => {
    const source = readFileSync(nativeSource, "utf8");
    const update = method(
      source,
      "void nsCocoaWindow::UpdatePiPTrackpadWindowStyle()",
    );
    const set = method(
      source,
      "void nsCocoaWindow::SetFloatsOverFullscreenApplications(",
    );
    const send = method(
      readFileSync(appShellSource, "utf8"),
      "- (void)sendEvent:(NSEvent*)anEvent",
    );
    const template = readFileSync(
      join(here, "native-policy-harness.mm"),
      "utf8",
    );
    const scratch = mkdtempSync(join(tmpdir(), "zen-native-pip-"));
    try {
      const run = (name, setter) => {
        const input = join(scratch, `${name}.mm`);
        const output = join(scratch, name);
        writeFileSync(
          input,
          template
            .replace("// POLICY_METHODS", `${update}\n${setter}`)
            .replace("// SEND_EVENT_METHOD", send),
        );
        const compiled = spawnSync(
          "/usr/bin/xcrun",
          [
            "--sdk",
            "macosx",
            "clang++",
            "-std=c++17",
            "-framework",
            "AppKit",
            input,
            "-o",
            output,
          ],
          { encoding: "utf8" },
        );
        assert.equal(compiled.status, 0, compiled.stderr);
        return spawnSync(output, [], { encoding: "utf8" });
      };
      const integrated = run("integrated", set);
      assert.equal(integrated.status, 0, integrated.stderr);
      assert.match(integrated.stdout, /NATIVE_PIP_POLICY_PASSED/);

      // Prove that the harness detects the incoming setter's unconditional
      // non-activating style rather than merely certifying its own doubles.
      const unreconciled = set.replace(
        /\n  UpdatePiPTrackpadWindowStyle\(\);/,
        "",
      );
      assert.notEqual(unreconciled, set, "missing integration hook");
      const negative = run("unreconciled", unreconciled);
      assert.equal(negative.status, 1);
      assert.match(
        negative.stderr,
        /focused PiP loses physical pinch after opt-in/,
      );
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  },
);
