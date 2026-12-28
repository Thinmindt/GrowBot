"""The acceptance tests of growbot-66: python -m sprout.shape_check

The kit's own check, with a built body in body/ and without it, is run by hand, not from here.
"""
import contextlib
import copy
import io
import json
import os
import sys
import tempfile
import xml.etree.ElementTree as ET

import mujoco
import numpy as np

from . import kit, shape
from .kit import ROOT, env

sys.path.append(os.path.join(ROOT, 'train', 'tools'))
import gb  # noqa: E402
import model_equal  # noqa: E402

STOCK_NUMBERS = os.path.join(ROOT, 'sprout', 'numbers', 'kit-stock.json')

# Off centre on all three axes, with three different products of inertia on the shell. More turning resistance
# about x than about y makes eigh return a mirrored set of axes.
CASE = {
    'units': 'g, mm, g*mm^2',
    'axes': '+x camera end, +y the robot\'s right, +z out of the screen; zero as in body/stock/body.xml',
    'phone_g': 230,
    'battery_mm': [-48, 0, -7],
    'backplate_mm': [0, 0, 10.3],
    'parts': [
        {'name': 'shell', 'weight_g': 60, 'balance_mm': [12, -6, 4],
         'inertia_gmm2': [130000, 30000, 150000, 2000, -3000, 1000],
         'hull_mm': [[x, y, z] for x in (-85, 85) for y in (-39, 39) for z in (-18, 9)]},
        {'name': 'board', 'weight_g': 45, 'balance_mm': [40, 9, -8],
         'inertia_gmm2': [5000, 6000, 9000, 0, 0, 0], 'hull_mm': []}]}


def write(folder, numbers, name='made-up'):
    path = os.path.join(folder, name + '.json')
    with open(path, 'w', encoding='utf-8') as f:
        json.dump(numbers, f)
    return path


def built(tmp, numbers, name='made-up'):
    """Build numbers in a fresh folder that stands in for body/."""
    top = tempfile.mkdtemp(dir=tmp)
    return shape.build(write(tmp, numbers, name), tempfile.mkdtemp(dir=top))


def model(folder):
    return mujoco.MjModel.from_xml_string(env.load_body(folder)['xml'])


def c1(tmp):
    folder = shape.build(STOCK_NUMBERS, tempfile.mkdtemp(dir=tmp))
    checked, bad = model_equal.compare_models(model(gb.STOCK_DIR), model(folder))
    print('  compare_models: %d fields checked, differing: %s' % (checked, bad))
    assert not bad


def attributes(folder):
    """{(tag, name, attribute): value} of a body.xml."""
    root = ET.parse(os.path.join(folder, 'body.xml')).getroot()
    return {(e.tag, e.get('name'), k): v for e in root.iter() for k, v in e.attrib.items()}


def c2(tmp):
    box = {('geom', 'electronics', a) for a in ('mass', 'pos', 'size', 'quat')}
    changes = (
        ('phone weight', lambda n: n.update(phone_g=231), {('geom', 'phone', 'mass')}),
        ('battery place', lambda n: n['battery_mm'].__setitem__(1, 1), {('geom', 'batteries', 'pos')}),
        ('backplate place', lambda n: n['backplate_mm'].__setitem__(2, 11), {('geom', 'backplate', 'pos')}),
        ('one hull point', lambda n: n['parts'][0]['hull_mm'][0].__setitem__(0, -86), {('mesh', 'tray_hull', 'vertex')}),
        ('one part\'s weight', lambda n: n['parts'][1].update(weight_g=46), box))
    base = attributes(built(tmp, CASE))
    for label, change, want in changes:
        numbers = copy.deepcopy(CASE)
        change(numbers)
        other = attributes(built(tmp, numbers))
        got = {k for k in set(base) | set(other) if base.get(k) != other.get(k)}
        print('  %s changed: %s' % (label, ', '.join(sorted('%s %s' % k[1:] for k in got))))
        assert got == want, label


