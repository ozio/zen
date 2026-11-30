"""Bootstrap tools stay child-scoped and cannot shadow the pinned runtimes."""
import os
from pathlib import Path
from types import SimpleNamespace
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from core import build_env


class BootstrapEnvironmentTests(unittest.TestCase):
    def test_owned_bootstrap_bin_is_visible_only_in_child_after_pinned_tools(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            local = root / "local"
            owned = local / "mozbuild" / "bin"
            owned.mkdir(parents=True)
            chain = {name: {"path": str(root / name / "bin" / name)}
                     for name in ("node", "python", "rust")}
            chain["pins"] = {"rust": "1.95.0"}
            with patch.dict(os.environ, {"PATH": str(root / "inherited")}), \
                    patch("core.shutil.which", return_value=None):
                before = dict(os.environ)
                child = build_env(SimpleNamespace(local=local), chain)
                self.assertEqual(dict(os.environ), before)
            paths = child["PATH"].split(os.pathsep)
            self.assertIn(str(owned), paths)
            for name in ("node", "python", "rust"):
                self.assertLess(paths.index(str(root / name / "bin")), paths.index(str(owned)))
            self.assertLess(paths.index(str(owned)), paths.index(str(root / "inherited")))
            self.assertEqual(child["RUSTUP_TOOLCHAIN"], "1.95.0")
            self.assertEqual(child["MOZBUILD_STATE_PATH"], str(local / "mozbuild"))
