"""The only door to Brit's kit: every kit file used is checked by hash before any of its code is imported.

train/env.py and train/canon.py are Brit's, under PolyForm Noncommercial 1.0.0 (LICENSE at the repo root).
"""
import hashlib
import os
import sys

import mujoco
import numpy

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# The kit's own pins (train/requirements.txt).
VERSIONS = {'mujoco': '4.0.1', 'numpy': '2.0.2'}

# sha256 of every kit file imported, converted or compared against (kit at f4c8635, CRLF read as LF).
PINS = {
    'train/env.py':
        '5d33987acb72dec418aeb9b483e546db74ae6da19415c74f4268456b685c4bfb',
    'train/gb.py':
        'c1e3a40c23ccec3c3fb3b5b49ab23a0c971f1e5471c31144c6e9ff2b1bbce1f9',
    'train/tools/model_equal.py':
        '1f379b1639fde4288ab4dc37301db0aa05774eda345d4e0b21a9fb383e8d7a72',
    'train/canon.py':
        'e1c39cff0be9449a1b1b66f2366d9f25395e7246ffc745097518fe2ecae3a67b',
    'body/stock/body.json':
        '8e233b2ce83f0c23d837e2e6e304a90cdce485d67b84c6124acb0b918e5b8d37',
    'body/stock/body.xml':
        'be78eac1774075c30558dcb611b18fc1be57bb14624046cd43de871b4e53dd82',
    'body/stock/seeds.json':
        '28070ea188dd454de723de739d093ad4c7675a0b5b4924486089a7df484aee63',
    'policies/forward.json':
        '1ad9c42e06a064f1169b4a779c7d94e24ace4adbc64d73da68740dc1e27d5685',
}


def file_hash(path):
    with open(path, 'rb') as f:
        return hashlib.sha256(f.read().replace(b'\r\n', b'\n')).hexdigest()


def check(root=ROOT, versions=None):
    """Raise, naming the file or package, if anything differs from the pins."""
    have = versions or {'mujoco': mujoco.__version__, 'numpy': numpy.__version__}
    for name, want in VERSIONS.items():
        if have[name] != want:
            raise RuntimeError('%s is %s, pinned %s' % (name, have[name], want))
    for rel, want in PINS.items():
        path = os.path.join(root, rel)
        if not os.path.isfile(path):
            raise RuntimeError('kit file %s is missing' % rel)
        got = file_hash(path)
        if got != want:
            raise RuntimeError('kit file %s changed: sha256 %s, pinned %s' % (rel, got[:8], want[:8]))


check()
sys.path.insert(0, os.path.join(ROOT, 'train'))
import canon  # noqa: E402
import env    # noqa: E402
