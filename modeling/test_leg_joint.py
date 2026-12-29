"""leg_joint.py passes its parts, and fails on a wrong size, an overlap or a wrong STEP or STL file.

    python -m unittest discover modeling
"""
import contextlib
import io
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import cadquery as cq

import leg_joint


def run():
    """The script's exit code, what it printed and the files it wrote."""
    printed = io.StringIO()
    with tempfile.TemporaryDirectory() as out, contextlib.redirect_stdout(printed):
        code = leg_joint.main(["--out", out])
        files = sorted(path.name for path in Path(out).iterdir())
    return code, printed.getvalue(), files


class LegJointTest(unittest.TestCase):
    def test_good_parts_pass(self):
        code, printed, files = run()
        self.assertEqual(code, 0)
        pieces = ("stub", "end-0.1", "end-0.2", "end-0.3")
        step_and_stl = [f"{piece}.{kind}" for piece in pieces for kind in ("step", "stl")]
        self.assertEqual(files, sorted([*step_and_stl, "apart.svg", "cut.svg", "together.svg"]))
        for gap in (0.1, 0.2, 0.3):
            self.assertIn(f"end-{gap} gap on the screw side: {gap}, wanted {gap}", printed)
            self.assertIn(f"foot-{gap} gap on the body side: {2 * gap:g}, wanted {2 * gap:g}", printed)

    def test_wrong_result_fails(self):
        make_stub, make_end = leg_joint.make_stub, leg_joint.make_end
        read_stl, export = leg_joint.read_stl, cq.exporters.export

        def stub_and_a_crumb():
            crumb = leg_joint.block_on_floor((1, 1, 1)).translate((40, 0, 0))
            return cq.Workplane(cq.Compound.makeCompound([make_stub().val(), crumb.val()]))

        def export_in_micrometres(shape, path, *args, **kwargs):
            export(shape, path, *args, **kwargs)
            if path.endswith(".step"):
                Path(path).write_text(Path(path).read_text().replace(".MILLI.", ".MICRO."))

        wrong = {
            "stub solids": mock.patch.object(leg_joint, "make_stub", stub_and_a_crumb),
            "end-0.1 socket width": mock.patch.object(leg_joint, "make_end", lambda gap: make_end(gap + 0.05)),
            "foot-0.1 length": mock.patch.object(leg_joint, "FOOT_LENGTH", 25),
            "foot-0.1 pivot to sole": mock.patch.object(leg_joint, "CUT_BELOW_PIVOT", 49),
            "overlap: end-0.1": mock.patch.object(leg_joint, "SOCKET_DEPTH", 14.7),
            "overlap: foot-0.1": mock.patch.object(leg_joint, "FOOT_OUTER_WALL", 3.5),
            "stub STEP says millimetres": mock.patch.object(cq.exporters, "export", export_in_micrometres),
            "stub STEP size y": mock.patch.object(leg_joint, "as_printed_stub", lambda stub: stub),
            "stub STL edges": mock.patch.object(leg_joint, "read_stl", lambda path: read_stl(path)[1:]),
            "stub STL, mm3": mock.patch.object(leg_joint, "read_stl", lambda path: read_stl(path)[:0]),
        }
        for name, patch in wrong.items():
            with self.subTest(name), patch, self.assertRaisesRegex(SystemExit, f"FAIL {name}"):
                run()
