"""python -B -m unittest discover sprout/parts, from the repository's root.

The good pair is modeling/check.py's bar and block, written here as an export would be: both in one STEP, the block
laid socket up. Every broken copy is made from it. The check makes the STLs; a bad one is a stand-in for exportStl.
"""
import contextlib
import errno
import functools
import hashlib
import io
import json
import os
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from multiprocessing.connection import Connection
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
EXPORT = cq.Shape.exportStl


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


def dies_without_a_word(*args):
    """Stands in for check.look when the process is taken down under Python."""
    os._exit(7)


def look_making(export, *args):
    """check.look in a process whose exportStl is `export`, one of the stand-ins below."""
    with mock.patch.object(cq.Shape, "exportStl", lambda solid, path, **options: export(solid, path)):
        check.look(*args)


def shifted(solid, path):
    return EXPORT(solid.translate(cq.Vector(0.5, 0, 0)), path)


def quarter_turned(solid, path):
    """The block a quarter turn about its own upright axis: same volume, same balance point."""
    return EXPORT(solid.rotate(cq.Vector(40, 0, 0), cq.Vector(40, 0, 1), 90), path)


def hollowed(side, solid, path):
    """Two hollows inside the block's walls, level with the balance point, so only the volume differs."""
    height = solid.Center().z
    return EXPORT(solid.cut(cube(side, 30.8, 0, height), cube(side, 49.2, 0, height)), path)


def with_a_hole(solid, path):
    EXPORT(solid, path)
    data = Path(path).read_bytes()
    count = int.from_bytes(data[80:84], "little") - 1
    Path(path).write_bytes(data[:80] + count.to_bytes(4, "little") + data[84:-50])
    return True


def one_turned_over(solid, path):
    EXPORT(solid, path)
    data = bytearray(Path(path).read_bytes())
    data[108:120], data[120:132] = data[120:132], data[108:120]  # the first triangle's last two corners
    Path(path).write_bytes(data)
    return True


def no_triangle(solid, path):
    Path(path).write_bytes(bytes(84))
    return True


def not_saved(solid, path):
    Path(path).write_bytes(b"half")
    return False


LAST_LINE = "not looked at: wall thickness, overhangs, strength"


