"""The replay: a first line with what ran, one line per tick, and the stop if there was one."""
import json

from . import rules
from .kit import canon

FORMAT = 'sprout-replay/1'


def write(path, sim, rows, stop=None):
    head = {'format': FORMAT, 'body': {'id': sim.body.id, 'sha256': sim.body.sha256},
            'walk': {'id': sim.walk.id, 'sha256': sim.walk.sha256}, 'trims': sim.trims, 'start': sim.start,
            'mode': sim.mode}
    if sim.walk.other_body:
        head['other_body'] = True   # tried on a body the walk wasn't made for
    with open(path, 'w', encoding='utf-8', newline='\n') as f:
        for line in [head] + rows + ([stop] if stop else []):
            f.write(json.dumps(line, allow_nan=False) + '\n')


def read(path):
    """(first line, tick rows, stop or None)."""
    with open(path, 'rb') as f:
        lines = [canon.loads(x) for x in f.read().decode('utf-8').splitlines()]
    head, rows = lines[0], lines[1:]
    stop = rows.pop() if rows and 'stop' in rows[-1] else None
    if head.get('format') != FORMAT or head.get('mode') not in ('normal', 'compare'):
        raise ValueError('not a %s file' % FORMAT)
    if [r['tick'] for r in rows] != list(range(1, len(rows) + 1)) or (stop and stop['tick'] != len(rows) + 1):
        raise ValueError('ticks are not in order')
    if any('stop' in r for r in rows):
        raise ValueError('a stop is not the last line')
    return head, rows, stop


def servos(head, rows, body, walk):
    """Each row's servo numbers, worked out again from the row, the first line and the two files."""
    for key, have in (('body', body), ('walk', walk)):
        if head[key]['sha256'] != have.sha256:
            raise ValueError('the replay is of another ' + key)
    out, stride = [], 0.0
    for row in rows:
        stride += (1 / body.ticks_per_s) * walk.strides_per_s
        f = rules.fade(row['tick'] - 1, body.ticks_per_s)
        out.append([rules.servo(j, rules.angle(walk.joints[j['id']], stride, f, row['net'][j['id']],
                                               head['start'][j['id']]), head['trims'][j['id']])
                    for j in body.joints])
    return out
