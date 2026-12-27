"""The acceptance tests of growbot-60.

  python -m sprout.check [--seeds N] [--jobs N] [--only 1,7]

Criterion 6 (gb.py check gives the same results, the kit's folders unchanged) is run by hand, not from here.
A run with fewer seeds or criteria says so in its last line.
"""
import argparse
import collections
import copy
import hashlib
import json
import math
import multiprocessing
import os
import shutil
import subprocess
import sys
import tempfile
import time

import mujoco
import numpy as np

from . import convert, files, kit, replay, rules
from .kit import ROOT, canon, env
from .sim import Sim

# (name, walk file, the kit's task, the kit's network runs)
CASES = (('stock walk', 'walk-stock-forward', 'walk_fwd', True),
         ('rhythm alone', 'walk-stock-rhythm', 'walk_fwd', False),
         ('right turn', 'walk-stock-spin-right', 'spin_cw', False),
         ('left turn', 'walk-stock-spin-left', 'spin_ccw', False))
FOLLOW_LIMIT_DEG = 2.0      # criterion 3: mean distance from the delivered command, after the fade
SEEDS = 100
TRIMS = ((5, -7), (-12, 10))  # left, right


# ---------------------------------------------------------------- broken copies

class LateSim(Sim):
    """Commands arrive one tick late."""
    def reset(self, seed):
        super().reset(seed)
        self.held = list(self.queue[-1])

    def _deliver(self, servos):
        late, self.held = self.held, servos
        return super()._deliver(late)


class DeafSim(Sim):
    """The network is ignored."""
    def _net(self, gyro, gravity):
        return [0.0] * len(self.walk.order)


class StillThirdSim(Sim):
    """The third joint is never commanded."""
    def _apply(self, q):
        held = float(self.d.ctrl[self.act[2]])
        super()._apply(q)
        self.d.ctrl[self.act[2]] = held


class PinnedThirdSim(Sim):
    """The third joint gets the same command whatever the walk says."""
    def _deliver(self, servos):
        return super()._deliver(servos[:2] + [self.body.joints[2]['neutral'] + 20])


class MuteThirdSim(Sim):
    """The network's third output is dropped."""
    def _net(self, gyro, gravity):
        return super()._net(gyro, gravity)[:2] + [0.0]


def held_at_middle(k):
    """Joint k stays at the middle of its rhythm and never swings."""
    class Held(Sim):
        def _targets(self, servos):
            q, j = super()._targets(servos), self.body.joints[k]
            q[k] = math.radians(self.walk.joints[j['id']]['middle'] * j['gain'])
            return q
    Held.__name__ = 'HeldAtMiddleSim(%d)' % k
    return Held


class HalfThirdSim(Sim):
    """The third joint, whose rhythm is centred on 0, goes half as far."""
    def _targets(self, servos):
        q = super()._targets(servos)
        q[2] *= 0.5
        return q


class NeverFallSim(Sim):
    """The kit's fall rule is missing."""
    def tick(self):
        row = super().tick()
        self.fell = False
        return row


class TrimBlindJointsSim(Sim):
    """The trims reach the servo numbers but are not taken off again at the joints."""
    def _targets(self, servos):
        return [j['sign'] * math.radians(s - j['neutral']) for j, s in zip(self.body.joints, servos)]


class StandSettleSim(Sim):
    """Settles in the body's stand whatever the start is."""
    def reset(self, seed):
        start, self.start = self.start, {j['id']: float(j['stand']) for j in self.body.joints}
        super().reset(seed)
        self.start = start


class ByPositionSim(Sim):
    """Takes the file's row order as the servo order and the model's actuator order."""
    def __init__(self, body, walk, **kw):
        body = copy.copy(body)
        body.joints = body.data['joints']
        body.names = [j['id'] for j in body.joints]
        super().__init__(body, walk, **kw)
        self.act = list(range(len(self.act)))


class SummedTip(rules.Tip):
    """Counts leaning ticks without needing them in a row."""
    def feed(self, ms, lean):
        before = self.count
        fired = super().feed(ms, lean)
        self.count = max(self.count, before)
        return fired


class NoLowTip(rules.Tip):
    def outside(self, lean):
        return any(v > self.bands[k][1] for k, v in zip(('z', 'y'), lean))


# ---------------------------------------------------------------- helpers

def load(folder, walk, **kw):
    body = files.load_body(os.path.join(folder, 'body.json'))
    return body, files.load_walk(os.path.join(folder, walk + '.json'), body, **kw)


def dump(path, data):
    with open(path, 'w', encoding='utf-8', newline='\n') as f:
        f.write(json.dumps(data))


