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

import check
import leg_joint


def run():
    """The script's exit code, what it printed, the files it wrote and the lines in each picture."""
    printed = io.StringIO()
    with tempfile.TemporaryDirectory() as out, contextlib.redirect_stdout(printed):
        code = leg_joint.main(["--out", out])
        files = sorted(path.name for path in Path(out).iterdir())
        lines = {path.stem: check.lines_in_picture(path) for path in Path(out).glob("*.svg")}
    return code, printed.getvalue(), files, lines


class LegJointTest(unittest.TestCase):
    def test_good_parts_pass(self):
        code, printed, files, lines = run()
        self.assertEqual(code, 0)
        pieces = ("stub", "end-0.1", "end-0.2", "end-0.3")
        step_and_stl = [f"{piece}.{kind}" for piece in pieces for kind in ("step", "stl")]
        self.assertEqual(files, sorted([*step_and_stl, "apart.svg", "cut.svg", "together.svg"]))
        # Exact counts: with hidden lines left out, a picture missing a part can have more lines, not fewer.
        self.assertEqual(lines, {"apart": 114, "together": 57, "cut": 102})
        for gap in (0.1, 0.2, 0.3):
            self.assertIn(f"end-{gap} gap on the screw side: {gap}, wanted {gap}", printed)
            self.assertIn(f"foot-{gap} gap on the body side: {2 * gap:g}, wanted {2 * gap:g}", printed)

    def test_wrong_result_fails(self):
        make_stub, make_end = leg_joint.make_stub, leg_joint.make_end
        read_stl, export, screw_hole = leg_joint.read_stl, cq.exporters.export, leg_joint.screw_hole

        def stub_and_a_crumb():
            crumb = leg_joint.block_on_floor((1, 1, 1)).translate((40, 0, 0))
            return cq.Workplane(cq.Compound.makeCompound([make_stub().val(), crumb.val()]))

        def stub_with_its_tongue_off_centre():
            return (
                leg_joint.block_on_floor((21, 13, 20))
                .faces("<Z").workplane().center(0.05, 0).rect(15, 7).extrude(15)
                .cut(screw_hole(2.1, both_sides=True))
            )

        def export_in_micrometres(shape, path, *args, **kwargs):
            export(shape, path, *args, **kwargs)
            if path.endswith(".step"):
                Path(path).write_text(Path(path).read_text().replace(".MILLI.", ".MICRO."))

        wrong = {
            "stub solids": mock.patch.object(leg_joint, "make_stub", stub_and_a_crumb),
            "end-0.1 socket width": mock.patch.object(leg_joint, "make_end", lambda gap: make_end(gap + 0.05)),
            "end-0.1 gap -x": mock.patch.object(leg_joint, "make_stub", stub_with_its_tongue_off_centre),
            "stub screw hole below the cut": mock.patch.object(leg_joint, "SCREW_BELOW_CUT", 8.5),
            "end-0.1 screw holes in the body side": mock.patch.object(
                leg_joint, "screw_hole", lambda diameter, both_sides: screw_hole(diameter, True)),
            "foot-0.1 length": mock.patch.object(leg_joint, "FOOT_LENGTH", 25),
            "foot-0.1 pivot to sole": mock.patch.object(leg_joint, "CUT_BELOW_PIVOT", 49),
            "overlap: end-0.1": mock.patch.object(leg_joint, "SOCKET_DEPTH", 14.7),
            "overlap: foot-0.1": mock.patch.object(leg_joint, "FOOT_OUTER_WALL", 3.5),
            "stub STEP says millimetres": mock.patch.object(cq.exporters, "export", export_in_micrometres),
            "stub STEP size y": mock.patch.object(leg_joint, "as_printed_stub", lambda stub: stub),
            "stub STEP, mm3": mock.patch.object(
                cq.importers, "importStep", lambda path: leg_joint.block_on_floor((21, 35, 13))),
            "stub STL edges": mock.patch.object(leg_joint, "read_stl", lambda path: read_stl(path)[1:]),
            "stub STL, mm3": mock.patch.object(leg_joint, "read_stl", lambda path: read_stl(path)[:0]),
        }
        for name, patch in wrong.items():
            with self.subTest(name), patch, self.assertRaisesRegex(SystemExit, f"FAIL {name}"):
                run()
