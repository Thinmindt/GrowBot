"""Model a bar and a block in CadQuery, measure them, and try the fit. Every size is in mm.

    python modeling/check.py --out DIR    measures the parts, writes their files to DIR, tries the fit
    python modeling/check.py --tight      tries a socket too small for the tongue

It exits 0 when the parts fit, 3 when they overlap, and 1 when a figure is off or CadQuery itself broke.

The bar has a round hole and a tongue on its end; the block has a socket the tongue slides into.
"""
import argparse
import sys
import xml.etree.ElementTree as ET
from collections import Counter
from pathlib import Path

import cadquery as cq
import numpy as np

OVERLAPS = 3

BAR = (21, 13, 20)
HOLE_DIAMETER = 3
TONGUE = (15, 7, 15)
BLOCK = (21.4, 13.4, 24)
GAP = 0.2
SHOULDER = BAR[2]
SIDES = (">X", "<X", ">Y", "<Y")
APART_IN_PICTURE = 25
EDGES_OF_BOTH_PARTS = 27 + 24

# leg_joint.py makes these and the check does not, so it is leg_joint.py that fails without them.
LEG_JOINT_CALLS = (
    (cq.Workplane, "wires"),
    (cq.Workplane, "chamfer"),
    (cq.Workplane, "circle"),
    (cq.Workplane, "rotate"),
    (cq.selectors, "LengthNthSelector"),
    (cq.Edge, "makeLine"),
    (cq.Shape, "intersect"),
    (cq.Shape, "Solids"),
)

# The CadQuery calls a model may rely on. test_check.py shows that a script fails when any one of them stops working.
CALLS = (
    (cq.Workplane, "box"),
    (cq.Workplane, "faces"),
    (cq.Workplane, "workplane"),
    (cq.Workplane, "hole"),
    (cq.Workplane, "rect"),
    (cq.Workplane, "extrude"),
    (cq.Workplane, "cutBlind"),
    (cq.Workplane, "translate"),
    (cq.Workplane, "cut"),
    (cq.Workplane, "intersect"),
    (cq.Workplane, "val"),
    (cq.Shape, "Volume"),
    (cq.Shape, "BoundingBox"),
    (cq.Shape, "distance"),
    (cq.Compound, "makeCompound"),
    (cq.exporters, "export"),
    (cq.importers, "importStep"),
    *LEG_JOINT_CALLS,
)


def block_on_floor(size):
    return cq.Workplane("XY").box(*size, centered=(True, True, False))


def make_bar():
    return (
        block_on_floor(BAR)
        .faces("<Y").workplane(centerOption="CenterOfBoundBox").hole(HOLE_DIAMETER)
        .faces(">Z").workplane(centerOption="CenterOfBoundBox").rect(*TONGUE[:2]).extrude(TONGUE[2])
    )


def make_block(gap):
    """The block, seated on the bar's shoulder, its socket `gap` larger than the tongue on each side."""
    width, depth, length = TONGUE
    return (
        block_on_floor(BLOCK)
        .faces("<Z").workplane().rect(width + 2 * gap, depth + 2 * gap).cutBlind(-length)
        .translate((0, 0, SHOULDER))
    )


def tongue_of(bar):
    return bar.intersect(block_on_floor((50, 50, 50)).translate((0, 0, SHOULDER)))


def socket_of(block):
    return block_on_floor(BLOCK).translate((0, 0, SHOULDER)).cut(block)


def volume(part):
    return part.val().Volume()


def overlap(bar, block):
    return volume(bar.intersect(block))


def side_gap(bar, block, side):
    """The shortest distance from one side of the tongue to the socket wall it faces."""
    return tongue_of(bar).faces(side).val().distance(socket_of(block).faces(side).val())


def expect(name, measured, wanted, within):
    print(f"{name}: {measured:.6g}, wanted {wanted:.6g}")
    if not abs(measured - wanted) <= within:
        sys.exit(f"FAIL {name}: {measured} is not within {within} of {wanted}")


