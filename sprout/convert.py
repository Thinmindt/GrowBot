"""The kit's stock body and walks -> one sprout body and four walks.

  python -m sprout.convert [FOLDER]     default sprout/examples
"""
import hashlib
import json
import os
import sys

from .kit import ROOT, canon

EXAMPLES = os.path.join(ROOT, 'sprout', 'examples')
WALKS = ('walk-stock-forward', 'walk-stock-rhythm', 'walk-stock-spin-right', 'walk-stock-spin-left')


def _kit(*parts):
    return os.path.join(ROOT, *parts)


def body_file(kit_body, xml):
    w = kit_body['wiring']
    joints = [{'id': leg['channel'], 'out': leg['output'], 'sim_joint': leg['sim_joint'],
               'neutral': w['servo']['neutral'], 'sign': w['servo_to_joint_sign'][leg['output']],
               'gain': w['servo']['gain'], 'min': w['servo']['clamp'][0], 'max': w['servo']['clamp'][1],
               'stand': 0} for leg in w['legs']]
    return {'format': 'sprout-body/1', 'id': kit_body['id'],
            'model': {'file': 'body.xml', 'sha256': hashlib.sha256(xml).hexdigest()},
            'ticks_per_s': w['control_hz'], 'forward': '+z',
            'phone': {'gyro': w['phone_to_body']['gyro']['axes'], 'gravity': w['phone_to_body']['acc']['axes']},
            'joints': joints}


def walk_file(name, move, seed, body, kit_body, policy=None):
    """The kit mirrors its numbers: our angle = the kit's joint angle x (its servo sign x our sign)."""
    w = kit_body['wiring']
    if seed['dir'] != 1:
        raise ValueError('a reversed rhythm is not handled')
    joints = {}
    for j in body['joints']:
        k = j['out']
        flip = w['servo']['sign'][k] * j['sign']
        res = policy['contract']['res_deg'] * flip if policy else 0
        if seed['mode'] == 'stroke':
            # kit: (height + amplitude x wave) on the left, its negative on the right
            kit_middle, kit_amp, offset, wave, duty = [1, -1][k] * seed['height'], [1, -1][k] * seed['amplitude'], \
                0, 'smooth', seed['duty']
        else:
            # kit: height + amplitude x sine on the left, -height + amplitude x sine(phase) on the right
            kit_middle, kit_amp, offset, wave, duty = [1, -1][k] * seed['height'], seed['amplitude'], \
                [0, seed['phase'] / 360][k], 'sine', 0.5
        if flip * kit_amp < 0:
            offset = (offset + 0.5) % 1     # swing can't be negative: half a stride instead
        joints[j['id']] = {'middle': flip * kit_middle, 'swing': abs(kit_amp), 'offset': offset, 'wave': wave,
                           'duty': duty, 'correct': res}
    g = w['guards']['tip']
    out = {'format': 'sprout-walk/1', 'id': name, 'move': move,
           'body': {'id': body['id'], 'sha256': canon.sha256_hex(body)},
           'strides_per_s': seed['hz'], 'joints': joints,
           'tip': {'z': [g['tilt_under'], g['tilt_over']], 'y': [90 - g['side_over_deg'], 90 + g['side_over_deg']]}}
    if policy:
        out['network'] = {'ticks': policy['contract']['hist'],
                          'order': [j['id'] for j in sorted(body['joints'], key=lambda j: j['out'])],
                          'layers': [{'W': L['W'], 'b': L['b']} for L in policy['layers']]}
    return out


def convert(folder=EXAMPLES):
    kit_body = canon.load(_kit('body', 'stock', 'body.json'))
    seeds = canon.load(_kit('body', 'stock', 'seeds.json'))['seeds']
    policy = canon.load(_kit('policies', 'forward.json'))
    if policy['contract']['seed'] != seeds['forward']:
        raise ValueError("forward.json's rhythm is not the seed in seeds.json")
    with open(_kit('body', 'stock', 'body.xml'), 'rb') as f:
        xml = f.read()
    body = body_file(kit_body, xml)
    files = {'body': body}
    for name, move, seed, net in (('walk-stock-forward', 'forward', 'forward', policy),
                                  ('walk-stock-rhythm', 'forward', 'forward', None),
                                  ('walk-stock-spin-right', 'spin_right', 'spin_right', None),
                                  ('walk-stock-spin-left', 'spin_left', 'spin_left', None)):
        files[name] = walk_file(name[5:], move, seeds[seed], body, kit_body, net)
    os.makedirs(folder, exist_ok=True)
    with open(os.path.join(folder, 'body.xml'), 'wb') as f:
        f.write(xml)
    for name, data in files.items():
        with open(os.path.join(folder, name + '.json'), 'w', encoding='utf-8', newline='\n') as f:
            f.write(json.dumps(data, indent=None if 'network' in data else 1, allow_nan=False) + '\n')


if __name__ == '__main__':
    convert(*sys.argv[1:2])
