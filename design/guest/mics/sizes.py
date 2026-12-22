"""How small can the mic pictures get: the masters in smaller sizes and qualities, side by side.

sizes.py table                  every variant on the sample set, with the size of the whole gallery
sizes.py page                   export-out/mic-sizes/page, the sample at every size the app shows it
sizes.py use <variant> [shells] puts a variant into src/renderer/public/mics, shells can be another one

A variant is <px>-<quality>, 480-75, as avif: at the same look it is 40% smaller than webp, which stores
transparency without loss. The light is a small grey webp the app reads as a mask, it is only a soft glow.
Masters come from relight.py (export-out/mic-master) and builder.py (export-out/mic-hd).
"""
import io, sys, html
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import cv2, numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[3]
OUT = ROOT/'export-out'
PUBLIC = ROOT/'src/renderer/public/mics'
WORK = OUT/'mic-sizes'
VARIANTS = [f'{px}-{q}' for px in (640, 480, 440, 400, 320, 256) for q in (85, 75, 60, 50)]
# foam, mesh, chrome, white, black, rgb, thin arms, busy headsets
SAMPLE = '''shure-sm7b shure-sm58 rode-nt-usb-plus rode-podmic elgato-wave-3-mk2 blue-yeti hyperx-quadcast-2-s
hyperx-solocast fifine-am8 fifine-k669 razer-seiren-v3-mini audio-technica-at2020 arctis-nova-7 astro-a10
hyperx-cloud-ii logitech-g-pro-x samson-q2u'''.split()
# where the app shows them, css px. a sharp screen needs twice that
PLACES = [('sidebar', 26), ('card', 30), ('strip', 64), ('picker', 88), ('shapes', 132), ('mic page', 220)]

def masters(kind):
    """name -> (base, mask or None, light), as pillow images on demand"""
    if kind == 'shells':
        folder = OUT/'mic-hd'
        return {p.stem: p for p in sorted(folder.glob('[0-4][0-5][0-6].webp')) if (folder/(p.stem+'-light.png')).exists()}
    folder = OUT/'mic-master'/kind
    return {p.stem: p for p in sorted(folder.glob('*.webp')) if not p.stem.endswith('-light') and (folder/(p.stem+'-light.webp')).exists()}

def encode(image, px, quality, kind='AVIF'):
    if image.width > px:
        image = image.resize((px, px), Image.LANCZOS)
    buffer = io.BytesIO()
    image.save(buffer, kind, quality=quality, **({'speed': 4} if kind == 'AVIF' else {'method': 4}))
    return buffer.getvalue()