def beside(folder, case, profile, seed, sim_class=Sim, trims=(0, 0)):
    """Run the kit's env and ours together. Returns (first difference or None, floor, rate, ticks, kit fell)."""
    name, walk_name, task, has_net = CASES[case]
    body, walk = load(folder, walk_name)
    theirs = env.GrowBotEnv(task, profile=profile, dr=True, config={'trims': list(trims)})
    policy = env.JsonPolicy(canon.load(os.path.join(ROOT, 'policies', 'forward.json'))) if has_net else None
    ours = sim_class(body, walk, profile=profile, mode='compare', trims=dict(zip(('left', 'right'), trims)))
    obs, _ = theirs.reset(seed=seed)
    ours.reset(seed)
    floor = theirs.params.get('surface_profile', 'original')
    rate = theirs.params['actual_hz']

    def differs():
        for what in ('qpos', 'qvel'):
            if not np.array_equal(getattr(theirs.d, what), getattr(ours.d, what)):
                return what
        return None

    n, diff, term = 0, differs(), False
    while diff is None:
        obs, _, term, trunc, info = theirs.step(policy(obs) if policy else np.zeros(2))
        row = ours.tick()
        n += 1
        if row['servo'] != info['servo']:
            diff = 'servo %s, kit %s' % (row['servo'], info['servo'])
        elif differs():
            diff = differs()
        elif (term or trunc) != ours.done():
            diff = 'end of episode'
        if term or trunc:
            break
    if diff:
        diff = '%s, %s, seed %d, tick %d: %s' % (name, profile, seed, n, diff)
    return diff, floor, rate, n, bool(term)


def _beside(args):
    return args, beside(*args)


def three_joint_files(folder):
    """A made-up body: the stock one with a paddle on a third joint at the top end."""
    good = os.path.join(folder, 'two')
    convert.convert(good)
    with open(os.path.join(good, 'body.xml'), encoding='utf-8') as f:
        xml = f.read()
    tail = ('<body name="leg_tail" pos="0.084 0 -0.0014">\n'
            '        <joint name="joint_tail" type="hinge" axis="0 1 0" limited="true" range="-90 90"/>\n'
            '        <geom name="paddle_tail" type="box" size="0.0105 0.0065 0.02" pos="0 0 -0.02" mass="0.004"/>\n'
            '      </body>\n    </body>\n  </worldbody>')
    xml = xml.replace('</body>\n  </worldbody>', tail)
    xml = xml.replace('</actuator>', '  <position name="servo_tail" joint="joint_tail"/>\n  </actuator>')
    with open(os.path.join(folder, 'body.xml'), 'w', encoding='utf-8', newline='\n') as f:
        f.write(xml)
    body = canon.load(os.path.join(good, 'body.json'))
    body['id'] = 'made-up-three-joint'
    with open(os.path.join(folder, 'body.xml'), 'rb') as f:
        body['model']['sha256'] = hashlib.sha256(f.read()).hexdigest()
    body['joints'].append({'id': 'tail', 'out': 2, 'sim_joint': 'joint_tail', 'neutral': 90, 'sign': 1,
                           'gain': 0.99, 'min': 0, 'max': 180, 'stand': 0})
    dump(os.path.join(folder, 'body.json'), body)
    rng = np.random.default_rng(3)
    wave = dict(wave='smooth', duty=0.5, correct=4)
    walk = {'format': 'sprout-walk/1', 'id': 'made-up', 'move': 'forward',
            'body': {'id': body['id'], 'sha256': canon.sha256_hex(body)}, 'strides_per_s': 1.2,
            'joints': {'left': dict(wave, middle=30, swing=12, offset=0),
                       'right': dict(wave, middle=30, swing=12, offset=0.5),
                       'tail': dict(wave, middle=0, swing=25, offset=0.25, wave='sine', correct=-4)},
            'network': {'ticks': 3, 'order': ['left', 'right', 'tail'],
                        'layers': [{'W': rng.normal(0, 0.3, (16, 33)).tolist(), 'b': [0.0] * 16},
                                   {'W': rng.normal(0, 0.3, (3, 16)).tolist(), 'b': [0.0] * 3}]},
            'tip': {'z': [15, 115], 'y': [35, 145]}}
    dump(os.path.join(folder, 'walk.json'), walk)


def follow(sim_class, body, walk, seed=1):
    """Each joint's mean degrees from the command the walk gives it, after the fade; the ticks run; and how
    far the run's network outputs are from the network run again on its readings."""
    sim = sim_class(body, walk, dr=False)
    sim.reset(seed)
    rows, reached = [], []
    while not sim.done():
        row = sim.tick()
        if 'stop' in row:
            break
        rows.append(row)
        reached.append([math.degrees(sim.d.qpos[adr]) for adr in sim.qadr])
    head = {'body': {'sha256': body.sha256}, 'walk': {'sha256': walk.sha256}, 'start': sim.start, 'trims': sim.trims}
    wanted = replay.servos(head, rows, body, walk)
    late = sim.act_delay + 1
    errors = {j['id']: float(np.mean([abs(reached[t][k] - j['sign'] * (wanted[t - late][k] - j['neutral']))
                                      for t in range(25, len(rows))]))
              for k, j in enumerate(body.joints)}
    off = max(abs(v - r['net'][n]) for out, r in zip(net_again(head, rows, body, walk), rows)
              for n, v in zip(walk.order, out))
    return errors, len(rows), off


