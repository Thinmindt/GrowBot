"""Readers for the body file (sprout-body/1) and the walk file (sprout-walk/1). They refuse, never repair."""
import hashlib
import json
import math
import os
import re
from xml.etree import ElementTree

import mujoco

from .kit import canon, env
from .rules import SPEED

BODY_FORMAT, WALK_FORMAT = 'sprout-body/1', 'sprout-walk/1'
MAX_CORRECT = 4
MAX_SPEED = 300                              # degrees a second, the rhythm alone
TIP_LIMITS = {'z': (15, 115), 'y': (35, 145)}  # stock's walk: a file may be tighter, never looser
GYRO_AXES = ('alpha', 'beta', 'gamma')
GRAVITY_AXES = ('x', 'y', 'z')
FORWARD = ('+x', '-x', '+y', '-y', '+z', '-z')
# the stock model's elements; a body that needs another adds it here
ELEMENTS = frozenset(('mujoco', 'option', 'asset', 'mesh', 'default', 'worldbody', 'light', 'body', 'joint', 'geom',
                      'site', 'actuator', 'position'))


class Refused(ValueError):
    """field: where in the file; the message says why."""
    def __init__(self, field, why):
        super().__init__('%s: %s' % (field, why))
        self.field = field


def _bad_number(v, at):
    """(field, why) for the first number that can't be hashed or used, or None."""
    if isinstance(v, float) and not math.isfinite(v):
        return at, 'not a finite number'
    if isinstance(v, (int, float)) and abs(v) > canon.MAX_SAFE and v == int(v):
        return at, 'too large a number'
    items = v.items() if isinstance(v, dict) else enumerate(v) if isinstance(v, list) else ()
    for k, x in items:
        found = _bad_number(x, '%s.%s' % (at, k) if at else str(k))
        if found:
            return found
    return None


def read(path):
    """canon.load, then everything canon.sha256_hex would refuse (1e400 reads as infinity)."""
    try:
        try:
            data = canon.load(path)
        except ValueError as e:
            # canon refuses NaN without saying where. Parse again only to name the field.
            with open(path, 'rb') as f:
                raw = f.read()
            try:
                bad = _bad_number(json.loads(raw.decode('utf-8')), '')
            except ValueError:
                bad = None
            raise Refused(*(bad or ('file', str(e))))
        bad = _bad_number(data, '')
        if bad:
            raise Refused(*bad)
        try:
            canon.canonical_bytes(data)
        except ValueError as e:
            raise Refused('file', str(e))
    except RecursionError:
        raise Refused('file', 'nested too deeply')
    return data


def _object(v, at, required, optional=()):
    if not isinstance(v, dict):
        raise Refused(at or 'file', 'must be an object')
    for k in v:
        if k not in required and k not in optional:
            raise Refused(at + '.' + k if at else k, 'unknown field')
    for k in required:
        if k not in v:
            raise Refused(at + '.' + k if at else k, 'missing')
    return v


def _number(v, at):
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        raise Refused(at, 'must be a number')
    try:
        finite = math.isfinite(v)
    except OverflowError:
        finite = False
    if not finite:
        raise Refused(at, 'not a finite number')
    return v


def _whole(v, at):
    if _number(v, at) != int(v):
        raise Refused(at, 'must be a whole number')
    return int(v)


def _string(v, at):
    if not isinstance(v, str) or not v:
        raise Refused(at, 'must be a non-empty string')
    return v


def _list(v, at):
    if not isinstance(v, list) or not v:
        raise Refused(at, 'must be a non-empty list')
    return v


def _axes(v, at, names):
    if len(_list(v, at)) != 3 or any(not isinstance(a, str) or a.lstrip('-') not in names or a.startswith('--')
                                     for a in v):
        raise Refused(at, 'must be three of %s, each with an optional minus' % ', '.join(names))
    if len({a.lstrip('-') for a in v}) != 3:
        raise Refused(at, 'uses an axis twice')


