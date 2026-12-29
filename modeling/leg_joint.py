"""Model Sprout's leg joint: a short leg stub with a tongue, three socket ends to try on it, and the real foot.

    python modeling/leg_joint.py --out DIR    checks the sizes and the fit, writes STEP, STL and pictures to DIR

Every size is in mm. It exits 0 when every figure is right and nothing overlaps, and with an error otherwise.

The parts are modeled on the leg: z runs along it, 0 at the cut, and the screw goes in from +y, the side away
from the body.
"""
import argparse
import sys
from pathlib import Path

import cadquery as cq

from check import block_on_floor, edges_not_shared_by_two, expect, mesh_volume, read_stl, volume

BAR = (21, 13)
CUT_BELOW_PIVOT = 50
TONGUE = (15, 7, 15)
SOCKET_DEPTH = 15.3
CHAMFER = 0.5
SCREW_BELOW_CUT = 9
PILOT_DIAMETER = 2.1
CLEARANCE_DIAMETER = 2.9
STUB_BAR = 20
END_FLOOR = 2
FOOT_LENGTH = 24
FOOT_OUTER_WALL = 3
GAPS = (0.1, 0.2, 0.3)

CLEAR_HEIGHT = -4  # a height in the socket that meets neither the screw hole nor the chamfer
STEP_MILLIMETRES = "SI_UNIT(.MILLI.,.METRE.)"


def screw_hole(diameter, both_sides):
    """A cylinder to cut, from the leg's middle out through the screw's side, or out through both sides."""
    cylinder = cq.Workplane("XZ").circle(diameter / 2).extrude(-BAR[1], both=both_sides)
    return cylinder.translate((0, 0, -SCREW_BELOW_CUT))


def make_stub():
    width, thickness, length = TONGUE
    return (
        block_on_floor((*BAR, STUB_BAR))
        .faces("<Z").workplane().rect(width, thickness).extrude(length)
        .cut(screw_hole(PILOT_DIAMETER, both_sides=True))
    )


def make_socket_part(length, gap, shift=0):
    """A test end or the foot: a block below the cut, its socket up and `gap` larger than the tongue on each side.

    `shift` moves the socket toward the screw's side (+) or the body (-).
    """
    socket = (
        block_on_floor((TONGUE[0] + 2 * gap, TONGUE[1] + 2 * gap, SOCKET_DEPTH))
        .translate((0, shift, length - SOCKET_DEPTH))
    )
    return (
        block_on_floor((*BAR, length)).cut(socket)
        .faces(">Z").wires(cq.selectors.LengthNthSelector(0)).chamfer(CHAMFER)
        .translate((0, 0, -length))
        .cut(screw_hole(CLEARANCE_DIAMETER, both_sides=False))
    )


def make_end(gap):
    return make_socket_part(SOCKET_DEPTH + END_FLOOR, gap)


def make_foot(gap):
    """The real foot where the tightened screw holds it: against the tongue's screw side, flush with the bar."""
    shift = BAR[1] / 2 - FOOT_OUTER_WALL - (TONGUE[1] / 2 + gap)
    return make_socket_part(FOOT_LENGTH, gap, shift)


def as_printed_stub(stub):
    """The stub lying flat, the screw's side up. An end prints as modeled, its socket up."""
    return stub.rotate((0, 0, 0), (1, 0, 0), 90)


def filled(part, axis, point):
    """The stretches of the line along `axis` through `point` that are inside the part, each as (from, to)."""
    start, stop = list(point), list(point)
    start[axis], stop[axis] = -100, 100
    line = cq.Edge.makeLine(tuple(start), tuple(stop))
    boxes = [edge.BoundingBox() for edge in line.intersect(part.val())]
    return sorted(((b.xmin, b.ymin, b.zmin)[axis], (b.xmax, b.ymax, b.zmax)[axis]) for b in boxes)


def tongue_of(stub):
    return stub.intersect(block_on_floor((50, 50, 50)).translate((0, 0, -50)))


