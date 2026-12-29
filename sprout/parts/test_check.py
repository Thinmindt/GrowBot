"""python -B -m unittest discover sprout/parts, from the repository's root.

The good pair is modeling/check.py's bar and block, written here as an export would be: both in one STEP, the block
laid socket up, and an STL of each, one text and one binary. Every broken copy is made from it.
"""
import contextlib
import hashlib
import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import cadquery as cq

from modeling import check as bar_and_block
from sprout.parts import check, measure

SEATED = {"turn": [180, 0, 0], "move": [40, 0, 44]}  # where the bar sits against the block as printed
GAPS = [  # a point on the block, the facing point on the bar in the bar's own coordinates, and the gap
    (0.2, [47.7, 0, 16.5], [7.5, 0, 27]),
    (0.2, [32.3, 0, 16.5], [-7.5, 0, 27]),
    (0.2, [40, -3.7, 16.5], [0, 3.5, 27]),
    (0.2, [40, 3.7, 16.5], [0, -3.5, 27]),
    (0, [49, 0, 24], [9, 0, 20]),
]
ORIGIN = cq.Vector(0, 0, 0)
FINDS_NOTHING = {"Solids": [], "Faces": [], "Edges": [], "Vertices": [], "isInside": False}


def bar():
    return bar_and_block.make_bar().val()


def block(gap=bar_and_block.GAP):
    """The block as it is printed: socket up, beside the bar."""
    turned = bar_and_block.make_block(gap).val().rotate(ORIGIN, cq.Vector(1, 0, 0), 180)
    return turned.translate(cq.Vector(*SEATED["move"]))


def cube(side, x, y, z):
    return cq.Solid.makeBox(side, side, side, pnt=cq.Vector(x - side / 2, y - side / 2, z - side / 2))


def sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