def stops_halfway(path, text):
    """Path.write_text on a disk that fills while it writes."""
    with open(path, "w") as file:
        file.write(text[:len(text) // 2])
    raise OSError(errno.ENOSPC, "No space left on device")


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

    def write_step(self, *shapes):
        step = self.folder / "parts.step"
        cq.exporters.export(cq.Compound.makeCompound(shapes), str(step))
        fits = {"file": "parts.step", "sha256": sha256(step), "holds": [0, 5, 3], **SEATED,
                "gaps": [{"gap": gap, "faces": [on_block, on_bar]} for gap, on_block, on_bar in GAPS]}
        self.listing = {"step": "parts.step", "parts": {
            "bar": {"holds": [0, 5, 3], "overall": [21, 13, 35],
                    "slices": [{"z": 5, "size": [21, 13]}, {"z": 27, "size": [15, 7]}],
                    "holes": [{"axis": "y", "center": [0, 0, 10], "diameter": 3}], "fits": "none"},
            "block": {"holds": [40, 0, 3], "overall": [21.4, 13.4, 24],
                      "slices": [{"z": 15, "size": [21.4, 13.4]}], "fits": fits},
        }}

    def rod(self, length):
        rod = cq.Solid.makeBox(length, 10, 10, pnt=cq.Vector(-length / 2, -5, 0))
        self.write_step(rod)
        self.listing["parts"] = {"rod": {"holds": [0, 0, 5], "overall": [length, 10, 10], "fits": "none"}}

    def left_in_out(self):
        return sorted(path.relative_to(self.out).as_posix() for path in self.out.rglob("*") if path.is_file())

    def making(self, export):
        """While this holds, the check's STLs are written by `export`."""
        return mock.patch.object(check, "look", functools.partial(look_making, export))

    def run_check(self, *names, options=()):
        """The exit code and the answer."""
        return self.run_on(self.write_list(), *names, options=options)

    def write_list(self):
        path = self.folder / "list.json"
        path.write_text(json.dumps(self.listing))
        return path

    def start(self, listing, *options, **streams):
        """The command as it is typed, in a process group of its own."""
        run = subprocess.Popen(
            [sys.executable, "-B", "-m", "sprout.parts.check", str(listing), "bar", "--out", str(self.out), *options],
            cwd=Path(__file__).parents[2], text=True, start_new_session=True, **streams)

        def stop():
            with contextlib.suppress(ProcessLookupError):
                os.killpg(run.pid, signal.SIGKILL)
            run.wait()

        self.addCleanup(stop)
        return run

    def printed_by(self, *names, run=check.main):
        """The exit code and the printed answer, for a run that may save none. The list is already written."""
        printed = io.StringIO()
        with contextlib.redirect_stdout(printed):
            code = run([str(self.folder / "list.json"), *names, "--out", str(self.out)])
        self.assertEqual(printed.getvalue().splitlines()[-1], LAST_LINE)
        return code, printed.getvalue()

    def run_on(self, listing, *names, options=()):
        printed = io.StringIO()
        with contextlib.redirect_stdout(printed):
            code = check.main([str(listing), *names, "--out", str(self.out), *options])
        answer = (self.out / f"{listing.stem}.answer.txt").read_text()
        self.assertEqual(answer, printed.getvalue())
        self.assertEqual(answer.splitlines()[-1], LAST_LINE)
        return code, answer


class Ready(Parts):
    def test_the_bar_and_block_are_ready(self):
        before = {path.name: path.read_bytes() for path in self.folder.iterdir()}
        code, answer = self.run_check("bar", "block")
        self.assertEqual((code, answer.splitlines()[0]), (0, "ready to print"), answer)
        for name in ("list.json", "parts.step"):
            path = (self.folder / name).resolve()
            self.assertIn(f"checked file: {path} sha256 {sha256(path)}\n", answer)
        after = {path.name: path.read_bytes() for path in self.folder.iterdir() if path.name != "list.json"}
        self.assertEqual(after, before)
        self.assertEqual(self.left_in_out(), ["list.answer.txt", "list.print/bar.stl", "list.print/block.stl"])

    def test_a_ball_is_ready(self):
        # Its mesh has empty triangles, a coarse one loses too much volume, and once meshed it measures 200.13.
        ball = cq.Solid.makeSphere(100, angleDegrees1=-90, angleDegrees2=90)
        cq.exporters.export(ball, str(self.folder / "parts.step"))
        self.listing["parts"] = {"ball": {"holds": [0, 0, 0], "overall": [199.905, 199.905, 199.905], "fits": "none"}}
        code, answer = self.run_check("ball")
        self.assertEqual((code, answer.splitlines()[0]), (0, "ready to print"), answer)

    def test_meshing_one_part_does_not_change_the_next_one_measured(self):
        ball = cq.Solid.makeSphere(100, angleDegrees1=-90, angleDegrees2=90)
        self.write_step(ball, ball.moved(cq.Location(cq.Vector(0, 210, 0))))  # two of one body, sharing its surface
        part = {"overall": [199.905, 199.905, 199.905], "fits": "none"}
        self.listing["parts"] = {"ball": {"holds": [0, 0, 0], **part}, "other": {"holds": [0, 210, 0], **part}}
        code, answer = self.run_check("ball", "other")
        self.assertEqual((code, answer.splitlines()[0]), (0, "ready to print"), answer)

    def test_one_part_alone_can_be_named(self):
        code, answer = self.run_check("block")
        self.assertEqual(code, 0, answer)
        self.assertIn("not checked for printing: bar\n", answer)
        self.assertNotIn("not checked for printing: block", answer)

    def test_a_size_or_gap_just_inside_its_limit(self):
        self.listing["parts"]["bar"]["overall"] = [21.09, 13, 35]
        self.listing["parts"]["block"]["fits"]["gaps"][0]["gap"] = 0.209
        code, answer = self.run_check("bar", "block")
        self.assertEqual(code, 0, answer)

    def test_a_value_exactly_at_its_limit(self):
        said = []
        measure.Findings(lambda kind, _: said.append(kind)).expect("hole", [3.0], [3.1], measure.SIZE_WITHIN)
        self.assertEqual(said, ["note"])

    def test_a_volume_just_inside_its_limit(self):
        with self.making(functools.partial(hollowed, 1.36)):  # 5.0 mm3 less than 5172.8, under 0.1%
            code, answer = self.run_check("block")
        self.assertEqual(code, 0, answer)

    def test_a_part_just_inside_the_printer(self):
        self.rod(255.9)
        code, answer = self.run_check("rod")
        self.assertEqual(code, 0, answer)

    def test_holes_along_x_and_z(self):
        holed = bar().cut(cq.Solid.makeCylinder(1, 21, cq.Vector(-10.5, 3, 15), cq.Vector(1, 0, 0)),
                          cq.Solid.makeCylinder(1, 6, cq.Vector(6, 0, 0), cq.Vector(0, 0, 1)))
        self.write_parts(bar_solid=holed)
        self.listing["parts"]["bar"]["holes"] += [{"axis": "x", "center": [0, 3, 15], "diameter": 2},
                                                  {"axis": "z", "center": [6, 0, 2], "diameter": 2}]
        code, answer = self.run_check("bar")
        self.assertEqual(code, 0, answer)

    def test_a_mate_seated_with_two_turns(self):
        # The block a quarter turn round: the bar is turned about x and then z, and the order shows in the gaps.
        self.write_parts(block_solid=block().rotate(cq.Vector(40, 0, 0), cq.Vector(40, 0, 1), 90))
        part = self.listing["parts"]["block"]
        part["overall"], part["slices"] = [13.4, 21.4, 24], [{"z": 15, "size": [13.4, 21.4]}]
        part["fits"]["turn"] = [180, 0, 90]
        for gap in part["fits"]["gaps"]:
            x, y, z = gap["faces"][0]
            gap["faces"][0] = [40 - y, x - 40, z]
        code, answer = self.run_check("block")
        self.assertEqual(code, 0, answer)

    def test_there_is_no_default_folder_for_the_answer(self):
        with contextlib.redirect_stderr(io.StringIO()) as said, self.assertRaises(SystemExit):
            check.main([str(self.folder / "list.json"), "bar"])
        self.assertIn("required: --out", said.getvalue())


class DontPrint(Parts):
    def assert_no(self, reason, *names, crashed=False):
        code, answer = self.run_check(*names or ("bar", "block"))
        self.assertEqual((code, answer.splitlines()[0]), (1, "don't print"), answer)
        self.assertEqual("the check crashed" in answer, crashed, answer)
        noes = [line for line in answer.splitlines() if line.startswith("no: ")]
        self.assertTrue(any(reason in line for line in noes), answer)
        return noes

    def test_a_size_or_gap_just_outside_its_limit(self):
        self.listing["parts"]["bar"]["overall"] = [21.11, 13, 35]
        self.listing["parts"]["block"]["fits"]["gaps"][0]["gap"] = 0.211
        noes = self.assert_no("bar overall size is 21, 13, 35, not 21.11, 13, 35")
        self.assertEqual(len(noes), 2, noes)

    def test_a_volume_just_outside_its_limit(self):
        with self.making(functools.partial(hollowed, 1.39)):  # 5.4 mm3 less than 5172.8, over 0.1%
            noes = self.assert_no("block STL volume", "block")
        self.assertEqual(len(noes), 1, noes)

    def test_a_part_just_outside_the_printer(self):
        self.rod(256.1)
        self.assert_no("doesn't fit the printer", "rod")

    def test_a_list_with_no_parts(self):
        del self.listing["parts"]
        self.assert_no("a solid the list doesn't name", "bar")
        self.assertIn("could not check: bar isn't on the size list", (self.out / "list.answer.txt").read_text())

    def test_a_pin_left_in_a_hole(self):
        # The bar's hole, closed at one end and with a 1 mm pin standing on that end.
        plug = cq.Solid.makeCylinder(1.5, 1, cq.Vector(0, -6.5, 10), cq.Vector(0, 1, 0))
        pin = cq.Solid.makeCylinder(0.5, 12, cq.Vector(0, -5.5, 10), cq.Vector(0, 1, 0))
        self.write_parts(bar_solid=bar().fuse(plug, pin).clean())
        self.assert_no("there is no hole there", "bar")

    def test_one_triangle_facing_the_wrong_way(self):
        with self.making(one_turned_over):
            self.assert_no("block: the STL isn't watertight", "block")

    def test_a_no_wins_over_what_could_not_be_checked(self):
        del self.listing["parts"]["bar"]["fits"]
        with self.making(with_a_hole):
            self.assert_no("block: the STL isn't watertight")
        self.assertIn("could not check: bar: there is no 'fits' line", (self.out / "list.answer.txt").read_text())

    def test_a_no_found_before_a_crash(self):
        self.listing["parts"]["block"]["overall"] = [21.4, 13.4]
        self.listing["parts"]["bar"]["overall"] = [22, 13, 35]
        self.assert_no("bar overall size is 21, 13, 35, not 22, 13, 35", "bar", "block", crashed=True)

    def test_a_no_found_before_the_time_limit(self):
        self.listing["parts"]["block"]["overall"] = [22, 13.4, 24]
        os.mkfifo(self.folder / "endless.step")  # a mating file that never finishes loading
        self.listing["parts"]["block"]["fits"]["file"] = "endless.step"
        code, answer = self.run_check("block", options=("--limit", "8"))
        self.assertEqual((code, answer.splitlines()[0]), (1, "don't print"), answer)
        self.assertIn("no: block overall size is 21.4, 13.4, 24, not 22, 13.4, 24", answer)
        self.assertIn("still running after 8 s", answer)

    def test_a_hole_in_the_mesh(self):
        with self.making(with_a_hole):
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
            ("holes", {"axis": "y", "center": [0, 0, 30], "diameter": 3}, "there is no hole there"),  # material
            ("holes", {"axis": "y", "center": [0, 0, 40], "diameter": 3}, "there is no hole there"),  # open air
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

    def test_an_overlap_just_over_its_limit(self):
        self.listing["parts"]["block"]["fits"]["move"] = [40, 0, 43.999]  # 0.26 mm3 shared, every gap still in
        noes = self.assert_no("block overlaps its mating part", "block")
        self.assertEqual(len(noes), 1, noes)

    def test_a_wrong_gap(self):
        self.write_parts(block_solid=block(gap=0.4))
        self.assert_no("is 0.4, not 0.2")

    def test_a_gap_named_on_no_face(self):
        self.listing["parts"]["block"]["fits"]["gaps"][0]["faces"][0] = [47.7, 0, 61.5]
        self.assert_no("no face of the part or its mate is at")

    def test_a_part_300_long(self):
        self.rod(300)
        noes = self.assert_no("rod is 300 x 10 x 10, which doesn't fit the printer's 256 x 256 x 256", "rod")
        self.assertEqual(len(noes), 1, noes)

    def test_an_stl_shifted_from_its_solid(self):
        with self.making(shifted):
            noes = self.assert_no("block STL balance point", "block")
        self.assertEqual(len(noes), 1, noes)

    def test_an_stl_with_another_outer_size(self):
        with self.making(quarter_turned):
            noes = self.assert_no("block STL outer size", "block")
        self.assertEqual(len(noes), 1, noes)


class NotChecked(Parts):
    def assert_not_checked(self, reason, *names, code=2, options=()):
        got, answer = self.run_check(*names, options=options)
        self.assertEqual((got, answer.splitlines()[0]), (code, "not checked"), answer)
        self.assertIn(reason, answer)

    def test_a_list_with_the_same_entry_twice(self):
        once = json.dumps(self.listing)
        twice = once.replace('"fits": "none"', '"holes": [], "fits": "none"')  # json alone would keep this empty one
        for text, code, verdict in ((once, 0, "ready to print"), (twice, 2, "not checked")):
            (self.folder / "list.json").write_text(text)
            got, answer = self.run_on(self.folder / "list.json", "bar")
            self.assertEqual((got, answer.splitlines()[0]), (code, verdict), answer)
        self.assertIn("the size list can't be read: 'holes' is there twice\n", answer)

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
        places = {
            "list": lambda listing: listing,
            "part": lambda listing: listing["parts"]["bar"],
            "slice": lambda listing: listing["parts"]["bar"]["slices"][0],
            "hole": lambda listing: listing["parts"]["bar"]["holes"][0],
            "fits": lambda listing: listing["parts"]["block"]["fits"],
            "gap": lambda listing: listing["parts"]["block"]["fits"]["gaps"][0],
        }
        for kind, place in places.items():
            with self.subTest(kind):
                self.write_parts()
                place(self.listing)["holse"] = 1
                self.assert_not_checked(f"an entry the check doesn't know: 'holse' in a {kind}\n", "bar")
                self.assertNotIn("measured ", (self.out / "list.answer.txt").read_text())

    def test_a_mating_part_in_its_own_file_already_where_it_sits(self):
        mate = self.folder / "mate.step"
        cq.exporters.export(bar().rotate(ORIGIN, cq.Vector(1, 0, 0), 180).translate(cq.Vector(*SEATED["move"])),
                            str(mate))
        fits = self.listing["parts"]["block"]["fits"]
        del fits["turn"], fits["move"]
        fits.update(file="mate.step", sha256=sha256(mate), holds=[40, -5, 41])
        for gap in fits["gaps"]:
            x, y, z = gap["faces"][1]
            gap["faces"][1] = [x + 40, -y, 44 - z]
        code, answer = self.run_check("block")
        self.assertEqual(code, 0, answer)
        mate.write_text("no longer a STEP file")  # not opened: opening it would be a crash
        self.assert_not_checked("mate.step changed since its hash was written down", "block")

    def test_a_process_that_dies_without_a_word(self):
        with mock.patch.object(check, "look", dies_without_a_word):
            self.assert_not_checked("the check crashed: its process ended with code 7", "bar", code=3)

    def test_a_mating_file_that_is_not_there(self):
        self.listing["parts"]["block"]["fits"]["file"] = "absent.step"
        self.assert_not_checked("block: there is no mating file", "block")

    def test_a_mate_point_in_no_solid(self):
        self.listing["parts"]["block"]["fits"]["holds"] = [500, 0, 0]
        self.assert_not_checked("block: no solid in the mating file holds [500, 0, 0]", "block")

    def test_a_list_with_no_step_entry(self):
        del self.listing["step"]
        self.assert_not_checked("an STL alone can't be checked", "bar")

    def test_a_step_file_rewritten_while_it_is_read(self):
        mate = self.folder / "mate.step"
        cq.exporters.export(bar(), str(mate))
        self.listing["parts"]["block"]["fits"].update(file="mate.step", sha256=sha256(mate))
        load = cq.importers.importStep
        for name, part in (("parts.step", "bar"), ("mate.step", "block")):
            def rewritten(path):
                if path.endswith(name):
                    with open(path, "a") as file:
                        file.write("\n")
                return load(path)

            with self.subTest(name), mock.patch.object(cq.importers, "importStep", rewritten):
                (self.folder / "list.json").write_text(json.dumps(self.listing))
                said = []
                measure.check(self.folder / "list.json", [part], self.out, lambda *finding: said.append(finding))
                self.assertIn(("unknown", f"{(self.folder / name).resolve()} changed while it was being read"), said)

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

    def test_a_failed_run_is_not_checked_even_with_nothing_said(self):
        found = {"no": [], "unknown": [], "note": [], "stl": []}
        code, text = check.write_up(Path("list.json"), ["bar"], found, True)
        self.assertEqual((code, text.splitlines()[0]), (3, "not checked"))

    def test_no_part_named(self):
        self.assert_not_checked("no part was named")

    def test_a_name_that_is_not_on_the_list(self):
        self.assert_not_checked("foot isn't on the size list", "foot")

    def test_a_file_that_never_finishes_loading(self):
        endless = self.folder / "endless.json"
        os.mkfifo(endless)  # nothing writes to it, so reading it never ends
        code, answer = self.run_on(endless, "bar", options=("--limit", "8"))  # far longer than a good run takes
        self.assertEqual((code, answer.splitlines()[0]), (2, "not checked"), answer)
        self.assertIn("still running after 8 s", answer)

    def test_a_crash_with_an_old_ready_answer_in_place(self):
        self.assertEqual(self.run_check("bar")[0], 0)
        (self.folder / "parts.step").write_text("ISO-10303-21;\nnot a STEP file\n")
        self.assert_not_checked("the check crashed: ValueError: STEP File could not be loaded", "bar", code=3)
        answer = (self.out / "list.answer.txt").read_text()
        self.assertIn(f"checked file: {(self.folder / 'parts.step').resolve()} sha256 ", answer)

    def test_an_interrupted_or_killed_run_leaves_no_process_behind(self):
        for how in (signal.SIGINT, signal.SIGKILL):
            with self.subTest(how.name):
                endless = self.folder / f"{how.name}.json"  # one each: a child left by one must not answer for the next
                os.mkfifo(endless)
                run = self.start(endless, "--limit", "8", stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                writer = self.wait_for_a_reader(endless)  # held open: the check's child now waits for ever
                self.addCleanup(os.close, writer)
                run.send_signal(how)
                run.wait(timeout=5)
                end = time.monotonic() + 15
                with self.assertRaises(ProcessLookupError):
                    while time.monotonic() < end:
                        os.killpg(run.pid, 0)
                        time.sleep(0.1)

    def wait_for_a_reader(self, pipe):
        end = time.monotonic() + 60
        while True:
            try:
                return os.open(pipe, os.O_WRONLY | os.O_NONBLOCK)
            except OSError:  # nothing has it open to read yet
                self.assertLess(time.monotonic(), end, "the check never opened its list")
                time.sleep(0.05)

    def test_a_crash_says_where_it_was(self):
        del self.listing["parts"]["bar"]["holds"]
        (self.folder / "list.json").write_text(json.dumps(self.listing))
        run = self.start(self.folder / "list.json", stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        _, error = run.communicate(timeout=60)
        self.assertEqual(run.returncode, 3, error)
        self.assertIn("measure.py", error)

    def test_an_old_answer_is_gone_even_when_no_new_one_is_written(self):
        self.assertEqual(self.run_check("bar")[0], 0)
        (self.out / "list.answer.txt.part").write_text("ready to")
        with mock.patch.object(check, "write_up", side_effect=RuntimeError), self.assertRaises(RuntimeError):
            self.run_check("bar")
        self.assertEqual(self.left_in_out(), ["list.print/bar.stl.part"])  # the earlier run's STL went at its start


class Endings(Parts):
    """Runs in which the command fails or can't save."""

    def test_a_save_that_stops_halfway(self):
        answer_path = self.out / "list.answer.txt"
        cases = (  # names, the bar's listed length; the answer and exit code with a working save, then without
            (("bar",), 22, ("don't print", 1), ("don't print", 1)),
            (("bar",), 21, ("ready to print", 0), ("not checked", 3)),
            (("bar", "foot"), 21, ("not checked", 2), ("not checked", 3)),
        )
        for names, length, saved, unsaved in cases:
            with self.subTest(saved[0]):
                self.listing["parts"]["bar"]["overall"] = [length, 13, 35]
                code, answer = self.run_check(*names)
                self.assertEqual((answer.splitlines()[0], code), saved, answer)
                with mock.patch.object(Path, "write_text", stops_halfway):
                    code, printed = self.printed_by(*names)
                self.assertEqual((printed.splitlines()[0], code), unsaved, printed)
                self.assertIn("could not check: this answer couldn't be saved: [Errno 28] No space left on device; "
                              f"any file at {answer_path} is from an older run\n", printed)
                self.assertIn(f"checked file: {(self.folder / 'parts.step').resolve()} sha256 ", printed)
                self.assertEqual(printed.count("size list: "), 1, printed)
                self.assertEqual(self.left_in_out(), [])

    def test_a_break_in_hearing_the_check(self):
        recv = Connection.recv
        cases = (  # the bar's listed length, the finding it breaks after, the answer and exit code
            (22, "no", "don't print", 1),
            (21, "note", "not checked", 3),
        )
        for length, after, verdict, code in cases:
            heard = []

            def breaks(receive):
                if heard[-1:] == [after]:
                    raise OSError("the pipe broke")
                finding = recv(receive)
                heard.append(finding[0])
                return finding

            with self.subTest(verdict), mock.patch.object(Connection, "recv", breaks):
                self.listing["parts"]["bar"]["overall"] = [length, 13, 35]
                got, answer = self.run_check("bar")
                self.assertEqual((got, answer.splitlines()[0]), (code, verdict), answer)
                self.assertIn("could not check: the command failed: OSError: the pipe broke\n", answer)
                if after == "no":
                    self.assertIn("no: bar overall size is 21, 13, 35, not 22, 13, 35\n", answer)
                self.assertIn("checked file: ", answer)

    def test_a_folder_under_the_answers_name(self):
        answer = self.out / "list.answer.txt"
        answer.mkdir(parents=True)
        self.write_list()
        code, printed = self.printed_by("bar")
        self.assertEqual((code, printed.splitlines()[0]), (3, "not checked"), printed)
        self.assertIn(f"any file at {answer} is from an older run\n", printed)
        self.assertEqual(list(self.out.iterdir()), [answer])

    def test_an_output_folder_that_is_a_file(self):
        self.out.write_text("a file where the folder should be")
        listing, answer = self.write_list(), self.out / "list.answer.txt"
        run = self.start(listing, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        printed, error = run.communicate(timeout=60)
        self.assertEqual((run.returncode, printed.splitlines()), (3, [
            "not checked",
            f"size list: {listing.resolve()}",
            "parts named: bar",
            f"could not check: the command failed: FileExistsError: [Errno 17] File exists: '{self.out}'",
            f"could not check: this answer couldn't be saved: [Errno 20] Not a directory: '{answer}.part'; "
            f"any file at {answer} is from an older run",
            LAST_LINE,
        ]), error)
        self.assertIn("Traceback", error)

    def test_what_a_killed_save_left_is_gone_after_the_next_run(self):
        self.out.mkdir()
        (self.out / "list.answer.txt.part").write_text("ready to")
        (self.out / "list.print").mkdir()
        (self.out / "list.print" / "foot.stl.part").write_text("half")  # not this run's: it must not become an STL
        self.assertEqual(self.run_check("bar")[0], 0)
        self.assertEqual(self.left_in_out(), ["list.answer.txt", "list.print/bar.stl"])

    def test_a_fault_outside_all_that_gets_the_short_answer(self):
        self.write_list()
        broken = mock.patch.object(check, "write_up", side_effect=RuntimeError("broken"))
        with broken, contextlib.redirect_stderr(io.StringIO()) as error:
            code, printed = self.printed_by("bar", run=check.command)
        self.assertEqual((code, printed), (3, f"not checked: the check crashed\n{LAST_LINE}\n"))
        self.assertIn("RuntimeError: broken", error.getvalue())

    def test_the_command_as_typed_gives_the_short_answer_too(self):
        listing = self.folder / "list.json"
        listing.symlink_to("list.json")  # a list that links to itself: resolving it raises
        run = self.start(listing, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        printed, error = run.communicate(timeout=60)
        self.assertEqual((run.returncode, printed), (3, f"not checked: the check crashed\n{LAST_LINE}\n"), error)


class TheStl(Parts):
    """One test for each row: by the other questions and the STL made, the answer and the STL left in the folder."""

    def put_an_old_stl(self):
        (self.out / "list.print").mkdir(parents=True, exist_ok=True)
        (self.out / "list.print" / "bar.stl").write_text("an older run's")

    def left(self):
        return [name for name in self.left_in_out() if ".stl" in name]

    def assert_none_left(self, verdict, code, *names):
        self.put_an_old_stl()
        got, answer = self.run_check(*names or ("bar", "block"))
        self.assertEqual((got, answer.splitlines()[0]), (code, verdict), answer)
        self.assertNotIn("STL to print", answer)
        self.assertEqual(self.left(), [], answer)
        return answer

    def test_all_yes_and_the_stl_matches(self):
        self.put_an_old_stl()
        code, answer = self.run_check("bar", "block")
        self.assertEqual((code, answer.splitlines()[0]), (0, "ready to print"), answer)
        self.assertEqual(self.left(), ["list.print/bar.stl", "list.print/block.stl"])
        for name in self.left():
            path = (self.out / name).resolve()
            self.assertIn(f"STL to print: {path} sha256 {sha256(path)}\n", answer)

    def test_the_answer_says_where_the_stl_is_from_any_folder(self):
        self.write_list()
        printed = io.StringIO()
        with contextlib.chdir(self.folder.parent), contextlib.redirect_stdout(printed):
            self.assertEqual(check.main([str(self.folder / "list.json"), "bar", "--out", "out"]), 0)
        self.assertIn(f"STL to print: {(self.out / 'list.print' / 'bar.stl').resolve()} sha256 ", printed.getvalue())

    def test_all_yes_and_the_stl_does_not_match_or_has_a_gap(self):
        for export, reason in ((shifted, "STL balance point"), (with_a_hole, "the STL isn't watertight"),
                               (no_triangle, "the STL holds no triangle")):
            with self.subTest(reason), self.making(export):
                self.assertIn(reason, self.assert_none_left("don't print", 1))

    def test_all_yes_and_the_stl_cannot_be_made_or_saved(self):
        with self.making(not_saved):
            answer = self.assert_none_left("not checked", 2)
        self.assertIn("could not check: bar: the STL couldn't be made or saved\n", answer)

    def test_all_yes_and_a_folder_is_where_an_stl_goes(self):
        (self.out / "list.print" / "bar.stl").mkdir(parents=True)
        code, answer = self.run_check("bar")
        self.assertEqual((code, answer.splitlines()[0]), (3, "not checked"), answer)
        self.assertIn("could not check: the command failed: IsADirectoryError", answer)

    def test_one_old_stl_that_cannot_be_removed_does_not_keep_the_others(self):
        self.put_an_old_stl()
        (self.out / "list.print" / "block.stl").write_text("an older run's")
        unlink, stuck = Path.unlink, []

        def first_stl_stays(path, **options):
            if path.suffix == ".stl" and path in (stuck or [path]):
                stuck[:] = [path]
                raise OSError(errno.EIO, "Input/output error")
            unlink(path, **options)

        self.write_list()
        with mock.patch.object(Path, "unlink", first_stl_stays):
            code, printed = self.printed_by("bar")
        self.assertEqual((code, printed.splitlines()[0]), (3, "not checked"), printed)
        self.assertEqual(self.left(), [path.relative_to(self.out).as_posix() for path in stuck])

    def test_all_yes_and_the_old_answer_cannot_be_replaced(self):
        (self.out / "list.answer.txt").mkdir(parents=True)
        self.put_an_old_stl()
        self.write_list()
        code, printed = self.printed_by("bar")
        self.assertEqual((code, printed.splitlines()[0]), (3, "not checked"), printed)
        self.assertEqual(self.left(), [])

    def test_all_yes_and_the_answer_or_an_stl_cannot_be_moved_into_place_or_written(self):
        replace = Path.replace

        def second_stl_stays(path, target):
            if path.name == "block.stl.part":
                raise OSError(errno.EIO, "Input/output error")
            return replace(path, target)

        def answer_stays(path, target):  # both STLs are in place by then
            if path.name == "list.answer.txt.part":
                raise OSError(errno.EIO, "Input/output error")
            return replace(path, target)

        self.write_list()
        for label, method, stand_in in (("the answer's write", "write_text", stops_halfway),
                                        ("the second STL's rename", "replace", second_stl_stays),
                                        ("the answer's rename", "replace", answer_stays)):
            self.put_an_old_stl()
            with self.subTest(label), mock.patch.object(Path, method, stand_in):
                code, printed = self.printed_by("bar", "block")
                self.assertEqual((code, printed.splitlines()[0]), (3, "not checked"), printed)
                self.assertNotIn("STL to print", printed)
                self.assertEqual(self.left_in_out(), [])

    def test_any_no(self):
        self.listing["parts"]["bar"]["overall"] = [22, 13, 35]
        self.assert_none_left("don't print", 1)

    def test_any_no_and_the_stls_cannot_be_removed(self):  # what stays has a name no slicer opens
        self.listing["parts"]["bar"]["overall"] = [22, 13, 35]
        cannot = mock.patch.object(check, "remove_stls", side_effect=[None, OSError(errno.EIO, "Input/output error")])
        with cannot:
            code, answer = self.run_check("bar")
        self.assertEqual((code, answer.splitlines()[0]), (1, "don't print"), answer)
        self.assertEqual(self.left(), ["list.print/bar.stl.part"])

    def test_no_no_and_something_unchecked(self):
        del self.listing["parts"]["bar"]["fits"]
        self.assert_none_left("not checked", 2)

    def test_the_list_names_an_stl(self):
        bar().exportStl(str(self.folder / "bar.stl"))
        self.listing["parts"]["bar"]["stl"] = "bar.stl"
        answer = self.assert_none_left("not checked", 2, "bar")
        self.assertIn("an entry the check doesn't know: 'stl' in a part\n", answer)
        self.assertNotIn("measured ", answer)

    def test_only_this_lists_stls_are_removed(self):
        self.out.mkdir()
        others = ["bar.stl", "list.v2.print/bar.stl"]
        for name in [*others, "list.print/block.stl"]:  # the block isn't named this time, so its old STL goes
            (self.out / name).parent.mkdir(exist_ok=True)
            (self.out / name).write_text("someone's")
        (self.out / "list.print" / "notes.txt").write_text("someone's")
        self.assertEqual(self.run_check("bar")[0], 0)
        self.assertEqual(self.left(), sorted([*others, "list.print/bar.stl"]))
        self.assertIn("list.print/notes.txt", self.left_in_out())

    def test_a_part_whose_name_would_put_its_stl_elsewhere(self):
        self.listing["parts"] = {"../bar": {"holds": [0, 5, 3], "overall": [21, 13, 35], "fits": "none"},
                                 "block": {"holds": [40, 0, 3]}}
        answer = self.assert_none_left("not checked", 2, "../bar")
        self.assertIn("../bar: a name with a slash can't name its STL\n", answer)
        self.assertEqual(self.left_in_out(), ["list.answer.txt"])

    def test_a_part_named_twice(self):
        self.assertEqual(self.run_check("bar", "bar")[0], 0)
        self.assertEqual(self.left(), ["list.print/bar.stl"])


class Calls(Parts):
    def test_ready_is_never_said_when_a_cadquery_call_does_nothing(self):
        self.assertEqual(self.run_check("bar", "block")[0], 0)
        for owner, name in measure.CALLS:
            # A call that stops working: a search finds nothing, any other hands back what it was given.
            stand_in = lambda first, *args, **kwargs: FINDS_NOTHING.get(name, first)
            does_nothing = mock.patch.object(owner, name, stand_in)
            with self.subTest(call=f"{owner.__name__}.{name}"), does_nothing:
                said = set()
                try:
                    measure.check(self.folder / "list.json", ["bar", "block"], Path(tempfile.mkdtemp(dir=self.folder)),
                                  lambda kind, _: said.add(kind))
                except Exception:
                    continue
                self.assertTrue(said - {"note", "stl"})


if __name__ == "__main__":
    unittest.main()
