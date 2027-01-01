# Is a part ready to print?

    python -B -m sprout.parts.check LIST.json NAME... --out DIR

Run from the repository's root on Linux (it uses a timer that native Windows lacks), in a Python with CadQuery and
NumPy. Each `NAME` is a part to be printed. The answer is printed and written to `DIR/LIST.answer.txt`; any answer
already there is removed when the run starts. It is saved as `LIST.answer.txt.part` and then renamed, so a save that
fails leaves no new or half-written answer. A mistyped option stops the command before anything is removed, so the old
answer and STLs stay: they are the older run's. The check reads the list and the files it names, and writes only in `DIR`.
It never runs a model. Open only STEP files you or someone you trust made.

| Answer | Exit |
|---|---|
| `ready to print` | 0 |
| `don't print`, with each `no:` | 1 |
| `not checked`, with each `could not check:` | 2 |
| `not checked`, because the check crashed or failed, or the answer couldn't be saved | 3 |

A `no:` wins over anything that could not be checked, a timeout, a crash or a failed save included: what was found
before then stays in the answer. It gives up after 300 seconds (`--limit`).

One exception: a fault outside all of the above prints only `not checked: the check crashed` and what was not looked at,
exit 3, with no reason, no answer and no STL.

## The STL

Export only the STEP. The check makes each named part's STL from the solid it checked, as `DIR/LIST.print/NAME.stl`, and
the answer gives its path and sha256: print that file. A run first removes the STLs already in `DIR/LIST.print/`, and
leaves new ones there only on `ready to print`. A run that is stopped can leave a `NAME.stl.part`, or, stopped while it
saves, an STL with no answer; the next run removes both.

## What it asks

1. The STEP file holds exactly the solids on the list, and no surface outside them.
2. The STL it makes of each named part is watertight and matches its solid: volume within 0.1%, outer size and balance
   point within 0.1 mm.
3. Every listed size of a named part is within 0.1 mm.
4. Each named part fits its mating part: they share no more than 0.01 mm3, and each listed gap is within 0.01 mm.
5. Each named part fits the printer as laid out, not turned (Bambu P1S, 256 x 256 x 256).

It does not look at wall thickness, overhangs or strength.

## The list

A JSON file, beside the files it names. Sizes are in mm, points in the file's own coordinates. A list with the same
entry twice is not checked, and neither is one that names an `stl`. A named part's name can't hold a slash.

```json
{
  "step": "parts.step",
  "parts": {
    "block": {
      "holds": [40, 0, 3],
      "overall": [21.4, 13.4, 24],
      "slices": [{"z": 15, "size": [21.4, 13.4]}],
      "fits": {
        "file": "parts.step",
        "sha256": "<the mating file's sha256>",
        "holds": [0, 5, 3],
        "turn": [180, 0, 0],
        "move": [40, 0, 44],
        "gaps": [{"gap": 0.2, "faces": [[47.7, 0, 16.5], [7.5, 0, 27]]}]
      }
    },
    "bar": {
      "holds": [0, 5, 3],
      "overall": [21, 13, 35],
      "holes": [{"axis": "y", "center": [0, 0, 10], "diameter": 3}],
      "fits": "none"
    }
  }
}
```

- `parts` names every solid the STEP file should hold. `holds` is a point in that solid's material, which is how the
  solid is found. A part that is not to be printed needs nothing else.
- A named part needs at least one of `overall`, `slices` (the outer x and y size at height `z`) and `holes` (a round
  hole along `x`, `y` or `z`; `center` is where its size is taken).
- `fits` is `"none"`, or the mating part: its STEP file, that file's sha256, a point its solid holds, and how it sits
  against this part (`turn`, degrees about x, then y, then z through the origin; then `move`; either may be left out).
  Each gap gives a point on a face of this part and a point on the facing face of the mating part, in the mating part's
  own coordinates.

## Tests

    python -B -m unittest discover sprout/parts