def same_ticks(body_a, body_b, walk_a, walk_b, sim_class, profile, seed, class_a=None):
    """True if both runs give every named joint the same angle and servo number, and the same sim state."""
    a = (class_a or sim_class)(body_a, walk_a, profile=profile, mode='compare')
    b = sim_class(body_b, walk_b, profile=profile, mode='compare')
    a.reset(seed)
    b.reset(seed)
    while not a.done() and not b.done():
        x, y = a.tick(), b.tick()
        named = lambda s, r: {n: v for n, v in zip(s.body.names, r['servo'])}   # noqa: E731
        if (x['angle'] != y['angle'] or x['net'] != y['net'] or named(a, x) != named(b, y)
                or not np.array_equal(a.d.qpos, b.d.qpos) or not np.array_equal(a.d.qvel, b.d.qvel)):
            return False
    return a.done() == b.done()


# ---------------------------------------------------------------- the criteria

def c1(o):
    jobs = [(o.folder, c, p, s) for c in range(len(CASES)) for p in ('bench', 'train') for s in range(o.seeds)]
    floors, rates, bad, ticks, fallen = collections.Counter(), collections.Counter(), [], 0, []
    with multiprocessing.Pool(o.jobs) as pool:
        for (_, case, profile, seed), (diff, floor, rate, n, fell) in pool.imap_unordered(_beside, jobs, chunksize=4):
            if diff:
                bad.append(diff)
            ticks += n
            if fell:
                fallen.append((case, profile, seed))
            if profile == 'train':
                floors[floor] += 1
                rates[rate] += 1
        never = [(o.folder, c, p, s, NeverFallSim) for c, p, s in sorted(fallen)]
        passed_never = [args[1:4] for args, result in pool.map(_beside, never) if not result[0]]
        trimmed = [(o.folder, c, p, s, Sim, t) for c in range(len(CASES)) for p in ('bench', 'train')
                   for s in range(3) for t in TRIMS]
        off_trim = [result[0] for _, result in pool.map(_beside, trimmed) if result[0]]
        blind = [(*args[:4], TrimBlindJointsSim, args[5]) for args in trimmed]
        caught = sum(1 for _, result in pool.map(_beside, blind) if result[0])
    print('  %d episodes, %d ticks, %d ended in the kit\'s fall' % (len(jobs), ticks, len(fallen)))
    print('  training mix floors: %s' % dict(sorted(floors.items())))
    print('  training mix tick rates: %s' % dict(sorted(rates.items())))
    for d in sorted(bad)[:8]:
        print('  ' + d)
    assert not bad, '%d episodes differ' % len(bad)
    assert {'original', 'grippy', 'compliant'} <= set(floors), 'a floor never came up'
    assert {25.0, 23.4, 22.0} <= set(rates), 'a tick rate never came up'
    assert fallen, 'no episode fell, so the fall rule was never tried'
    print('  NeverFallSim: differs in %d of the %d that fell' % (len(never) - len(passed_never), len(never)))
    assert not passed_never, 'NeverFallSim passed %s' % passed_never
    print('  trims %s: %d of %d episodes differ; TrimBlindJointsSim differs in %d' % (
        ' and '.join(map(str, TRIMS)), len(off_trim), len(trimmed), caught))
    assert not off_trim, off_trim[0]
    assert caught == len(trimmed), 'TrimBlindJointsSim passed an episode'


def c2(o):
    for sim_class, cases in ((LateSim, (0, 1, 2, 3)), (DeafSim, (0,))):
        runs = [beside(o.folder, c, p, s, sim_class)[0] for c in cases for p in ('bench', 'train') for s in range(5)]
        failed = sum(1 for r in runs if r)
        print('  %s: differs in %d of %d episodes, first: %s' % (sim_class.__name__, failed, len(runs), runs[0]))
        assert failed == len(runs), sim_class.__name__ + ' passed an episode'