def expect_size(name, part, wanted):
    box = part.val().BoundingBox()
    for axis, measured, size in zip("xyz", (box.xlen, box.ylen, box.zlen), wanted):
        expect(f"{name} {axis}, mm", measured, size, 0.001)


def read_stl(path):
    """The triangles of a binary STL, three corners each."""
    record = np.dtype([("normal", "<f4", 3), ("corners", "<f4", (3, 3)), ("attribute", "<u2")])
    return np.fromfile(path, record, offset=84)["corners"].astype(float)


def edges_not_shared_by_two(triangles):
    edges = Counter()
    for triangle in triangles:
        a, b, c = map(tuple, triangle)
        edges.update(map(frozenset, ((a, b), (b, c), (c, a))))
    return sum(count != 2 for count in edges.values())


def mesh_volume(triangles):
    return np.linalg.det(triangles).sum() / 6


def pulled_apart(bar, block):
    return cq.Workplane(cq.Compound.makeCompound([bar.val(), block.translate((0, 0, APART_IN_PICTURE)).val()]))


def lines_in_picture(path):
    return len(list(ET.parse(path).iter("{http://www.w3.org/2000/svg}path")))


def check_sizes(bar, block):
    expect_size("bar with tongue", bar, (21, 13, 35))
    expect_size("tongue", tongue_of(bar), (15, 7, 15))
    expect_size("block", block, (21.4, 13.4, 24))
    expect_size("socket", socket_of(block), (15.4, 7.4, 15))
    expect("tongue, mm3", volume(tongue_of(bar)), 1575, 0.05)
    expect("socket, mm3", volume(socket_of(block)), 1709.4, 0.05)
    expect("bar with tongue and hole, mm3", volume(bar), 6943.1, 0.05)
    expect("block with socket, mm3", volume(block), 5172.8, 0.05)


def check_fit(bar, block):
    """0 when the parts fit with GAP on each side of the tongue, OVERLAPS when they run into each other."""
    shared = overlap(bar, block)
    if shared > 0.01:
        print(f"OVERLAP: the parts share {shared:.1f} mm3")
        return OVERLAPS
    print("no overlap")
    for side in SIDES:
        expect(f"gap at the tongue's {side} side, mm", side_gap(bar, block, side), GAP, 0.001)
    return 0


def check_files(bar, block, out):
    step, stl, picture = out / "bar.step", out / "bar.stl", out / "bar-and-block.svg"

    cq.exporters.export(bar, str(step))
    expect("STEP read back, mm3", volume(cq.importers.importStep(str(step))), volume(bar), volume(bar) * 0.001)

    cq.exporters.export(bar, str(stl))
    triangles = read_stl(stl)
    expect("STL edges not shared by exactly two triangles", edges_not_shared_by_two(triangles), 0, 0)
    expect("STL, mm3", mesh_volume(triangles), volume(bar), 1)

    cq.exporters.export(pulled_apart(bar, block), str(picture), opt={"projectionDir": (1, -1, 0.5)})
    lines = lines_in_picture(picture)
    print(f"lines in the picture: {lines}, wanted at least {EDGES_OF_BOTH_PARTS}, one for each edge of the two parts")
    if lines < EDGES_OF_BOTH_PARTS:
        sys.exit(f"FAIL picture: {lines} lines are too few to show both parts")
    print(f"wrote {step}, {stl} and {picture}")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--out", type=Path, default=Path("."), help="the folder for the STEP, STL and picture")
    parser.add_argument("--tight", action="store_true", help="make the socket 0.2 smaller than the tongue on each side")
    args = parser.parse_args(argv)

    bar = make_bar()
    if args.tight:
        return check_fit(bar, make_block(-GAP))
    block = make_block(GAP)
    check_sizes(bar, block)
    check_files(bar, block, args.out)
    return check_fit(bar, block)


if __name__ == "__main__":
    sys.exit(main())
