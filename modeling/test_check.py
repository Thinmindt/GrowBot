"""The check fails when a part, a file or a CadQuery call is wrong.

    python -m unittest discover modeling
"""
import contextlib
import io
import tempfile
import unittest
from functools import partial
from unittest import mock

import cadquery as cq

import check
import leg_joint


def run(*args, script=check):
    """A script's exit code and what it printed."""
    printed = io.StringIO()
    with tempfile.TemporaryDirectory() as out, contextlib.redirect_stdout(printed):
        code = script.main(["--out", out, *args])
    return code, printed.getvalue()


class CheckTest(unittest.TestCase):
    def test_good_pair_passes(self):
        code, printed = run()
        self.assertEqual(code, 0)
        self.assertIn("no overlap", printed)

    def test_tight_socket_overlaps(self):
        code, printed = run("--tight")
        self.assertEqual(code, 3)
        self.assertIn("129.6 mm3", printed)

    def test_parts_standing_apart_do_not_fit(self):
        away = check.make_block(check.GAP).translate((50, 0, 0))
        with contextlib.redirect_stdout(io.StringIO()), self.assertRaisesRegex(SystemExit, "FAIL gap"):
            check.check_fit(check.make_bar(), away)

    def test_wrong_result_fails(self):
        read_stl = check.read_stl
        wrong = {
            "bar with tongue x": mock.patch.object(check, "BAR", (22, 13, 20)),
            "bar with tongue and hole": mock.patch.object(check, "HOLE_DIAMETER", 2.9),
            "STEP read back": mock.patch.object(cq.importers, "importStep", lambda path: check.make_block(0)),
            "STL edges": mock.patch.object(check, "read_stl", lambda path: read_stl(path)[1:]),
            "STL, mm3": mock.patch.object(cq.exporters, "export", partial(cq.exporters.export, angularTolerance=0.7)),
            "picture": mock.patch.object(check, "pulled_apart", lambda bar, block: bar),
        }
        for name, patch in wrong.items():
            with self.subTest(name), patch, self.assertRaisesRegex(SystemExit, f"FAIL {name}"):
                run()

    def test_every_listed_call_is_covered(self):
        for owner, name in check.CALLS:
            does_nothing = mock.patch.object(owner, name, lambda first, *args, **kwargs: first)
            script = leg_joint if (owner, name) in check.LEG_JOINT_CALLS else check
            with self.subTest(call=f"{owner.__name__}.{name}"), does_nothing:
                try:
                    code, _ = run(script=script)
                except (Exception, SystemExit):
                    continue
                self.assertNotEqual(code, 0)