def c3(o):
    folder = os.path.join(o.tmp, 'three')
    os.makedirs(folder, exist_ok=True)
    three_joint_files(folder)
    kit_loader = env.load_body

    def refuse(*a, **k):
        raise AssertionError("the kit's loader was called")
    env.load_body = refuse
    try:
        body, walk = load(folder, 'walk')
        good, ticks, off = follow(Sim, body, walk)
        copies = [StillThirdSim, PinnedThirdSim, MuteThirdSim, HalfThirdSim] + [held_at_middle(k) for k in range(3)]
        broken = [(c, follow(c, body, walk)) for c in copies]
    finally:
        env.load_body = kit_loader
    show = lambda d: {k: round(v, 2) for k, v in d.items()}   # noqa: E731
    passes = lambda d, off: all(v < FOLLOW_LIMIT_DEG for v in d.values()) and off <= 1e-12
    print('  %d ticks; mean degrees from the walk\'s command (limit %g): %s; network from the readings within %g' % (
        ticks, FOLLOW_LIMIT_DEG, show(good), off))
    assert ticks == 250, 'did not run 10 s'
    assert len(good) == 3 and passes(good, off), 'a joint did not follow'
    for sim_class, (errors, _, away) in broken:
        print('  %s: %s, network within %.3g' % (sim_class.__name__, show(errors), away))
        assert not passes(errors, away), sim_class.__name__ + ' passed'


def c4(o):
    three = os.path.join(o.tmp, 'three')
    os.makedirs(three, exist_ok=True)
    three_joint_files(three)
    total = 0
    for folder, walks, broken_walks in ((o.folder, convert.WALKS, ('walk-stock-forward', 'walk-stock-spin-right',
                                                                   'walk-stock-spin-left')),
                                        (three, ('walk',), ('walk',))):
        body = files.load_body(os.path.join(folder, 'body.json'))
        moved = canon.load(os.path.join(folder, 'body.json'))
        moved['joints'].reverse()
        shutil.copy(os.path.join(folder, 'body.xml'), os.path.join(o.tmp, 'body.xml'))
        dump(os.path.join(o.tmp, 'body.json'), moved)
        other = files.load_body(os.path.join(o.tmp, 'body.json'))
        for name in walks:
            walk = files.load_walk(os.path.join(folder, name + '.json'), body)
            # reordering changes the body file's hash, so the walk is told the new one
            data = canon.load(os.path.join(folder, name + '.json'))
            data['body']['sha256'] = other.sha256
            dump(os.path.join(o.tmp, 'walk.json'), data)
            walk_b = files.load_walk(os.path.join(o.tmp, 'walk.json'), other)
            for profile in ('bench', 'train'):
                for seed in range(3):
                    total += 1
                    assert same_ticks(body, other, walk, walk_b, Sim, profile, seed), \
                        '%s %s seed %d changed' % (name, profile, seed)
                    if name in broken_walks:
                        assert same_ticks(body, body, walk, walk, ByPositionSim, profile, seed, Sim)
                        assert not same_ticks(body, other, walk, walk_b, ByPositionSim, profile, seed, Sim), \
                            'by position passed: %s %s seed %d' % (name, profile, seed)
    print('  %d runs unchanged; the by-position copy changed in every run where the joints move differently' % total)


def c5(o):
    used = set()
    seen_from = [True]

    def hook(event, args):
        if seen_from[0] and event == 'open' and isinstance(args[0], str):
            used.add(os.path.abspath(args[0]))
    sys.addaudithook(hook)
    for case in range(len(CASES)):
        beside(o.folder, case, 'train', 1)
    convert.convert(os.path.join(o.tmp, 'again'))
    seen_from[0] = False
    used |= {os.path.abspath(m.__file__) for m in list(sys.modules.values()) if getattr(m, '__file__', None)}
    rel = {os.path.relpath(p, ROOT).replace(os.sep, '/') for p in used if p.startswith(ROOT + os.sep)}
    kit_files = {p for p in rel if not p.startswith('sprout/') and '__pycache__' not in p}
    print('  kit files read while comparing and converting: %s' % ', '.join(sorted(kit_files)))
    assert kit_files <= set(kit.PINS), 'not pinned: %s' % sorted(kit_files - set(kit.PINS))

    root = os.path.join(o.tmp, 'kit')

    def fresh():
        for p in kit.PINS:
            os.makedirs(os.path.dirname(os.path.join(root, p)), exist_ok=True)
            shutil.copy(os.path.join(ROOT, p), os.path.join(root, p))

    def refused(word, **kw):
        try:
            kit.check(root, **kw)
        except RuntimeError as e:
            assert word in str(e), str(e)
            return str(e)
        raise AssertionError('not refused: ' + word)

    fresh()
    kit.check(root)
    for p in kit.PINS:
        fresh()
        with open(os.path.join(root, p), 'ab') as f:
            f.write(b' ')
        refused(p)
        os.remove(os.path.join(root, p))
        refused(p)
    fresh()
    print('  %d pinned files each refused when changed or missing' % len(kit.PINS))
    for bad in ({'mujoco': '4.0.2', 'numpy': '2.0.2'}, {'mujoco': '4.0.1', 'numpy': '2.0.3'}):
        name = 'mujoco' if bad['mujoco'] != '4.0.1' else 'numpy'
        print('  ' + refused(name, versions=bad))

    # importing runs the same check, before any of the kit's code
    shutil.copytree(os.path.join(ROOT, 'sprout'), os.path.join(root, 'sprout'),
                    ignore=shutil.ignore_patterns('__pycache__'))

    def imports():
        return subprocess.run([sys.executable, '-B', '-c', 'import sprout.sim'], cwd=root, capture_output=True,
                              text=True)
    first = imports()
    assert first.returncode == 0, first.stderr
    with open(os.path.join(root, 'train', 'env.py'), 'ab') as f:
        f.write(b'\nraise SystemExit(0)\n')     # exits 0 if it is ever run
    changed = imports()
    assert changed.returncode != 0 and 'train/env.py' in changed.stderr, 'a changed kit file was imported'
    print('  importing with a changed train/env.py stops before running it')