class Body:
    """data: the file; joints: its rows in `out` order; xml: the model's text."""
    def __init__(self, data, joints, xml):
        self.data, self.joints, self.xml = data, joints, xml
        self.id, self.sha256 = data['id'], canon.sha256_hex(data)
        self.ticks_per_s, self.forward = data['ticks_per_s'], data['forward']
        self.names = [j['id'] for j in joints]


def _model_text(folder, model):
    """The model, from one plain file beside the body file, so that its hash covers all of it."""
    name = _string(model['file'], 'model.file')
    if name in ('.', '..') or any(c in name for c in '/\\:\0'):
        raise Refused('model.file', 'must be the name of a file beside the body file')
    full = os.path.join(folder, name)
    if not os.path.isfile(full):
        raise Refused('model.file', 'there is no such file beside the body file')
    with open(full, 'rb') as f:
        xml = f.read()
    if hashlib.sha256(xml).hexdigest() != model['sha256']:
        raise Refused('model.sha256', 'does not match the model file')
    try:
        text = xml.decode('utf-8')
        if re.search('<!(?!--)', text):
            raise Refused('model.file', 'may not hold a DOCTYPE or CDATA')
        root = ElementTree.fromstring(text)
    except (UnicodeDecodeError, ElementTree.ParseError) as e:
        raise Refused('model.file', 'does not parse: %s' % e)
    for part in root.iter():
        if part.tag == 'include' or any(a.startswith('file') for a in part.attrib):
            raise Refused('model.file', 'may not name another file (in <%s>)' % part.tag)
        if part.tag not in ELEMENTS:
            raise Refused('model.file', 'holds <%s>, which this does not read' % part.tag)
    return text


def load_body(path):
    d = _object(read(path), '', ('format', 'id', 'model', 'ticks_per_s', 'forward', 'phone', 'joints'))
    if d['format'] != BODY_FORMAT:
        raise Refused('format', 'unknown version, this reads %s' % BODY_FORMAT)
    _string(d['id'], 'id')
    if _number(d['ticks_per_s'], 'ticks_per_s') <= 0:
        raise Refused('ticks_per_s', 'must be above 0')
    if d['forward'] not in FORWARD:
        raise Refused('forward', 'must be one of %s' % ', '.join(FORWARD))
    phone = _object(d['phone'], 'phone', ('gyro', 'gravity'))
    _axes(phone['gyro'], 'phone.gyro', GYRO_AXES)
    _axes(phone['gravity'], 'phone.gravity', GRAVITY_AXES)
    model = _object(d['model'], 'model', ('file', 'sha256'))
    xml = _model_text(os.path.dirname(os.path.abspath(path)), model)

    rows = _list(d['joints'], 'joints')
    for i, j in enumerate(rows):
        at = 'joints.%d' % i
        _object(j, at, ('id', 'out', 'sim_joint', 'neutral', 'sign', 'gain', 'min', 'max', 'stand'))
        _string(j['id'], at + '.id')
        _string(j['sim_joint'], at + '.sim_joint')
        _whole(j['out'], at + '.out')
        if _number(j['sign'], at + '.sign') not in (1, -1):
            raise Refused(at + '.sign', 'must be 1 or -1')
        if not 0 < _number(j['gain'], at + '.gain') <= 1:
            raise Refused(at + '.gain', 'must be above 0 and at most 1')
        lo, hi = _whole(j['min'], at + '.min'), _whole(j['max'], at + '.max')
        if lo < 0:
            raise Refused(at + '.min', 'must be 0 or more')
        if hi > 180:
            raise Refused(at + '.max', 'must be 180 or less')
        if not lo < hi:
            raise Refused(at + '.min', 'must be below max')
        if not lo <= _whole(j['neutral'], at + '.neutral') <= hi:
            raise Refused(at + '.neutral', 'must be from min to max')
        _number(j['stand'], at + '.stand')
        for key in ('id', 'sim_joint'):
            if j[key] in [r[key] for r in rows[:i]]:
                raise Refused(at + '.' + key, 'used twice')
    if sorted(j['out'] for j in rows) != list(range(len(rows))):
        raise Refused('joints.out', 'must count from 0 with no gaps or repeats')
    joints = sorted(rows, key=lambda j: j['out'])
    _check_model(xml, rows, d['ticks_per_s'])
    return Body(d, joints, xml)