def light(image, px):
    return encode(image, min(240, px//2), 65, 'WEBP')

def shell_light(path):
    # the same curve render.cjs publishes with
    v = np.asarray(Image.open(path).convert('L'), np.float32)/255
    return Image.fromarray((200*np.clip((v-.05)/.95, 0, 1)**1.7).astype(np.uint8))

def files(path, variant):
    """file name -> bytes for one picture"""
    px, quality = map(int, variant.split('-'))
    name = path.stem
    out = {name+'.avif': encode(Image.open(path), px, quality)}
    if path.parent.name == 'mic-hd':
        mask = Image.open(path.with_name(name+'-mask.png'))
        out[name+'-mask.webp'] = encode(mask, px, 60, 'WEBP')
        out[name+'-light.webp'] = light(shell_light(path.with_name(name+'-light.png')), px)
    else:
        out[name+'-light.webp'] = light(Image.open(path.with_name(name+'-light.webp')).getchannel('A'), px)
    return out

def flat(image, px):
    image = image.convert('RGBA').resize((px, px), Image.LANCZOS)
    back = Image.new('RGBA', image.size, '#0e0f13')
    return np.asarray(Image.alpha_composite(back, image).convert('L'), np.float32)

def ssim(a, b):
    blur = lambda x: cv2.GaussianBlur(x, (11, 11), 1.5)
    ma, mb = blur(a), blur(b)
    va, vb, cov = blur(a*a)-ma*ma, blur(b*b)-mb*mb, blur(a*b)-ma*mb
    s = ((2*ma*mb+6.5)*(2*cov+58.5))/((ma*ma+mb*mb+6.5)*(va+vb+58.5))
    # the empty background would flatter every variant
    return float(s[(a > 20) | (b > 20)].mean())

def sample():
    brands, shapes, shells = masters('brands'), masters('shapes'), masters('shells')
    picked = {n: brands[n] for n in SAMPLE if n in brands}
    return {'brands': (picked or dict(list(brands.items())[::20]), len(brands)), 'shapes': (shapes, len(shapes)),
            'shells': (dict(list(shells.items())[::15]), len(shells))}

def mb(n):
    return f'{n/1e6:6.1f}'

def measure(pool, chosen, variant):
    total, looks = {}, {110: [], 220: [], 440: []}
    for kind, (some, count) in chosen.items():
        made = list(pool.map(lambda p: files(p, variant), some.values()))
        total[kind] = sum(len(b) for f in made for b in f.values())/len(made)*count
        if kind == 'brands':
            for path, f in zip(some.values(), made):
                small = Image.open(io.BytesIO(f[path.stem+'.avif']))
                for px in looks:
                    looks[px].append(ssim(flat(Image.open(path), px), flat(small, px)))
    return total, {px: np.mean(v) for px, v in looks.items()}

def table():
    chosen = sample()
    print('whole gallery in MB, from', ', '.join(f'{len(s)} of {n} {k}' for k, (s, n) in chosen.items()))
    print('alike = 100 is the same picture, on the mic page on a normal (220 px) and a sharp screen (440 px)')
    print(f"{'variant':>9} {'brands':>7} {'shells':>7} {'shapes':>7} {'all':>7}   {'220 px':>6} {'440 px':>6}")
    rows = []
    with ThreadPoolExecutor(6) as pool:
        for variant in VARIANTS:
            total, alike = measure(pool, chosen, variant)
            rows.append((variant, total, alike))
            print(f"{variant:>9} {mb(total['brands']):>7} {mb(total['shells']):>7} {mb(total['shapes']):>7} {mb(sum(total.values())):>7}   {alike[220]*100:6.1f} {alike[440]*100:6.1f}", flush=True)
    return rows

def page(variants):
    chosen, folder = sample(), WORK/'page'
    folder.mkdir(parents=True, exist_ok=True)
    tints = ['#cc86eb', '#5bd9f8', '#ffc64f', '#57d6ad', '#ff83bf', '#8695ff']
    names = list(chosen['brands'][0].items())
    totals = {}
    with ThreadPoolExecutor(6) as pool:
        for variant in variants:
            totals[variant] = sum(measure(pool, chosen, variant)[0].values())
    def picture(name, variant, px, tint):
        src = f'{variant}/{name}' if variant != 'master' else (chosen['brands'][0][name].with_suffix('')).as_uri()
        kind, mode = ('webp', 'alpha') if variant == 'master' else ('avif', 'luminance')
        return (f'<span class=p style="width:{px}px;height:{px}px;--t:{tint}"><img src="{src}.{kind}">'
                f'<i style="mask-image:url(\'{src}-light.webp\');mask-mode:{mode}"></i></span>')
    for variant in variants:
        (folder/variant).mkdir(exist_ok=True)
        for _, path in names:
            for file, data in files(path, variant).items():
                (folder/variant/file).write_bytes(data)
    head = ''.join(f"<th>{v}<small>{'the original' if v == 'master' else mb(totals[v]).strip()+' MB in all'}</small></th>" for v in ['master', *variants])
    body = ''
    for i, (name, _) in enumerate(names):
        tint = tints[i % len(tints)]
        cells = ''.join('<td>'+''.join(picture(name, v, px, tint) for _, px in PLACES)+'</td>' for v in ['master', *variants])
        body += f'<tr><th>{html.escape(name)}</th>{cells}</tr>'
    (folder/'index.html').write_text(f'''<!doctype html><meta charset=utf-8><title>mic picture sizes</title><style>
body{{margin:24px;background:#0a0b0e;color:#e8e8ee;font:13px system-ui}}table{{border-spacing:18px 10px}}th{{text-align:left;font-weight:600}}
th small{{display:block;color:#888;font-weight:400}}thead th{{position:sticky;top:0;background:#0a0b0e;padding:8px 0}}td{{white-space:nowrap;background:#101116;border-radius:12px;padding:10px}}
.p{{position:relative;display:inline-block;isolation:isolate;margin-right:8px;vertical-align:bottom}}.p img,.p i{{position:absolute;inset:0;width:100%;height:100%}}
.p i{{background:var(--t);mask-size:100% 100%;mix-blend-mode:plus-lighter}}</style>
<p>Left to right in each cell: {', '.join(f'{n} {px} px' for n, px in PLACES)}. Zoom the browser to see a sharp screen.</p>
<table><thead><tr><th></th>{head}</tr></thead>{body}</table>''', 'utf-8')
    print(folder/'index.html')

def use(variant, shells=None):
    total = 0
    with ThreadPoolExecutor(6) as pool:
        for kind in ('brands', 'shapes', 'shells'):
            folder = PUBLIC if kind == 'shapes' else PUBLIC/kind
            folder.mkdir(exist_ok=True)
            # what an earlier variant or format left behind
            for name in masters(kind) if kind == 'shapes' else ():
                (folder/(name+'.webp')).unlink(missing_ok=True)
            for old in folder.glob('*.avif') if kind == 'shapes' else folder.glob('*.*'):
                old.unlink()
            size = 0
            for made in pool.map(lambda p: files(p, shells or variant if kind == 'shells' else variant), masters(kind).values()):
                for name, data in made.items():
                    (folder/name).write_bytes(data)
                    size += len(data)
            print(f'{kind:>7} {len(masters(kind)):4} pictures {mb(size)} MB')
            total += size
    print(f'    all {mb(total)} MB, reload the app to see them')

if __name__ == '__main__':
    what, *rest = sys.argv[1:] or ['']
    if what == 'table': table()
    elif what == 'page': page(rest or ['640-75', '480-75', '440-60', '320-60', '256-50'])
    elif what == 'use' and rest: use(*rest)
    else: sys.exit(__doc__)