def _set(path, value):
    def change(d):
        *head, last = path.split('.')
        for k in head:
            d = d[int(k) if isinstance(d, list) else k]
        k = int(last) if isinstance(d, list) else last
        if value is DELETE:
            del d[k]
        else:
            d[k] = value
    return change


DELETE = object()
RAW = '@raw@'       # replaced in the text by a token json.dumps can't write

# (label, the field changed, its new value, the field the refusal names[, raw token])
BODY_REFUSALS = (
    ('unknown field', 'colour', 'red', 'colour'),
    ('a number past 2^53', 'joints.0.stand', 1e20, 'joints.0.stand'),
    ('a whole number past 2^53', 'ticks_per_s', 10 ** 20, 'ticks_per_s'),
    ('unknown field in a joint', 'joints.0.trim', 3, 'joints.0.trim'),
    ('unknown version', 'format', 'sprout-body/2', 'format'),
    ('missing field', 'forward', DELETE, 'forward'),
    ('gap in out', 'joints.1.out', 2, 'joints.out'),
    ('repeat in out', 'joints.1.out', 0, 'joints.out'),
    ('sim_joint the model lacks', 'joints.0.sim_joint', 'joint_knee', 'joints.0.sim_joint'),
    ('model hash', 'model.sha256', '0' * 64, 'model.sha256'),
    ('NaN', 'joints.0.gain', RAW, 'joints.0.gain', 'NaN'),
    ('infinity', 'ticks_per_s', RAW, 'ticks_per_s', '1e400'),
    ('sign 2', 'joints.0.sign', 2, 'joints.0.sign'),
    ('gain 3', 'joints.0.gain', 3, 'joints.0.gain'),
    ('gain 0', 'joints.0.gain', 0, 'joints.0.gain'),
    ('min -90', 'joints.0.min', -90, 'joints.0.min'),
    ('max 270', 'joints.0.max', 270, 'joints.0.max'),
    ('min above max', 'joints.0.max', 0, 'joints.0.min'),
    ('neutral outside', 'joints.0.neutral', 190, 'joints.0.neutral'),
    ('ticks_per_s 0', 'ticks_per_s', 0, 'ticks_per_s'),
    ('more ticks than simulator steps', 'ticks_per_s', 201, 'ticks_per_s'),
    ('neutral below min', 'joints.0.min', 100, 'joints.0.neutral'),
)

WALK_REFUSALS = (
    ('unknown field', 'speed', 2, 'speed'),
    ('a number past 2^53', 'joints.left.offset', 2 ** 53, 'joints.left.offset'),
    ('unknown field in a joint', 'joints.left.lift', 1, 'joints.left.lift'),
    ('unknown version', 'format', 'sprout-walk/2', 'format'),
    ('another body', 'body.sha256', '0' * 64, 'body.sha256'),
    ('joint missing', 'joints.right', DELETE, 'joints.right'),
    ('joint extra', 'joints.tail', {}, 'joints.tail'),
    ('joint in order the body lacks', 'network.order.1', 'tail', 'network.order'),
    ('no tip', 'tip', DELETE, 'tip'),
    ('correction +5', 'joints.left.correct', 5, 'joints.left.correct'),
    ('correction -5', 'joints.right.correct', -5, 'joints.right.correct'),
    ('reach above max', 'joints.left.middle', 90, 'joints.left'),
    ('reach below min', 'joints.left.middle', -90, 'joints.left'),
    ('over 300 degrees a second', 'strides_per_s', 4, 'joints.left'),
    ('negative swing', 'joints.left.swing', -14, 'joints.left.swing'),
    ('strides 0', 'strides_per_s', 0, 'strides_per_s'),
    ('negative strides', 'strides_per_s', -1, 'strides_per_s'),
    ('tip with one axis', 'tip.y', DELETE, 'tip.y'),
    ('another body id', 'body.id', 'some-other-body', 'body.id'),
    ('duty 0', 'joints.left.duty', 0, 'joints.left.duty'),
    ('duty 1', 'joints.left.duty', 1, 'joints.left.duty'),
    ('unknown wave', 'joints.left.wave', 'square', 'joints.left.wave'),
    ('network size', 'network.ticks', 2, 'network.layers.0.W'),
    ('NaN', 'joints.left.middle', RAW, 'joints.left.middle', 'NaN'),
    ('infinity', 'joints.left.offset', RAW, 'joints.left.offset', '1e400'),
    ('tip 0 to 180', 'tip.z', [0, 180], 'tip.z'),
    ('screen axis low looser', 'tip.z', [14, 115], 'tip.z'),
    ('screen axis high looser', 'tip.z', [15, 116], 'tip.z'),
    ('side axis low looser', 'tip.y', [34, 145], 'tip.y'),
    ('side axis high looser', 'tip.y', [35, 146], 'tip.y'),
    ('tip low not below high', 'tip.z', [60, 60], 'tip.z'),
)