def hand_sum():
    """Weight (g), balance point (mm) and inertia tensor (g mm^2) of everything on the made-up case's base body."""
    def box(m, pos, half):
        a, b, c = half
        return m, pos, [m / 3 * (b * b + c * c), m / 3 * (a * a + c * c), m / 3 * (a * a + b * b), 0, 0, 0]
    pieces = [(p['weight_g'], p['balance_mm'], p['inertia_gmm2']) for p in CASE['parts']]
    pieces += [box(230, (0, 0, 15.5), (80, 37, 4)), box(97.5, (-48, 0, -7), (29, 31, 7.5)),
               box(13.4, (0, -28, -1.4), (11.4, 11.4, 6.1)), box(13.4, (0, 28, -1.4), (11.4, 11.4, 6.1))]
    mass = sum(m for m, _, _ in pieces)
    X, Y, Z = (sum(m * p[k] for m, p, _ in pieces) / mass for k in range(3))
    xx = yy = zz = xy = xz = yz = 0.0
    for m, p, (ixx, iyy, izz, ixy, ixz, iyz) in pieces:
        x, y, z = p[0] - X, p[1] - Y, p[2] - Z
        xx, yy, zz = xx + ixx + m * (y * y + z * z), yy + iyy + m * (x * x + z * z), zz + izz + m * (x * x + y * y)
        xy, xz, yz = xy + ixy - m * x * y, xz + ixz - m * x * z, yz + iyz - m * y * z
    return mass, np.array([X, Y, Z]), np.array([[xx, xy, xz], [xy, yy, yz], [xz, yz, zz]])


def c3(tmp):
    m = model(built(tmp, CASE))
    i = m.body('base_body').id
    R = np.zeros(9)
    mujoco.mju_quat2Mat(R, m.body_iquat[i])
    R = R.reshape(3, 3)
    mass, com, tensor = hand_sum()
    got = 1e9 * R @ np.diag(m.body_inertia[i]) @ R.T
    off = (abs(1000 * m.body_mass[i] - mass), np.abs(1000 * m.body_ipos[i] - com).max(),
           np.abs(got - tensor).max() / tensor.diagonal().min())
    print('  base body %.2f g at %s mm; off by %.2g g, %.2g mm, %.2g%% of the smallest turning resistance'
          % (mass, np.round(com, 2), off[0], off[1], 100 * off[2]))
    assert off[0] <= 0.01 and off[1] <= 0.01 and off[2] <= 0.001


def c4(tmp):
    folder = built(tmp, CASE)
    assert env.selftest(folder, verbose=False), 'the kit self-test failed'
    assert env.load_body(folder)['json']['name'] == 'made-up'     # the kit's output and walk files use it


def reason(action):
    try:
        action()
    except (ValueError, SystemExit) as e:
        return str(e)
    raise AssertionError('not refused')


def build_command(path):
    argv, sys.argv = sys.argv, ['shape', 'build', path]
    try:
        shape.main()
    finally:
        sys.argv = argv


def c5(tmp):
    def refused_build(change, word):
        numbers = copy.deepcopy(CASE)
        change(numbers)
        before = os.listdir(gb.BODY_DIR)
        got = reason(lambda: build_command(write(tmp, numbers, 'refused')))
        print('  %s' % got)
        assert got.startswith('refused: ') and word in got and os.listdir(gb.BODY_DIR) == before, word

    def refused_folder(change, word):
        folder = built(tmp, CASE)
        path = os.path.join(folder, 'body.xml')
        tree = ET.parse(path)
        change(tree.getroot())
        tree.write(path)
        gb.stamp_body(folder)
        got = reason(lambda: shape.gate(folder))
        print('  refused: %s' % got)
        assert word in got, word

    def add_geom(body, name):
        def change(root):
            ET.SubElement(root.find('.//body[@name="%s"]' % body), 'geom', name=name, type='box',
                          size='0.01 0.01 0.01', mass='0.01')
        return change

    refused_build(lambda n: n['battery_mm'].__setitem__(0, 40), 'batteries')
    refused_build(lambda n: n['parts'][1].pop('weight_g'), 'weight_g')
    refused_build(lambda n: n['parts'][1].update(inertia_gmm2=[1, 1, 10**9, 0, 0, 0]), 'no real box')
    refused_folder(add_geom('leg_left', 'toe'), 'stock structure')
    refused_folder(add_geom('base_body', 'extra'), 'stock structure')
    refused_folder(lambda root: ET.SubElement(root.find('.//body[@name="base_body"]'), 'inertial', pos='0 0 0',
                                              mass='0.5', diaginertia='0.001 0.001 0.001'), '<inertial>')


