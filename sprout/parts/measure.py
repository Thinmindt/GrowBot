"""What check.py asks of a part's files: it reads them and writes each named part's STL. Every size is in mm."""
import hashlib
import json
from collections import Counter

import cadquery as cq
import numpy as np

PRINTER = (256, 256, 256)  # Bambu P1S
ANGLE = 0.05  # radians between the STL's facets. At CadQuery's 0.1 a ball of radius 10 is 0.14% short.
SIZE_WITHIN = 0.1
GAP_WITHIN = 0.01
VOLUME_WITHIN = 0.001  # of the solid's volume
SHARED_WITHIN = 0.01  # mm3 that two seated parts may share before it is an overlap
FACE_WITHIN = 0.5  # how far a gap's point may be from the face it picks
FAR = 10000  # longer and wider than any part
AXES = {"x": cq.Vector(1, 0, 0), "y": cq.Vector(0, 1, 0), "z": cq.Vector(0, 0, 1)}

# The CadQuery calls the check relies on. test_check.py shows it never says "ready" when one of them does nothing.
CALLS = (
    (cq.importers, "importStep"),
    (cq.Shape, "Solids"),
    (cq.Shape, "Faces"),
    (cq.Shape, "Edges"),
    (cq.Shape, "Vertices"),
    (cq.Shape, "Volume"),
    (cq.Shape, "Center"),
    (cq.Shape, "BoundingBox"),
    (cq.Shape, "intersect"),
    (cq.Shape, "distance"),
    (cq.Shape, "rotate"),
    (cq.Shape, "translate"),
    (cq.Shape, "exportStl"),
    (cq.Solid, "isInside"),
    (cq.Vertex, "Center"),
    (cq.Vertex, "makeVertex"),
    (cq.Edge, "makeLine"),
    (cq.Face, "makePlane"),
    (cq.Vector, "dot"),
    (cq.Vector, "normalized"),
)

# Every entry a size list may have. A misspelled one would be a size that is never measured.
ENTRIES = {
    "list": {"step", "parts"},
    "part": {"holds", "overall", "slices", "holes", "fits"},
    "slice": {"z", "size"},
    "hole": {"axis", "center", "diameter"},
    "fits": {"file", "sha256", "holds", "turn", "move", "gaps"},
    "gap": {"gap", "faces"},
}


class Findings:
    """Says each finding as it is made, so that what was found is kept if the check stops part way."""

    def __init__(self, say):
        self.say = say

    def no(self, text):
        self.say("no", text)

    def unknown(self, text):
        self.say("unknown", text)

    def note(self, text):
        self.say("note", text)

    def read(self, path):
        """The file's bytes and their sha256, which the answer names."""
        data = path.read_bytes()
        sha256 = hashlib.sha256(data).hexdigest()
        self.note(f"checked file: {path.resolve()} sha256 {sha256}")
        return data, sha256

    def unchanged_solids(self, path, sha256):
        """solids_in(path), or None if the file is no longer the one whose sha256 the answer names."""
        solids = solids_in(path)
        if hashlib.sha256(path.read_bytes()).hexdigest() == sha256:
            return solids
        self.unknown(f"{path} changed while it was being read")
        return None

    def expect(self, name, measured, listed, within):
        shown = ", ".join(f"{value:.6g}" for value in measured)
        wanted = ", ".join(f"{value:.6g}" for value in listed)
        self.note(f"measured {name}: {shown} (wanted {wanted})")
        # The 1e-9 keeps a value exactly at its limit inside it: 3.1 - 3.0 is a hair over 0.1.
        if not all(abs(a - b) <= within + 1e-9 for a, b in zip(measured, listed, strict=True)):
            self.no(f"{name} is {shown}, not {wanted}")


def unknown_entries(listing):
    found = [(listing, "list")]
    for part in listing.get("parts", {}).values():
        found.append((part, "part"))
        found += [(entry, "slice") for entry in part.get("slices", [])]
        found += [(entry, "hole") for entry in part.get("holes", [])]
        fits = part.get("fits")
        if isinstance(fits, dict):
            found.append((fits, "fits"))
            found += [(entry, "gap") for entry in fits.get("gaps", [])]
    return [f"{key!r} in a {kind}" for entry, kind in found for key in sorted(set(entry) - ENTRIES[kind])]


def box_size(shape):
    box = shape.BoundingBox()
    return box.xlen, box.ylen, box.zlen


def solids_in(path):
    """The solids of a STEP file, and whether it holds any surface that belongs to none of them."""
    shapes = cq.importers.importStep(str(path)).objects
    solids = [solid for shape in shapes for solid in shape.Solids()]
    loose = sum(len(shape.Faces()) for shape in shapes) != sum(len(solid.Faces()) for solid in solids)
    return solids, loose


def holding(solids, point):
    """The first of the solids with the point inside it, or None."""
    point = cq.Vector(*point)
    return next((solid for solid in solids if solid.isInside(point)), None)