def refusal(read, field, why=''):
    """None if read() refuses, names the field and says why, else what happened instead."""
    try:
        read()
    except files.Refused as e:
        return None if e.field == field and why in str(e) else 'named %s: %s' % (e.field, e)
    except Exception as e:
        return 'crashed: %r' % e
    return 'loaded'


def c7(o):
    body = files.load_body(os.path.join(o.folder, 'body.json'))
    shutil.copy(os.path.join(o.folder, 'body.xml'), os.path.join(o.tmp, 'body.xml'))
    path = os.path.join(o.tmp, 'bad.json')
    read_body = lambda: files.load_body(path)                 # noqa: E731
    read_walk = lambda: files.load_walk(path, body)           # noqa: E731
    stock = lambda name: canon.load(os.path.join(o.folder, name + '.json'))   # noqa: E731
    wrong = []

    def expect(kind, label, read, field, why=''):
        got = refusal(read, field, why)
        print('  %s %s: %s' % ('ok  ' if got is None else 'FAIL', kind, label))
        if got:
            wrong.append('%s %s %s' % (kind, label, got))

    def loads(data, read):
        dump(path, data)
        return read()

    for kind, table, source, read in (('body', BODY_REFUSALS, 'body', read_body),
                                      ('walk', WALK_REFUSALS, 'walk-stock-forward', read_walk)):
        good = stock(source)
        loads(good, read)
        for label, at, value, field, *token in table:
            bad = copy.deepcopy(good)
            _set(at, value)(bad)
            text = json.dumps(bad)
            if token:
                text = text.replace('"%s"' % RAW, token[0])
            with open(path, 'w', encoding='utf-8') as f:
                f.write(text)
            expect(kind, label, read, field)

    spin = stock('walk-stock-spin-right')
    j = spin['joints']['left']
    assert j['wave'] == 'sine'
    # 305 degrees a second as a sine, 291 if it were taken for the smooth wave
    spin['strides_per_s'] = 305 * min(j['duty'], 1 - j['duty']) / (math.pi * j['swing'])
    dump(path, spin)
    expect('walk', 'a sine over 300 degrees a second', read_walk, 'joints.left')

    short = stock('walk-stock-forward')
    last = short['network']['layers'][-1]
    last['W'], last['b'] = last['W'][:-1], last['b'][:-1]
    dump(path, short)
    expect('walk', 'network gives too few outputs', read_walk, 'network.layers')

    far = stock('walk-stock-forward')
    j, row = far['joints']['left'], body.joints[0]
    limit = min(row['max'] - row['neutral'], row['neutral'] - row['min']) / row['gain']
    j['middle'] = limit - j['swing'] - abs(j['correct']) / 2
    dump(path, far)
    expect('walk', 'only the correction reaches past the limit', read_walk, 'joints.left')
    j['correct'] = 0
    loads(far, read_walk)

    with open(os.path.join(o.folder, 'body.xml'), encoding='utf-8') as f:
        xml = f.read()

    def with_model(text, name=None):
        data = stock('body')
        with open(os.path.join(o.tmp, 'other.xml'), 'wb') as f:
            f.write(text.encode('utf-8'))
        data['model'] = {'file': name or 'other.xml', 'sha256': hashlib.sha256(text.encode('utf-8')).hexdigest()}
        dump(path, data)

    with_model(xml)
    read_body()
    free = mujoco.MjSpec.from_string(xml).compile().joint(0).name
    def before(tag, extra):
        return xml.replace(tag, extra + tag, 1)

    other = 'another file'
    mesh = '<asset><mesh name="outside" file="/etc/hostname"/></asset>'
    extra = '<body name="extra"><joint name="joint_extra"/><geom name="extra" size="0.01"/></body>'
    for label, text, name, field, why in (
            ('model includes a file', before('<worldbody>', '<include file="x.xml"/>'), None, 'model.file', other),
            ('model takes a mesh from a file', before('</mujoco>', mesh), None, 'model.file', other),
            ('model with a motor for a servo', xml.replace('<position name="servo_left"', '<motor name="servo_left"'), None,
             'model.file', '<motor>'),
            ('model with a DOCTYPE', '<!DOCTYPE mujoco>' + xml, None, 'model.file', 'DOCTYPE'),
            ('model.file in another folder', xml, '../%s/other.xml' % os.path.basename(o.tmp), 'model.file', 'beside'),
            ('model.file an absolute path', xml, os.path.join(o.tmp, 'other.xml'), 'model.file', 'beside'),
            ('model.file not there', xml, 'gone.xml', 'model.file', 'no such file'),
            ('model without the imu', xml.replace('"imu"', '"imu2"'), None, 'model.file', 'named imu'),
            ('a joint no row names', before('</worldbody>', extra), None, 'joints', 'joint_extra'),
            ('an actuator no row names', before('</actuator>', '<position joint="%s"/>' % free), None, 'joints',
             'actuator'),
            ('a leg shape without a name', xml.replace(' name="paddle_left"', ''), None, 'joints.0.sim_joint', 'name')):
        assert text != xml or name, label + ': the model was not changed'
        with_model(text, name)
        expect('body', label, read_body, field, why)

    with_model(xml)
    fast = canon.load(path)
    fast['ticks_per_s'] = 200
    loads(fast, read_body)
    print('  ok   body: 200 ticks a second, one a step, loads')

    good = stock('walk-stock-rhythm')
    for name in ('left', 'right'):
        good['joints'][name]['correct'] = -4
    loads(good, read_walk)
    print('  ok   walk: correction -4 loads')
    whole = stock('walk-stock-forward')
    whole['network']['ticks'] = float(whole['network']['ticks'])
    sim = Sim(body, loads(whole, read_walk))
    sim.reset(1)
    sim.tick()
    print('  ok   walk: network.ticks written %r loads and runs' % whole['network']['ticks'])
    assert not wrong, '; '.join(wrong)