def c6(tmp):
    bodies = tempfile.mkdtemp(dir=tmp)
    seen, gate = [], shape.gate

    def spy(folder):
        seen.append((folder, os.listdir(bodies)))
        gate(folder)
    shape.gate = spy
    try:
        folder = shape.build(write(tmp, CASE), bodies)
    finally:
        shape.gate = gate
    (aside, during), = seen
    print('  checked in %s while body/ held %s; then moved to %s' % (aside, during, folder))
    assert not aside.startswith(bodies) and during == [] and os.listdir(bodies) == ['made-up']


def scored(tmp, path, **kw):
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        result = shape.score(path, **kw)
    return result, out.getvalue()


SMALL = dict(pick=shape.PICK[:2], report=shape.REPORT[:4], grid=((0.8, 1.0), (1.0,), (1.0,)))


def c7(tmp):
    r, _ = scored(tmp, STOCK_NUMBERS, **SMALL)
    print('  stock numbers, stock rhythm: %s' % [round(x['forward_cm'], 3) for x in r['built']])
    assert r['built'] == r['stock'] and r['picked'] == r['stock_picked']

    calls, rows = [], shape.rows
    stock_hz = env.load_body(gb.STOCK_DIR)['seeds']['forward']['hz']

    def made_up_rows(body, rhythm, seeds):     # slower than stock goes furthest but falls; faster beats stock's
        calls.append((rhythm['hz'], list(seeds)))
        falls, hz = rhythm['hz'] < stock_hz, rhythm['hz']
        cm = 50.0 if falls else 30.0 if hz > stock_hz else 10.0
        return [dict(seed=s, forward_cm=cm, lateral_cm=0.0, yaw_deg=0.0, fell=falls) for s in seeds]
    shape.rows = made_up_rows
    try:
        r, out = scored(tmp, write(tmp, CASE), **dict(SMALL, grid=((0.8, 1.0, 1.2), (1.0,), (1.0,))))
    finally:
        shape.rows = rows
    pick, report = list(SMALL['pick']), list(SMALL['report'])
    tried = [hz for hz, seeds in calls if seeds == pick]
    print('  %d rhythms tried on seeds %s; %s' % (len(tried), pick, out.strip().splitlines()[-1]))
    assert len(tried) == 6 and not set(shape.PICK) & set(shape.REPORT)     # 3 rhythms for each of 2 bodies
    for key, cm in (('stock', 10.0), ('built', 10.0), ('stock_picked', 30.0), ('picked', 30.0)):
        assert [(x['seed'], x['forward_cm']) for x in r[key]] == [(s, cm) for s in report], key
    assert 'range +30.0 to +30.0' in out


def c8(tmp):
    _, out = scored(tmp, write(tmp, CASE), **SMALL)
    scores = [line for line in out.splitlines() if 'cm/10 s' in line]
    print('  ' + '\n  '.join(out.splitlines()))
    assert len(scores) == 4 and all('modeled' in s and 'made-up.json' in s for s in scores)
    assert 'estimate' in out


def c9(tmp):
    assert {'train/gb.py', 'train/tools/model_equal.py'} <= set(kit.PINS)


TESTS = {1: c1, 2: c2, 3: c3, 4: c4, 5: c5, 6: c6, 7: c7, 8: c8, 9: c9}


def main():
    failed = []
    with tempfile.TemporaryDirectory(prefix='shape-check-') as tmp:
        for n, test in TESTS.items():
            print('criterion %d' % n, flush=True)
            try:
                test(tmp)
                print('criterion %d PASS' % n, flush=True)
            except Exception as e:   # a crash is a failed test
                failed.append(n)
                print('criterion %d FAIL: %s: %s' % (n, type(e).__name__, e), flush=True)
    print('all PASS' if not failed else 'FAILED: %s' % failed)
    sys.exit(1 if failed else 0)


if __name__ == '__main__':
    main()