def measure_stub(stub):
    box, tongue = stub.val().BoundingBox(), tongue_of(stub).val().BoundingBox()
    below, above = filled(stub, 2, (0, 0, 0))
    hole_height = (below[1] + above[0]) / 2
    left, right = filled(stub, 0, (0, 0, hole_height))
    return {
        "solids": len(stub.val().Solids()),
        "length": box.zlen,
        "full bar above the cut": box.zmax,
        "bar width": box.xlen,
        "bar thickness": box.ylen,
        "tongue width": tongue.xlen,
        "tongue thickness": tongue.ylen,
        "tongue length": -tongue.zmin,
        "screw hole diameter": above[0] - below[1],
        "screw hole below the cut": -hole_height,
        "screw hole off centre": (left[1] + right[0]) / 2,
        "screw holes through the tongue": 1 - len(filled(stub, 1, (0, 0, hole_height))),
    }


def measure_socket_part(part, tongue):
    """The sizes of a test end or the foot, and the gap on each side of the tongue with the part on."""
    box, tongue = part.val().BoundingBox(), tongue.val().BoundingBox()
    left, right = filled(part, 0, (0, 0, CLEAR_HEIGHT))
    body, screw = filled(part, 1, (0, 0, CLEAR_HEIGHT))
    mouth_left, mouth_right = filled(part, 0, (0, 0, 0))
    (floor_bottom, floor_top), = filled(part, 2, (0, 0, 0))
    screw_wall = (screw[0] + screw[1]) / 2
    below, above = filled(part, 2, (0, screw_wall, 0))
    hole_height = (below[1] + above[0]) / 2
    hole_left, hole_right = filled(part, 0, (0, screw_wall, hole_height))
    return {
        "solids": len(part.val().Solids()),
        "length": box.zlen,
        "width": box.xlen,
        "thickness": box.ylen,
        "width at the mouth": mouth_right[1] - mouth_left[0],
        "floor": floor_top - floor_bottom,
        "socket depth": box.zmax - floor_top,
        "socket width": right[0] - left[1],
        "socket thickness": screw[0] - body[1],
        "chamfer": (mouth_right[0] - mouth_left[1] - (right[0] - left[1])) / 2,
        "wall on the body side": body[1] - body[0],
        "wall on the screw side": screw[1] - screw[0],
        "gap -x": tongue.xmin - left[1],
        "gap +x": right[0] - tongue.xmax,
        "gap on the body side": tongue.ymin - body[1],
        "gap on the screw side": screw[0] - tongue.ymax,
        "screw hole diameter": above[0] - below[1],
        "screw hole below the cut": -hole_height,
        "screw hole off centre": (hole_left[1] + hole_right[0]) / 2,
        "screw holes in the body side": len(filled(part, 2, (0, (body[0] + body[1]) / 2, 0))) - 1,
    }


# The sizes the item asks for. They are written out again here, apart from the figures that build the parts.
STUB_SIZES = {
    "solids": 1,
    "length": 35,
    "full bar above the cut": 20,
    "bar width": 21,
    "bar thickness": 13,
    "tongue width": 15,
    "tongue thickness": 7,
    "tongue length": 15,
    "screw hole diameter": 2.1,
    "screw hole below the cut": 9,
    "screw hole off centre": 0,
    "screw holes through the tongue": 1,
}


def socket_part_sizes(gap, length, floor, screw_wall, body_wall, screw_gap, body_gap):
    return {
        "solids": 1,
        "length": length,
        "width": 21,
        "thickness": 13,
        "width at the mouth": 21,
        "floor": floor,
        "socket depth": 15.3,
        "socket width": 15 + 2 * gap,
        "socket thickness": 7 + 2 * gap,
        "chamfer": 0.5,
        "wall on the body side": body_wall,
        "wall on the screw side": screw_wall,
        "gap -x": gap,
        "gap +x": gap,
        "gap on the body side": body_gap,
        "gap on the screw side": screw_gap,
        "screw hole diameter": 2.9,
        "screw hole below the cut": 9,
        "screw hole off centre": 0,
        "screw holes in the body side": 0,
    }


def end_sizes(gap):
    return socket_part_sizes(gap, 17.3, 2, screw_wall=3 - gap, body_wall=3 - gap, screw_gap=gap, body_gap=gap)


def foot_sizes(gap):
    return socket_part_sizes(gap, 24, 8.7, screw_wall=3, body_wall=3 - 2 * gap, screw_gap=0, body_gap=2 * gap)