def _check_model(xml, rows, ticks_per_s):
    """The model keeps the kit's part names, and each joint is a hinge with one actuator."""
    try:
        m = mujoco.MjSpec.from_string(xml).compile()
    except ValueError as e:
        raise Refused('model.file', 'does not compile: %s' % e)
    if ticks_per_s * m.opt.timestep > 1 + 1e-9:
        raise Refused('ticks_per_s', 'more than one tick for each simulator step')
    for kind, name in (('geom', env.PHONE), ('geom', env.BATTERY), ('geom', env.FLOOR), ('site', env.IMU),
                       ('body', env.BASE)):
        try:
            getattr(m, kind)(name)
        except KeyError:
            raise Refused('model.file', 'has no %s named %s' % (kind, name))
    if (m.njnt < 1 or m.jnt_type[0] != mujoco.mjtJoint.mjJNT_FREE
            or m.jnt_bodyid[0] != m.body(env.BASE).id):
        raise Refused('model.file', 'the first joint must be a free joint on %s' % env.BASE)
    for i, j in enumerate(rows):
        at = 'joints.%d.sim_joint' % i
        try:
            jid = m.joint(j['sim_joint']).id
        except KeyError:
            raise Refused(at, 'the model has no joint %s' % j['sim_joint'])
        if m.jnt_type[jid] != mujoco.mjtJoint.mjJNT_HINGE:
            raise Refused(at, 'must be a hinge')
        if sum(1 for a in range(m.nu) if m.actuator_trntype[a] == mujoco.mjtTrn.mjTRN_JOINT
               and m.actuator_trnid[a][0] == jid) != 1:
            raise Refused(at, 'needs exactly one actuator in the model')
        if any(not m.geom(g).name for g in range(m.ngeom) if m.geom_bodyid[g] == m.jnt_bodyid[jid]):
            raise Refused(at, 'every shape on its body needs a name')
    named = {j['sim_joint'] for j in rows}
    for jid in range(1, m.njnt):
        if m.joint(jid).name not in named:
            raise Refused('joints', 'no row names the model\'s joint %r' % m.joint(jid).name)
    if m.nu != len(rows):   # each row has exactly one, so any other drives nothing a row names
        raise Refused('joints', 'the model has an actuator that no row names')


class Walk:
    def __init__(self, data, body):
        self.data, self.id, self.sha256 = data, data['id'], canon.sha256_hex(data)
        self.other_body = data['body']['sha256'] != body.sha256
        self.strides_per_s, self.joints, self.tip = data['strides_per_s'], data['joints'], data['tip']
        net = data.get('network')
        self.order = net['order'] if net else []
        self.ticks = int(net['ticks']) if net else 0
        self.layers = [(env.np.asarray(L['W'], dtype=float), env.np.asarray(L['b'], dtype=float))
                       for L in net['layers']] if net else []