class Parts(unittest.TestCase):
    """A folder holding a made-up export and its size list."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder, self.out = Path(folder.name, "parts"), Path(folder.name, "out")
        self.folder.mkdir()
        self.write_parts()

    def write_parts(self, bar_solid=None, block_solid=None, others=()):
        bar_solid, block_solid = bar_solid or bar(), block_solid or block()
        self.write_step(bar_solid, block_solid, *others)
        bar_solid.exportStl(str(self.folder / "bar.stl"), ascii=True)
        block_solid.exportStl(str(self.folder / "block.stl"), ascii=False)

    def write_step(self, *shapes):
        step = self.folder / "parts.step"
        cq.exporters.export(cq.Compound.makeCompound(shapes), str(step))
        fits = {"file": "parts.step", "sha256": sha256(step), "holds": [0, 5, 3], **SEATED,
                "gaps": [{"gap": gap, "faces": [on_block, on_bar]} for gap, on_block, on_bar in GAPS]}
        self.listing = {"step": "parts.step", "parts": {
            "bar": {"holds": [0, 5, 3], "stl": "bar.stl", "overall": [21, 13, 35],
                    "slices": [{"z": 5, "size": [21, 13]}, {"z": 27, "size": [15, 7]}],
                    "holes": [{"axis": "y", "center": [0, 0, 10], "diameter": 3}], "fits": "none"},
            "block": {"holds": [40, 0, 3], "stl": "block.stl", "overall": [21.4, 13.4, 24],
                      "slices": [{"z": 15, "size": [21.4, 13.4]}], "fits": fits},
        }}

    def run_check(self, *names, options=()):
        """The exit code and the answer."""
        (self.folder / "list.json").write_text(json.dumps(self.listing))
        return self.run_on(self.folder / "list.json", *names, options=options)

    def run_on(self, listing, *names, options=()):
        printed = io.StringIO()
        with contextlib.redirect_stdout(printed):
            code = check.main([str(listing), *names, "--out", str(self.out), *options])
        answer = (self.out / f"{listing.stem}.answer.txt").read_text()
        self.assertEqual(answer, printed.getvalue())
        self.assertEqual(answer.splitlines()[-1], "not looked at: wall thickness, overhangs, strength")
        return code, answer


class Ready(Parts):
    def test_the_bar_and_block_are_ready(self):
        before = {path.name: path.read_bytes() for path in self.folder.iterdir()}
        code, answer = self.run_check("bar", "block")
        self.assertEqual((code, answer.splitlines()[0]), (0, "ready to print"), answer)
        for name in ("list.json", "parts.step", "bar.stl", "block.stl"):
            path = (self.folder / name).resolve()
            self.assertIn(f"checked file: {path} sha256 {sha256(path)}\n", answer)
        after = {path.name: path.read_bytes() for path in self.folder.iterdir() if path.name != "list.json"}
        self.assertEqual(after, before)
        self.assertEqual([path.name for path in self.out.iterdir()], ["list.answer.txt"])
        self.assertTrue((self.folder / "bar.stl").read_bytes().startswith(b"solid"))
        self.assertFalse((self.folder / "block.stl").read_bytes().startswith(b"solid"))

    def test_one_part_alone_can_be_named(self):
        (self.folder / "bar.stl").unlink()
        code, answer = self.run_check("block")
        self.assertEqual(code, 0, answer)
        self.assertIn("not checked for printing: bar\n", answer)

    def test_there_is_no_default_folder_for_the_answer(self):
        with contextlib.redirect_stderr(io.StringIO()) as said, self.assertRaises(SystemExit):
            check.main([str(self.folder / "list.json"), "bar"])
        self.assertIn("required: --out", said.getvalue())


class DontPrint(Parts):
    def assert_no(self, reason, *names):
        code, answer = self.run_check(*names or ("bar", "block"))
        self.assertEqual((code, answer.splitlines()[0]), (1, "don't print"), answer)
        noes = [line for line in answer.splitlines() if line.startswith("no: ")]
        self.assertTrue(any(reason in line for line in noes), answer)
        return noes

    def test_a_hole_in_the_mesh(self):
        stl = self.folder / "block.stl"
        data = stl.read_bytes()
        count = int.from_bytes(data[80:84], "little") - 1
        stl.write_bytes(data[:80] + count.to_bytes(4, "little") + data[84:-50])
        self.assert_no("block: the STL isn't watertight")

    def test_a_solid_the_list_does_not_name(self):
        self.write_parts(others=[cube(5, 100, 0, 5)])
        self.assert_no("holds a solid the list doesn't name, centred at 100, 0, 5")

    def test_a_missing_solid(self):
        self.write_step(bar())
        self.assert_no("block is missing", "bar")

    def test_a_surface_that_closes_nothing(self):
        self.write_parts(others=[cq.Face.makePlane(5, 5, cq.Vector(100, 0, 0), cq.Vector(0, 0, 1))])
        self.assert_no("surfaces outside any solid")

    def test_a_part_0_2_off_in_size(self):
        with mock.patch.object(bar_and_block, "BAR", (21.2, 13, 20)):
            self.write_parts()
        self.assert_no("bar overall size is 21.2, 13, 35, not 21, 13, 35")

    def test_a_list_and_a_solid_that_disagree(self):
        wrong = (
            ("slices", {"z": 27, "size": [15.2, 7]}, "bar slice at z 27 is 15, 7, not 15.2, 7"),
            ("slices", {"z": 50, "size": [15, 7]}, "bar: there is no material at z 50"),
            ("holes", {"axis": "y", "center": [0, 0, 10], "diameter": 3.2}, "diameter is 3, 3, 3, 3, not 3.2"),
            ("holes", {"axis": "y", "center": [0, 0, 10.2], "diameter": 3}, "centre is 0, 0, 10, not 0, 0, 10.2"),
            ("holes", {"axis": "y", "center": [0, 0, 30], "diameter": 3}, "there is no hole there"),
        )
        for kind, entry, reason in wrong:
            with self.subTest(reason):
                self.write_parts()
                self.listing["parts"]["bar"][kind] = [entry]
                self.assert_no(reason)

    def test_a_square_hole_where_a_round_one_is_listed(self):
        square = bar().cut(cq.Solid.makeBox(3, 13, 3, pnt=cq.Vector(-1.5, -6.5, 8.5)))
        self.write_parts(bar_solid=square)
        self.assert_no("diameter is 3, 3, 4.24264, 4.24264, not 3, 3, 3, 3", "bar")

    def test_an_overlap(self):
        self.write_parts(block_solid=block(gap=-0.2))
        self.assert_no("block overlaps its mating part")

    def test_a_wrong_gap(self):
        self.write_parts(block_solid=block(gap=0.4))
        self.assert_no("is 0.4, not 0.2")

    def test_a_gap_named_on_no_face(self):
        self.listing["parts"]["block"]["fits"]["gaps"][0]["faces"][0] = [47.7, 0, 61.5]
        self.assert_no("no face of the part or its mate is at")

    def test_a_part_300_long(self):
        rod = cq.Solid.makeBox(300, 10, 10, pnt=cq.Vector(-150, -5, 0))
        self.write_step(rod)
        rod.exportStl(str(self.folder / "rod.stl"))
        self.listing["parts"] = {"rod": {"holds": [0, 0, 5], "stl": "rod.stl", "overall": [300, 10, 10],
                                         "fits": "none"}}
        noes = self.assert_no("rod is 300 x 10 x 10, which doesn't fit the printer's 256 x 256 x 256", "rod")
        self.assertEqual(len(noes), 1, noes)

    def test_an_stl_shifted_from_its_solid(self):
        block().translate(cq.Vector(0.5, 0, 0)).exportStl(str(self.folder / "block.stl"))
        noes = self.assert_no("block STL balance point")
        self.assertEqual(len(noes), 1, noes)

    def test_an_stl_with_another_volume(self):
        # Two hollows inside the walls, level with the balance point, so only the volume differs.
        height = block().Center().z
        hollow = block().cut(cube(2, 30.8, 0, height), cube(2, 49.2, 0, height))
        hollow.exportStl(str(self.folder / "block.stl"))
        noes = self.assert_no("block STL volume")
        self.assertEqual(len(noes), 1, noes)

    def test_an_stl_with_another_outer_size(self):
        # A quarter turn about the block's own upright axis: same volume, same balance point.
        turned = block().rotate(cq.Vector(40, 0, 0), cq.Vector(40, 0, 1), 90)
        turned.exportStl(str(self.folder / "block.stl"))
        noes = self.assert_no("block STL outer size")
        self.assertEqual(len(noes), 1, noes)


class NotChecked(Parts):
    def assert_not_checked(self, reason, *names, code=2, options=()):
        got, answer = self.run_check(*names, options=options)
        self.assertEqual((got, answer.splitlines()[0]), (code, "not checked"), answer)
        self.assertIn(reason, answer)

    def test_no_size_list(self):
        code, answer = self.run_on(self.folder / "absent.json", "bar")
        self.assertEqual((code, answer.splitlines()[0]), (2, "not checked"), answer)
        self.assertIn("the size list can't be read: [Errno 2] No such file", answer)

    def test_an_unreadable_size_list(self):
        (self.folder / "broken.json").write_text("{")
        code, answer = self.run_on(self.folder / "broken.json", "bar")
        self.assertEqual((code, answer.splitlines()[0]), (2, "not checked"), answer)
        self.assertIn("the size list can't be read", answer)

    def test_a_misspelled_entry(self):
        part = self.listing["parts"]["bar"]
        part["holse"] = part.pop("holes")
        self.assert_not_checked("an entry the check doesn't know: 'holse' in a part", "bar")

    def test_no_fits_line(self):
        del self.listing["parts"]["bar"]["fits"]
        self.assert_not_checked("bar: there is no 'fits' line", "bar")

    def test_a_mating_part_with_no_gap_listed(self):
        del self.listing["parts"]["block"]["fits"]["gaps"]
        self.assert_not_checked("block: no gap is listed", "block")

    def test_a_part_with_no_size_listed(self):
        for kind in ("overall", "slices", "holes"):
            del self.listing["parts"]["bar"][kind]
        self.assert_not_checked("bar: no size is listed", "bar")

    def test_a_size_with_a_number_left_out(self):
        self.listing["parts"]["bar"]["overall"] = [21, 13]
        self.assert_not_checked("the check crashed", "bar", code=3)

    def test_an_stl_alone(self):
        (self.folder / "parts.step").unlink()
        self.assert_not_checked("an STL alone can't be checked", "bar")

    def test_a_named_part_with_no_stl(self):
        (self.folder / "bar.stl").unlink()
        self.assert_not_checked("bar: there is no STL", "bar", "block")

    def test_no_part_named(self):
        self.assert_not_checked("no part was named")

    def test_a_name_that_is_not_on_the_list(self):
        self.assert_not_checked("foot isn't on the size list", "foot")

    def test_a_mating_part_that_changed(self):
        self.listing["parts"]["block"]["fits"]["sha256"] = "0" * 64
        self.assert_not_checked("changed since its hash was written down", "block")

    def test_a_file_that_never_finishes_loading(self):
        endless = self.folder / "endless.json"
        os.mkfifo(endless)  # nothing writes to it, so reading it never ends
        code, answer = self.run_on(endless, "bar", options=("--limit", "8"))  # far longer than a good run takes
        self.assertEqual((code, answer.splitlines()[0]), (2, "not checked"), answer)
        self.assertIn("still running after 8 s", answer)

    def test_a_crash_with_an_old_ready_answer_in_place(self):
        self.assertEqual(self.run_check("bar")[0], 0)
        (self.folder / "parts.step").write_text("ISO-10303-21;\nnot a STEP file\n")
        self.assert_not_checked("the check crashed", "bar", code=3)

    def test_an_old_answer_is_gone_even_when_no_new_one_is_written(self):
        self.assertEqual(self.run_check("bar")[0], 0)
        with mock.patch.object(check, "write_up", side_effect=RuntimeError), self.assertRaises(RuntimeError):
            self.run_check("bar")
        self.assertFalse((self.out / "list.answer.txt").exists())


class Calls(Parts):
    def test_ready_is_never_said_when_a_cadquery_call_does_nothing(self):
        self.assertEqual(self.run_check("bar", "block")[0], 0)
        for owner, name in measure.CALLS:
            # A call that stops working: a search finds nothing, any other hands back what it was given.
            stand_in = lambda first, *args, **kwargs: FINDS_NOTHING.get(name, first)
            does_nothing = mock.patch.object(owner, name, stand_in)
            with self.subTest(call=f"{owner.__name__}.{name}"), does_nothing:
                try:
                    noes, unknowns, _ = measure.check(self.folder / "list.json", ["bar", "block"])
                except Exception:
                    continue
                self.assertTrue(noes or unknowns)


if __name__ == "__main__":
    unittest.main()