def c8(o):
    names = ['body.xml', 'body.json'] + [w + '.json' for w in convert.WALKS]
    for n in names:
        with open(os.path.join(o.folder, n), 'rb') as a, open(os.path.join(convert.EXAMPLES, n), 'rb') as b:
            assert a.read() == b.read(), 'sprout/examples/%s is not what the converter writes' % n
    for w in convert.WALKS:
        load(o.folder, w)
    print('  %d files, the same as sprout/examples; criterion 1 ran on a fresh conversion' % len(names))


def net_again(head, rows, body, walk):
    """The network's outputs from the replay's own readings."""
    prev, stride, frames, out = [0.0] * len(walk.order), 0.0, None, []
    for row in rows:
        f = rules.frame(row['gyro'], row['gravity'], prev, stride)
        frames = [f] * walk.ticks if frames is None else frames[1:] + [f]
        prev = [float(v) for v in env.mlp(walk.layers, [v for fr in reversed(frames) for v in fr])]
        out.append(prev)
        stride += (1 / body.ticks_per_s) * walk.strides_per_s
    return out


def c9(o):
    path = os.path.join(o.tmp, 'run.jsonl')
    tight = canon.load(os.path.join(o.folder, 'walk-stock-forward.json'))
    tight['tip']['z'] = [60, 70]
    dump(os.path.join(o.tmp, 'tight.json'), tight)
    body = files.load_body(os.path.join(o.folder, 'body.json'))
    walks = [files.load_walk(os.path.join(o.folder, w + '.json'), body) for w in convert.WALKS]
    walks.append(files.load_walk(os.path.join(o.tmp, 'tight.json'), body))
    runs, stops, rows_seen, worst = 0, [], 0, 0.0
    for walk in walks:
        for profile, seed in (('bench', 1), ('train', 2), ('train', 3)):
            sim = Sim(body, walk, profile=profile, trims={'left': 7, 'right': -5}, start={'left': 30, 'right': -20})
            rows, stop = sim.run(seed)
            replay.write(path, sim, rows, stop)
            head, back, back_stop = replay.read(path)
            assert back == rows and back_stop == stop, 'did not read back'
            assert (head['trims'], head['start'], head['mode']) == (sim.trims, sim.start, 'normal')
            assert replay.servos(head, back, body, walk) == [r['servo'] for r in back], 'servo numbers differ'
            if walk.layers:
                for again, r in zip(net_again(head, back, body, walk), back):
                    worst = max([worst] + [abs(v - r['net'][n]) for n, v in zip(walk.order, again)])
            runs += 1
            rows_seen += len(back)
            if back_stop:
                stops.append(back_stop['tick'])
    print('  %d replays, %d rows; stops at ticks %s; network from the readings within %g' % (
        runs, rows_seen, stops, worst))

    def settled_at_first_command(sim_class):
        still = next(w for w in walks if not w.layers)   # a network adds its correction to tick 1 too
        sim = sim_class(body, still, start={'left': 30, 'right': -20}, dr=False)
        sim.reset(1)
        held = list(sim.q_int)
        return held == sim._targets(sim.tick()['servo'])
    settles = settled_at_first_command(Sim), settled_at_first_command(StandSettleSim)
    print('  from a start of 30, -20 the first command is where the legs settled: %s; settling in stand: %s' % settles)
    assert settles == (True, False), 'the first tick jumps'
    assert stops, 'no run stopped, so no stop was read back'
    replay.write(path, sim, [rows[0], dict(tick=2, stop='tipped', z=0.0, y=0.0), rows[2]])
    try:
        replay.read(path)
    except ValueError:
        print('  a stop line in the middle is refused')
    else:
        raise AssertionError('a stop line in the middle was read')
    assert worst <= 1e-12