def empty_run(solid, point, way):
    """How far the air runs from the point, back and forward along `way`. None in material or with a side open."""
    line = cq.Edge.makeLine(point - way * FAR, point + way * FAR)
    spans = [sorted((end.Center() - point).dot(way) for end in edge.Vertices())
             for edge in line.intersect(solid).Edges()]
    if any(start < 0 < stop for start, stop in spans):
        return None  # the point itself is in material
    back = [stop for start, stop in spans if stop <= 0]
    forward = [start for start, stop in spans if start >= 0]
    return (max(back), min(forward)) if back and forward else None


def measure_hole(solid, axis, point):
    """The hole's centre in the plane through `point`, and its width there along four directions, or None."""
    u, v = (way for name, way in AXES.items() if name != axis)
    for way in (u, v):
        run = empty_run(solid, point, way)
        if run is None:
            return None
        point = point + way * (sum(run) / 2)
    runs = [empty_run(solid, point, way) for way in (u, v, (u + v).normalized(), (u - v).normalized())]
    return point, [forward - back for back, forward in runs]


def check_sizes(name, part, solid, found):
    if not any(part.get(kind) for kind in ("overall", "slices", "holes")):
        found.unknown(f"{name}: no size is listed")
    if "overall" in part:
        found.expect(f"{name} overall size", box_size(solid), part["overall"], SIZE_WITHIN)
    for piece in part.get("slices", []):
        height = piece["z"]
        section = solid.intersect(cq.Face.makePlane(FAR, FAR, cq.Vector(0, 0, height), AXES["z"]))
        if not section.Faces():
            found.no(f"{name}: there is no material at z {height}")
            continue
        found.expect(f"{name} slice at z {height}", box_size(section)[:2], piece["size"], SIZE_WITHIN)
    for hole in part.get("holes", []):
        where = f"{name} hole along {hole['axis']} at {hole['center']}"
        measured = measure_hole(solid, hole["axis"], cq.Vector(*hole["center"]))
        if measured is None:
            found.no(f"{where}: there is no hole there")
            continue
        centre, widths = measured
        found.expect(f"{where}, diameter", widths, [hole["diameter"]] * len(widths), SIZE_WITHIN)
        found.expect(f"{where}, centre", centre, hole["center"], SIZE_WITHIN)


def read_stl(data):
    """The triangles of an STL file, binary or text, three corners each."""
    if len(data) == 84 + 50 * int.from_bytes(data[80:84], "little"):
        record = np.dtype([("normal", "<f4", 3), ("corners", "<f4", (3, 3)), ("attribute", "<u2")])
        return np.frombuffer(data, record, offset=84)["corners"].astype(float)
    words = data.split()
    corners = [words[i + 1:i + 4] for i, word in enumerate(words) if word == b"vertex"]
    return np.array(corners, dtype=float).reshape(-1, 3, 3)


def open_edges(triangles):
    """How many edges are not shared by exactly two triangles that face the same way."""
    edges = Counter()
    for triangle in triangles.tolist():
        a, b, c = map(tuple, triangle)
        if len({a, b, c}) == 3:  # CadQuery writes empty triangles, two corners the same, where a round surface closes
            edges.update(((a, b), (b, c), (c, a)))
    return sum(count != 1 or edges[b, a] != 1 for (a, b), count in edges.items())


def check_stl(name, solid, size, folder, found):
    """Make the part's STL in `folder`, under a name no slicer opens, and check it against the solid."""
    if "/" in name:
        found.unknown(f"{name}: a name with a slash can't name its STL")
        return
    unfinished = folder / f"{name}.stl.part"
    if not solid.exportStl(str(unfinished), angularTolerance=ANGLE):
        found.unknown(f"{name}: the STL couldn't be made or saved")
        return
    data = unfinished.read_bytes()
    found.say("stl", (str(folder.resolve() / f"{name}.stl"), hashlib.sha256(data).hexdigest()))
    triangles = read_stl(data)
    if not len(triangles):
        found.no(f"{name}: the STL holds no triangle")
        return
    count = open_edges(triangles)
    if count:
        found.no(f"{name}: the STL isn't watertight ({count} edges)")
    six_volumes = np.linalg.det(triangles)  # of the tetrahedron each triangle makes with the origin, times six
    balance = six_volumes @ triangles.sum(axis=1) / (4 * six_volumes.sum())
    volume = solid.Volume()
    found.expect(f"{name} STL volume", [six_volumes.sum() / 6], [volume], volume * VOLUME_WITHIN)
    found.expect(f"{name} STL outer size", np.ptp(triangles, axis=(0, 1)), size, SIZE_WITHIN)
    found.expect(f"{name} STL balance point", balance, solid.Center(), SIZE_WITHIN)