def compare(part, measured, wanted):
    for name, size in wanted.items():
        expect(f"{part} {name}", measured[name], size, 0.001)


def check_overlap(name, stub, part):
    shared = volume(stub.intersect(part))
    print(f"{name} on the stub: {shared:.3f} mm3 shared")
    if shared > 0.01:
        sys.exit(f"FAIL overlap: {name} and the stub share {shared:.1f} mm3")


def check_files(name, part, size, out):
    """Write the part as it prints, to STEP and STL, and check what was written."""
    step, stl = out / f"{name}.step", out / f"{name}.stl"
    cq.exporters.export(part, str(step))
    cq.exporters.export(part, str(stl))
    expect(f"{name} STEP says millimetres", STEP_MILLIMETRES in step.read_text(), True, 0)
    read_back = cq.importers.importStep(str(step))
    box = read_back.val().BoundingBox()
    for axis, measured, wanted in zip("xyz", (box.xlen, box.ylen, box.zlen), size):
        expect(f"{name} STEP size {axis}", measured, wanted, 0.001)
    expect(f"{name} STEP, mm3", volume(read_back), volume(part), 1)
    triangles = read_stl(stl)
    expect(f"{name} STL edges not shared by exactly two triangles", edges_not_shared_by_two(triangles), 0, 0)
    expect(f"{name} STL, mm3", mesh_volume(triangles), volume(part), 1)
    print(f"wrote {step} and {stl}")


def draw(parts, spin, tip, path):
    """A picture of the parts, each turned `spin` degrees about the leg's axis, then `tip` about the picture's x."""
    turned = [part.rotate((0, 0, 0), (0, 0, 1), spin).rotate((0, 0, 0), (1, 0, 0), tip) for part in parts]
    together = cq.Compound.makeCompound([part.val() for part in turned])
    options = {"projectionDir": (0, 0, 1), "width": 1500, "height": 700, "showHidden": False, "showAxes": False}
    cq.exporters.export(cq.Workplane(together), str(path), opt=options)


def draw_pictures(stub, ends, out):
    """Each end with the stub, 0.1 to 0.3 from the left: apart, together, and together cut through the middle."""
    def row(parts, step, axis):
        return [part.translate(tuple(i * step if a == axis else 0 for a in range(3))) for i, part in enumerate(parts)]

    stubs = row([stub] * len(ends), -40, 0)
    apart = [stub.translate((0, 0, 25)) for stub in stubs] + row(ends, -40, 0)
    draw(apart, 135, -60, out / "apart.svg")
    draw(stubs + row(ends, -40, 0), 135, -60, out / "together.svg")
    half = block_on_floor((50, 200, 100)).translate((-25, 0, -50))
    cut_stub, *cut_ends = [part.intersect(half) for part in (stub, *ends)]
    draw(row([cut_stub] * len(ends), 30, 1) + row(cut_ends, 30, 1), -90, -90, out / "cut.svg")
    print(f"wrote {out / 'apart.svg'}, {out / 'together.svg'} and {out / 'cut.svg'}")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--out", type=Path, default=Path("."), help="the folder for the STEP, STL and pictures")
    out = parser.parse_args(argv).out

    stub = make_stub()
    tongue = tongue_of(stub)
    compare("stub", measure_stub(stub), STUB_SIZES)
    ends = [make_end(gap) for gap in GAPS]
    for gap, end in zip(GAPS, ends):
        name = f"end-{gap}"
        check_overlap(name, stub, end)
        compare(name, measure_socket_part(end, tongue), end_sizes(gap))
        foot = make_foot(gap)
        check_overlap(f"foot-{gap}", stub, foot)
        measured = measure_socket_part(foot, tongue)
        compare(f"foot-{gap}", measured, foot_sizes(gap))
        expect(f"foot-{gap} pivot to sole, the cut taken {CUT_BELOW_PIVOT} below the pivot",
               CUT_BELOW_PIVOT + measured["length"], 74, 0.001)

    check_files("stub", as_printed_stub(stub), (21, 35, 13), out)
    for gap, end in zip(GAPS, ends):
        check_files(f"end-{gap}", end, (21, 13, 17.3), out)
    draw_pictures(stub, ends, out)
    return 0


if __name__ == "__main__":
    sys.exit(main())