def c10(o):
    body, walk = load(o.folder, 'walk-stock-rhythm')

    def gravity(z, y):
        gz, gy = math.cos(math.radians(z)), math.cos(math.radians(y))
        return [9.81 * math.sqrt(max(0.0, 1 - gz * gz - gy * gy)), 9.81 * gy, 9.81 * gz]

    def stopped_at(lean, ticks, tip=rules.Tip):
        class Made(Sim):
            def tick(self):
                z, y = lean if self.ticks_done + 1 in ticks else (60, 90)
                self.sensed = [([0.0] * 3, gravity(z, y))] * len(self.sensed)
                return super().tick()
        sim = Made(body, walk, dr=False)
        sim.reset(1)
        sim.tip = tip(walk.tip)
        while not sim.done():
            row = sim.tick()
            if 'stop' in row:
                assert row['stop'] == 'tipped'
                return row['tick']
        return None

    missed = []
    for label, lean in (('screen axis low', (14, 90)), ('screen axis high', (116, 90)),
                        ('side axis low', (90, 34)), ('side axis high', (90, 146))):
        five, four = stopped_at(lean, range(40, 45)), stopped_at(lean, range(40, 44))
        broken = stopped_at(lean, range(40, 45), NoLowTip)
        print('  %s: 5 ticks from 40 stop at %s, 4 ticks: %s, without the low limit: %s' % (label, five, four, broken))
        assert five == 44 and four is None
        if broken != 44:
            missed.append(label)
    assert missed == ['screen axis low', 'side axis low'], 'the copy without the low limit passed'
    apart = [*range(40, 44), *range(45, 49)]
    in_a_row, summed = stopped_at((14, 90), apart), stopped_at((14, 90), apart, SummedTip)
    print('  4 ticks, one upright, 4 ticks: %s; a count that never resets stops at %s' % (in_a_row, summed))
    assert in_a_row is None and summed == 45
    early, held = stopped_at((14, 90), range(1, 27)), stopped_at((14, 90), range(1, 251))
    print('  lean for ticks 1-26 (0 to 1,000 ms): %s; lean from tick 1 on stops at %s' % (early, held))
    assert early is None and held == 31


TESTS = {1: c1, 2: c2, 3: c3, 4: c4, 5: c5, 7: c7, 8: c8, 9: c9, 10: c10}


def main():
    p = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    p.add_argument('--seeds', type=int, default=SEEDS)
    p.add_argument('--jobs', type=int, default=os.cpu_count())
    p.add_argument('--only', default=','.join(map(str, TESTS)))
    o = p.parse_args()
    o.tmp = tempfile.mkdtemp(prefix='sprout-check-')
    o.folder = os.path.join(o.tmp, 'converted')
    failed, began = [], time.time()
    try:
        convert.convert(o.folder)
        for n in map(int, o.only.split(',')):
            start = time.time()
            print('criterion %d' % n, flush=True)
            try:
                TESTS[n](o)
                print('criterion %d PASS (%.0f s)' % (n, time.time() - start), flush=True)
            except Exception as e:   # a crash is a failed test
                failed.append(n)
                print('criterion %d FAIL: %s: %s' % (n, type(e).__name__, e), flush=True)
    finally:
        shutil.rmtree(o.tmp)
    ran = [int(n) for n in o.only.split(',')]
    skipped = [str(n) for n in TESTS if n not in ran]
    short = ['criteria %s not run' % ', '.join(skipped)] if skipped else []
    if o.seeds < SEEDS:
        short.append('%d of %d seeds' % (o.seeds, SEEDS))
    passed = 'PARTIAL RUN, what ran passed (%s)' % '; '.join(short) if short else 'all PASS'
    print('%s in %.0f s' % (passed if not failed else 'FAILED: %s' % failed, time.time() - began))
    sys.exit(1 if failed else 0)


if __name__ == '__main__':
    main()