def face_at(solid, point):
    spot = cq.Vertex.makeVertex(*point)
    face = min(solid.Faces(), key=lambda face: face.distance(spot))
    return face if face.distance(spot) <= FACE_WITHIN else None


def seated(shape, fits):
    """The mating part's shape where it sits: turned about x, then y, then z through the origin, then moved."""
    for way, angle in zip(AXES.values(), fits.get("turn", (0, 0, 0))):
        shape = shape.rotate(cq.Vector(0, 0, 0), way, angle)
    return shape.translate(cq.Vector(*fits.get("move", (0, 0, 0))))


def check_fit(name, part, solid, folder, found):
    fits = part.get("fits")
    if fits is None:
        found.unknown(f"{name}: there is no 'fits' line")
        return
    if fits == "none":
        found.note(f"{name} fits: none")
        return
    path = folder / fits["file"]
    if not path.exists():
        found.unknown(f"{name}: there is no mating file {path}")
        return
    if found.read(path)[1] != fits["sha256"]:
        found.unknown(f"{name}: the mating part's file {path} changed since its hash was written down")
        return
    read = found.unchanged_solids(path, fits["sha256"])
    if read is None:
        return
    mate = holding(read[0], fits["holds"])
    if mate is None:
        found.unknown(f"{name}: no solid in the mating file holds {fits['holds']}")
        return
    shared = solid.intersect(seated(mate, fits)).Volume()
    found.note(f"measured {name} on its mating part: {shared:.3f} mm3 shared")
    if shared > SHARED_WITHIN:
        found.no(f"{name} overlaps its mating part by {shared:.3f} mm3")
    if not fits.get("gaps"):
        found.unknown(f"{name}: no gap is listed")
    for gap in fits.get("gaps", []):
        faces = [face_at(shape, point) for shape, point in zip((solid, mate), gap["faces"])]
        if None in faces:
            found.no(f"{name}: no face of the part or its mate is at {gap['faces']}")
            continue
        found.expect(f"{name} gap between {gap['faces']}", [faces[0].distance(seated(faces[1], fits))], [gap["gap"]],
                     GAP_WITHIN)


def check_printed(name, part, solid, folder, found):
    """The questions asked only of a part to be printed, its STL aside. Returns its size."""
    check_sizes(name, part, solid, found)
    check_fit(name, part, solid, folder, found)
    size = box_size(solid)
    if any(length > room for length, room in zip(size, PRINTER)):
        found.no(f"{name} is {' x '.join(f'{length:.6g}' for length in size)}, which doesn't fit the printer's "
                 f"{' x '.join(map(str, PRINTER))}")
    return size


def once_each(pairs):
    """A JSON object's entries. Left to itself, json keeps the last of a repeated one and the first is never measured."""
    entries = dict(pairs)
    if len(entries) < len(pairs):
        raise ValueError(f"{Counter(key for key, _ in pairs).most_common(1)[0][0]!r} is there twice")
    return entries


def check_list(path, names, made, found):
    try:
        listing = json.loads(found.read(path)[0], object_pairs_hook=once_each)
    except (OSError, ValueError) as error:
        found.unknown(f"the size list can't be read: {error}")
        return
    strange = unknown_entries(listing)
    if strange:
        found.unknown(f"the size list has an entry the check doesn't know: {', '.join(strange)}")
        return
    parts = listing.get("parts", {})
    if not names:
        found.unknown("no part was named")
    for name in names:
        if name not in parts:
            found.unknown(f"{name} isn't on the size list")
    step = path.parent / listing.get("step", "")
    if not step.is_file():
        found.unknown("there is no STEP file, and an STL alone can't be checked")
        return

    read = found.unchanged_solids(step, found.read(step)[1])
    if read is None:
        return
    solids, loose = read
    if loose:
        found.no("the STEP file holds surfaces outside any solid: a body that isn't closed")
    matched = {}
    for name, part in parts.items():
        solid = holding(solids, part["holds"])
        if solid is None:
            found.no(f"{name} is missing: no solid in the STEP file holds {part['holds']}")
            continue
        solids.remove(solid)
        matched[name] = solid
    for solid in solids:
        centre = ", ".join(f"{value:.6g}" for value in solid.BoundingBox().center)
        found.no(f"the STEP file holds a solid the list doesn't name, centred at {centre}")

    for name in parts:
        if name not in names:
            found.note(f"not checked for printing: {name}")
    # Every part is measured before any is meshed: a meshed solid measures larger, and two parts can share a surface.
    sizes = {name: check_printed(name, parts[name], matched[name], path.parent, found)
             for name in names if name in matched}
    for name, size in sizes.items():
        check_stl(name, matched[name], size, made, found)


def check(path, names, made, say):
    """Say each "no", "unknown" and "note" about the parts `names` of the size list at `path`.

    Each STL is made in the folder `made` and said as "stl": its path and hash.
    """
    check_list(path, names, made, Findings(say))
