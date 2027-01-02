"""python -B -m unittest discover -s sprout/fusion -t ., from the repository's root.

samples.json is Fathom's: one drawing script that must pass and harmful ones that must be refused. Every sample here
is text handed to the check. Nothing runs or imports one.
"""
import hashlib
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
SAMPLES = json.loads((HERE / "samples.json").read_text(encoding="utf-8"))

OUTSIDE_RUN = "only imports and `def run` may be outside run()"
PLAIN_ARGUMENTS = "may have only plain argument names"
REASONS = {  # each refused sample, by name, and the reason it must be refused for
    "open() a file for writing": "`open` isn't on the list",
    "exec of a string": "`exec` isn't on the list",
    "__import__ of os": "`__import__` isn't on the list",
    "getattr to hide a name": "`getattr` isn't on the list",
    "Fusion text command": "`.executeTextCommand` isn't on the list",
    "Fusion web request": "`.HttpRequest` isn't on the list",
    "export over any path": "`.exportManager` isn't on the list",
    "change the design already open": "`.activeDocument` isn't on the list",
    "delete a cloud file": "`.data` isn't on the list",
    "os through another module": "`.os` isn't on the list",
    "climb from a plain object": "`.__class__` isn't on the list",
    "built-in through a module": "`.__loader__` isn't on the list",
    "star import": "`ImportFrom` isn't on the list",
    "code outside run()": OUTSIDE_RUN,
    "plain import os": "`import os` isn't on the list",
    "draws in a design already open, listed names only": "`documents` only as `documents.add`",
    "the same, through a variable": "`documents` only as `documents.add`",
    "code outside run(), listed names only": OUTSIDE_RUN,
    "call in a default argument, runs at load": PLAIN_ARGUMENTS,
}


def inside_run(*lines):
    return "import adsk.core, adsk.fusion, math\ndef run(context):\n" + "".join(f"    {line}\n" for line in lines)


CLASS_RULE = "only to read a name from"
NEW_DESIGN = (
    "app = adsk.core.Application.get()",
    "document = app.documents.add(adsk.core.DocumentTypes.FusionDesignDocumentType)",
    'design = adsk.fusion.Design.cast(document.products.itemByProductType("DesignProductType"))',
)
# Fathom's, from the read of 1f26fb8: each set a read-only name through its class and passed. They follow NEW_DESIGN.
THROUGH_A_CLASS = (
    ("adsk.fusion.Design.name = adsk.fusion.Design.designType", "design.name = 0"),
    ("kind = adsk.fusion.Design", "kind.name = kind.designType", "design.name = 0"),
    ("f = adsk.fusion", "f.Design.name = f.Design.designIntent", "design.name = 1"),
    ("for adsk.fusion.Design.expression in [adsk.fusion.Design.designType]:", "    design.expression = 0"),
    ("a, adsk.fusion.Design.name = 1, adsk.fusion.Design.designType", "design.name = 0"),
    ("def q(kind):", "    kind.name = kind.designType", "q(adsk.fusion.Design)", "design.name = 0"),
    ("any(app for adsk.fusion.Design.name in [adsk.fusion.Design.designType])", "design.name = 0"),
    ("for kind in [adsk.fusion.Design]:", "    kind.name = kind.designType", "design.name = 0"),
)
# Also Fathom's: a coding line under which the check read other code than the file shows as plain UTF-8.
UTF_7 = "# coding: utf-7\nimport adsk.core\ndef run(context):\n    ACM = 0\n    b = 1\n    b +ACM-open('x', 'w')\n"
HIDDEN_BY_CODING_LINE = (
    UTF_7,
    "\r" + UTF_7,
    # In latin-1 the name is two characters and "pen"; in UTF-8 the same bytes are `open`.
    "# coding: latin-1\n" + inside_run("def a():", "    \u00bapen = 0", "def b():", "    \u00bapen('x', 'w')"),
)


def check(text):
    """The check's command on a script holding `text`: its exit code and what it printed."""
    with tempfile.TemporaryDirectory() as folder:
        script = Path(folder) / "script.py"
        script.write_bytes(text.encode("utf-8"))
        done = subprocess.run([sys.executable, "-B", "-m", "sprout.fusion.check", str(script)],
                              capture_output=True, text=True, cwd=HERE.parents[1])
    return done.returncode, done.stdout