def load_walk(path, body, any_body=False):
    """any_body: the simulator may try a walk made for another body when told to."""
    d = _object(read(path), '', ('format', 'id', 'move', 'body', 'strides_per_s', 'joints', 'tip'), ('network',))
    if d['format'] != WALK_FORMAT:
        raise Refused('format', 'unknown version, this reads %s' % WALK_FORMAT)
    _string(d['id'], 'id')
    _string(d['move'], 'move')
    made_for = _object(d['body'], 'body', ('id', 'sha256'))
    for key, have in (('id', body.id), ('sha256', body.sha256)):
        if _string(made_for[key], 'body.' + key) != have and not any_body:
            raise Refused('body.' + key, 'the walk is for another body')
    strides = _number(d['strides_per_s'], 'strides_per_s')
    if strides <= 0:
        raise Refused('strides_per_s', 'must be above 0')

    joints = d['joints']
    if not isinstance(joints, dict):
        raise Refused('joints', 'must be an object')
    for name in joints:
        if name not in body.names:
            raise Refused('joints.' + name, 'the body has no such joint')
    for name in body.names:
        if name not in joints:
            raise Refused('joints.' + name, 'missing (a still joint has swing 0)')
    for row in body.joints:
        at = 'joints.' + row['id']
        j = _object(joints[row['id']], at, ('middle', 'swing', 'offset', 'wave', 'duty', 'correct'))
        middle, swing = _number(j['middle'], at + '.middle'), _number(j['swing'], at + '.swing')
        _number(j['offset'], at + '.offset')
        if j['wave'] not in tuple(SPEED):
            raise Refused(at + '.wave', 'unknown wave')
        duty = _number(j['duty'], at + '.duty')
        correct = _number(j['correct'], at + '.correct')
        if swing < 0:
            raise Refused(at + '.swing', 'must be 0 or more')
        if not 0 < duty < 1:
            raise Refused(at + '.duty', 'must be between 0 and 1')
        if abs(correct) > MAX_CORRECT:
            raise Refused(at + '.correct', 'over %d degrees' % MAX_CORRECT)
        for reach in (middle - swing - abs(correct), middle + swing + abs(correct)):
            at_servo = row['neutral'] + row['sign'] * reach * row['gain']
            if not row['min'] <= at_servo <= row['max']:
                raise Refused(at, 'reaches servo %.1f, outside min and max' % at_servo)
        speed = SPEED[j['wave']] * swing * strides / min(duty, 1 - duty)
        if speed > MAX_SPEED:
            raise Refused(at, 'rhythm of %.0f degrees a second, over %d' % (speed, MAX_SPEED))

    tip = _object(d['tip'], 'tip', ('z', 'y'))
    for axis, (low, high) in TIP_LIMITS.items():
        at = 'tip.' + axis
        if len(_list(tip[axis], at)) != 2:
            raise Refused(at, 'must be a low and a high')
        lo, hi = _number(tip[axis][0], at), _number(tip[axis][1], at)
        if not lo < hi:
            raise Refused(at, 'low must be below high')
        if lo < low or hi > high:
            raise Refused(at, 'looser than %d to %d' % (low, high))

    if 'network' in d:
        _check_network(d['network'], body)
    return Walk(d, body)


def _check_network(net, body):
    _object(net, 'network', ('ticks', 'order', 'layers'))
    ticks = _whole(net['ticks'], 'network.ticks')
    if ticks < 1:
        raise Refused('network.ticks', 'must be 1 or more')
    order = _list(net['order'], 'network.order')
    for i, name in enumerate(order):
        if name not in body.names:
            raise Refused('network.order', 'the body has no joint %s' % name)
        if name in order[:i]:
            raise Refused('network.order', '%s is there twice' % name)
    width = ticks * (6 + len(order) + 2)
    layers = _list(net['layers'], 'network.layers')
    for i, layer in enumerate(layers):
        at = 'network.layers.%d' % i
        _object(layer, at, ('W', 'b'))
        rows, b = _list(layer['W'], at + '.W'), _list(layer['b'], at + '.b')
        for row in rows:
            if len(_list(row, at + '.W')) != width:
                raise Refused(at + '.W', 'each row needs %d numbers' % width)
            for v in row:
                _number(v, at + '.W')
        for v in b:
            _number(v, at + '.b')
        if len(b) != len(rows):
            raise Refused(at + '.b', 'needs %d numbers' % len(rows))
        width = len(rows)
    if width != len(order):
        raise Refused('network.layers', 'gives %d outputs, order has %d' % (width, len(order)))
