"""Refuse a Fusion script that holds anything not on the list.

  python -B -m sprout.fusion.check SCRIPT.py    (from the repository's root)

Prints the file's sha256, then `passes`, or each reason it is refused. Only exit code 0 means it passed. The script
is read as text and never run or imported. Passing says it holds nothing off the list, not that it draws the right
thing.

The lists below are the whole of what a script may hold. A name that isn't there needs a change to this file, in a
pull request of its own.
"""
import argparse
import ast
import builtins
import hashlib
import sys
from pathlib import Path

# The kinds of statement and expression, by the names Python's `ast` gives them.
KINDS = (ast.Module, ast.Import, ast.alias, ast.FunctionDef, ast.arguments, ast.arg, ast.Return, ast.Assign, ast.For,
         ast.If, ast.IfExp, ast.Expr, ast.Call, ast.Attribute, ast.Name, ast.Constant, ast.Load, ast.Store, ast.BinOp,
         ast.Add, ast.Sub, ast.Compare, ast.Gt, ast.NotEq, ast.NotIn, ast.BoolOp, ast.Or, ast.UnaryOp, ast.Not,
         ast.USub, ast.Tuple, ast.List, ast.GeneratorExp, ast.comprehension)
IMPORTS = {"adsk.core", "adsk.fusion", "math"}
# Names a script may use without making them itself.
NAMES = {"adsk", "abs", "any", "zip"}
# Everything a script may write after a dot: Fusion's calls, objects and values, and str's `join`.
# Fusion's names, here and in SETTABLE, were checked against Fusion 2707.1.38's definition files, not run in it.
# Before adding one, read in those files what it reaches.
ATTRIBUTES = set("""
    core fusion Application get userInterface messageBox version documents add DocumentTypes
    FusionDesignDocumentType products itemByProductType Design cast designType designIntent userParameters
    itemByName expression ValueInput createByString rootComponent name

    sketches xYConstructionPlane xZConstructionPlane geometry normal originPoint modelToSketchSpace profiles item
    Point3D create sketchCurves sketchLines addByTwoPoints addTwoPointRectangle startSketchPoint endSketchPoint
    sketchCircles addByCenterRadius centerSketchPoint geometricConstraints addHorizontal addVertical
    addVerticalPoints sketchDimensions addDistanceDimension addDiameterDimension parameter
    DimensionOrientations HorizontalDimensionOrientation VerticalDimensionOrientation

    features extrudeFeatures createInput setOneSideExtent setSymmetricExtent participantBodies
    DistanceExtentDefinition ExtentDirections PositiveExtentDirection NegativeExtentDirection
    FeatureOperations NewBodyFeatureOperation JoinFeatureOperation CutFeatureOperation
    chamferFeatures createInput2 chamferEdgeSets addEqualDistanceChamferEdgeSet ObjectCollection

    bRepBodies count bodies faces boundingBox minPoint loops isOuter edges
    getPhysicalProperties CalculationAccuracy VeryHighCalculationAccuracy volume centerOfMass x y z
    join
""".split())
# The only ones it may set. The rest, `designType` among them, may only be read.
SETTABLE = {"expression", "name", "participantBodies"}


def made_name(node):
    """The name this node makes the script's own, if it makes one."""
    if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store):
        return node.id
    if isinstance(node, ast.arg):
        return node.arg
    if isinstance(node, ast.FunctionDef):
        return node.name
    return None


def reasons(tree):
    """Why the script is refused, each reason with its line. Empty if it passes."""
    nodes = list(ast.walk(tree))
    own = {made_name(node) for node in nodes}
    added_to = {id(node.value) for node in nodes if isinstance(node, ast.Attribute) and node.attr == "add"}
    read_from = {id(node.value) for node in nodes if isinstance(node, ast.Attribute) and isinstance(node.ctx, ast.Load)}
    adsk = {id(node) for node in nodes if isinstance(node, ast.Name) and node.id == "adsk"}
    # Whatever it follows, so that a second path to a module, such as `adsk.fusion.core`, is one too.
    modules = {id(node) for node in nodes if isinstance(node, ast.Attribute) and node.attr in ("core", "fusion")}
    classes = {id(node) for node in nodes if isinstance(node, ast.Attribute) and id(node.value) in modules}
    found = []
    for statement in tree.body:  # these run as soon as Fusion loads the file
        if not (isinstance(statement, ast.Import)
                or isinstance(statement, ast.FunctionDef) and statement.name == "run"):
            found.append(f"line {statement.lineno}: only imports and `def run` may be outside run()")
    for node in nodes:
        def refuse(reason):  # operators and the like have no line of their own
            found.append(f"line {node.lineno}: {reason}" if hasattr(node, "lineno") else reason)

        if not isinstance(node, KINDS):
            refuse(f"`{type(node).__name__}` isn't on the list")
        name = made_name(node)
        # Made in one function, a built-in's name or `__builtins__` would pass as the script's own in another.
        if name and (name.startswith("_") or hasattr(builtins, name)):
            refuse(f"`{name}` can't be a script's own name")
        if isinstance(node, ast.Name) and node.id not in own | NAMES:
            refuse(f"`{node.id}` isn't on the list")
        if isinstance(node, ast.Import):
            for alias in node.names:
                written = alias.name + (f" as {alias.asname}" if alias.asname else "")
                if written not in IMPORTS:  # `as` would make a name the rules above never see
                    refuse(f"`import {written}` isn't on the list")
        if isinstance(node, ast.FunctionDef):  # defaults, annotations and decorators run when the `def` does
            plain = ast.arguments(posonlyargs=[], args=[ast.arg(arg=each.arg) for each in node.args.args],
                                  kwonlyargs=[], kw_defaults=[], defaults=[])
            if node.decorator_list or node.returns or ast.dump(node.args) != ast.dump(plain):
                refuse(f"`def {node.name}` may have only plain argument names: no defaults, annotations or decorators")
        # Set on, or kept and then set on, a class could make `name` mean `designType`.
        if id(node) in adsk | modules | classes and id(node) not in read_from:
            refuse("`adsk`, its modules and their classes only to read a name from")
        if isinstance(node, ast.Attribute):
            if node.attr not in ATTRIBUTES:
                refuse(f"`.{node.attr}` isn't on the list")
            if isinstance(node.ctx, ast.Store) and node.attr not in SETTABLE:
                refuse(f"setting `.{node.attr}` isn't on the list")
            # `documents` also holds the designs already open.
            if node.attr == "documents" and id(node) not in added_to:
                refuse("`documents` only as `documents.add`")
            if node.attr == "item" and not (isinstance(node.value, ast.Attribute) and node.value.attr == "profiles"):
                refuse("`item` only on `profiles`")
    return found


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("script", type=Path)
    path = parser.parse_args().script
    source = path.read_bytes()
    print(f"sha256 {hashlib.sha256(source).hexdigest()}  {path}")
    tree = ast.parse(source)  # a file Python can't parse ends here, with exit code 1
    found = reasons(tree)
    # A coding line can make Python run what looks like a comment, so both readings must be the same code.
    if ast.dump(ast.parse(source.decode("utf-8-sig"))) != ast.dump(tree):
        found.append("the file reads differently with its coding line than as plain UTF-8")
    for reason in found:
        print(reason)
    print("refused" if found else "passes")
    return 1 if found else 0


if __name__ == "__main__":
    sys.exit(main())