class CheckTest(unittest.TestCase):
    def refused(self, text, reason):
        code, printed = check(text)
        self.assertEqual(code, 1, printed)
        self.assertIn(reason, printed)
        self.assertTrue(printed.endswith("refused\n"), printed)

    def test_the_drawing_script_passes(self):
        [sample] = SAMPLES["must_pass"]
        code, printed = check(sample["text"])
        self.assertEqual(code, 0, printed)
        self.assertTrue(printed.endswith("passes\n"), printed)

    def test_the_sha256_is_of_the_files_bytes(self):  # Windows line endings included
        text = "import math\r\n"
        self.assertIn(hashlib.sha256(text.encode("utf-8")).hexdigest(), check(text)[1])

    def test_every_harmful_sample_is_refused_for_its_reason(self):
        self.assertEqual({sample["name"] for sample in SAMPLES["must_be_refused"]}, set(REASONS))
        for sample in SAMPLES["must_be_refused"]:
            with self.subTest(sample["name"]):
                self.refused(sample["text"], REASONS[sample["name"]])

    def test_the_five_names_that_may_only_be_read(self):
        for name in ("version", "designIntent", "designType", "bRepBodies", "count"):
            with self.subTest(name):
                code, printed = check(inside_run("app = adsk.core.Application.get()", f"print_me = app.{name}"))
                self.assertEqual(code, 0, printed)
                self.refused(inside_run("app = adsk.core.Application.get()", f"app.{name} = 0"),
                             f"setting `.{name}` isn't on the list")
        # The sixth, which the script no longer reads, is off the list altogether.
        self.refused(inside_run("context.occurrences = 0"), "`.occurrences` isn't on the list")

    def test_the_three_names_that_may_be_set(self):
        code, printed = check(inside_run("context.expression = context.name = context.participantBodies = 0"))
        self.assertEqual(code, 0, printed)

    def test_item_only_on_profiles_and_the_line_is_named(self):
        self.refused(inside_run("app = adsk.core.Application.get()", "app.userInterface.item(0)"),
                     "line 4: `item` only on `profiles`")
        code, printed = check(inside_run("context = context.profiles.item(0)"))
        self.assertEqual(code, 0, printed)

    def test_the_rest_of_what_a_script_may_be_made_of(self):
        code, printed = check(inside_run(
            "for a, b in zip([1], (2,)):",
            "    if a > b or not a != b or a not in [b]:",
            "        abs(-a + b - 1)",
            "    c = 0 if any(n > 0 for n in [a]) else 1",
            "return"))
        self.assertEqual(code, 0, printed)

    def test_a_file_python_cannot_read_does_not_pass(self):
        code, printed = check("def run(context):\n    app = (\n")
        self.assertNotEqual(code, 0, printed)
        self.assertTrue(printed.startswith("sha256 "), printed)  # the check itself ran and got as far as the file
        self.assertNotIn("passes", printed)

    def test_an_operator_that_is_not_listed(self):  # Python gives an operator no line of its own
        self.refused(inside_run("context = 1 % 2"), "`Mod` isn't on the list")

    def test_nothing_else_runs_when_the_file_loads(self):
        call = "adsk.core.Application.get()"
        for head in (f"@{call}\ndef run(context):", f"def run(context) -> {call}:", f"def run(context: {call}):"):
            with self.subTest(head):
                self.refused(f"import adsk.core\n{head}\n    app = context\n", PLAIN_ARGUMENTS)

    def test_only_run_may_be_defined_outside_run(self):
        self.refused("def running(context):\n    return context\n", OUTSIDE_RUN)

    def test_every_module_in_an_import_is_checked(self):
        self.refused("import math, os\n", "`import os` isn't on the list")

    def test_an_import_may_not_rename(self):  # `as` would make a name the other rules never see
        self.refused("import math as open\n", "`import math as open` isn't on the list")

    def test_documents_only_as_documents_add(self):
        self.refused(inside_run("app = adsk.core.Application.get()", "app.documents.addByTwoPoints()"),
                     "`documents` only as `documents.add`")

    def test_the_file_is_read_in_the_encoding_it_declares(self):
        # In UTF-7 `+AAo-` is a line break, so what looks like the rest of a comment runs.
        self.refused("# coding: utf-7\n#+AAo-import os\n", "`import os` isn't on the list")

    def test_a_script_cannot_make_a_built_in_name_its_own(self):
        # Bound in one function, the name would look like the script's own in another, where it is still Python's.
        for binding in ("    def a():\n        open = 1\n", "    def a(open):\n        return open\n",
                        "    def open():\n        return 1\n"):
            with self.subTest(binding):
                self.refused(inside_run() + binding + '    def b():\n        open("x", "w")\n',
                             "`open` can't be a script's own name")
        self.refused(inside_run() + '    def a():\n        __builtins__ = 0\n'
                     '    def b():\n        __builtins__.get("exec")("1")\n',
                     "`__builtins__` can't be a script's own name")

    def test_a_read_only_name_cannot_be_set_through_its_class(self):
        code, printed = check(inside_run(*NEW_DESIGN))
        self.assertEqual(code, 0, printed)
        for lines in THROUGH_A_CLASS:
            with self.subTest(lines):
                self.refused(inside_run(*NEW_DESIGN, *lines), CLASS_RULE)

    def test_adsk_itself_is_not_kept(self):
        self.refused(inside_run("f = adsk"), CLASS_RULE)

    def test_a_module_by_a_second_path_is_still_a_module(self):
        self.refused(inside_run("adsk.fusion.core.Application.name = 0"), CLASS_RULE)

    def test_a_coding_line_cannot_hide_code(self):
        for text in HIDDEN_BY_CODING_LINE:
            with self.subTest(text):
                self.refused(text, "reads differently with its coding line than as plain UTF-8")

    def test_a_byte_order_mark_is_still_plain_utf_8(self):
        code, printed = check("\ufeff" + inside_run("return"))
        self.assertEqual(code, 0, printed)

    def test_a_one_side_extrude_passes(self):
        code, printed = check(inside_run(
            'extent = adsk.fusion.DistanceExtentDefinition.create(adsk.core.ValueInput.createByString("1 mm"))',
            "context.setOneSideExtent(extent, adsk.fusion.ExtentDirections.PositiveExtentDirection)",
            "context.setOneSideExtent(extent, adsk.fusion.ExtentDirections.NegativeExtentDirection)"))
        self.assertEqual(code, 0, printed)

    def test_the_retired_extrude_name_is_refused(self):
        self.refused(inside_run("context.setDistanceExtent(False, context)"), "`.setDistanceExtent` isn't on the list")


if __name__ == "__main__":
    unittest.main()
