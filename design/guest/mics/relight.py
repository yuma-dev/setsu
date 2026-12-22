"""Mic pictures in one look: a neutral base and a -light file the app fills with the source's colour.
These are the big ones, sizes.py makes what the app ships.

relight.py <folder> <out> [id...]     photos listed in <folder>/set.json
relight.py --renders <folder> <out>   pairs from shapes.py, name.png and name-light.png

set.json is a list of {id, brand, name, kind, file} plus, where a photo needs it:
  crop  [l, t, r, b] as fractions
  cut   true when the photo has a background
  thin  cable width in px, thinner parts go away
  glow  true when the mic's own rgb should follow the source's colour
<folder> also holds depth.onnx (Depth Anything V2 small, Apache-2.0) and biref.onnx (BiRefNet lite, MIT)
"""
import json, sys
from pathlib import Path
import cv2, numpy as np
from PIL import Image

WORK = 960
MEAN, STD = [.485, .456, .406], [.229, .224, .225]
nets = {}

def net(folder, name):
    import onnxruntime as ort
    if name not in nets:
        o = ort.SessionOptions()
        o.enable_cpu_mem_arena = False  # biref keeps 4 GB between photos otherwise
        o.log_severity_level = 3
        nets[name] = ort.InferenceSession(str(folder/(name+'.onnx')), o, providers=['CPUExecutionProvider'])
    return nets[name]

def ask(session, rgb):
    i = session.get_inputs()[0]
    x = ((rgb-MEAN)/STD).transpose(2, 0, 1)[None].astype(np.float16 if '16' in i.type else np.float32)
    return session.run(None, {i.name: x})[-1].squeeze().astype(np.float32)

def cutout(folder, photo, name):
    # 13 s each, so they are kept
    kept = folder/'cuts'/(name+'.webp')
    if kept.exists():
        return Image.open(kept).convert('RGBA')
    t = photo.convert('RGB')
    t.thumbnail((1600, 1600))
    y = ask(net(folder, 'biref'), np.asarray(t.resize((1024, 1024), Image.LANCZOS), np.float32)/255)
    if y.min() < 0 or y.max() > 1.001:
        y = 1/(1+np.exp(-y))
    o = t.convert('RGBA')
    o.putalpha(Image.fromarray((y*255).astype(np.uint8)).resize(t.size, Image.LANCZOS))
    kept.parent.mkdir(exist_ok=True)
    o.save(kept, lossless=True, exact=True)
    return o

def largest(photo, thin=0):
    a = np.asarray(photo.split()[3])
    solid = (a > 110).astype(np.uint8)
    disc = lambda n: cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (n, n))
    if thin:
        solid = cv2.morphologyEx(solid, cv2.MORPH_OPEN, disc(thin+1))
    _, ids, stats, _ = cv2.connectedComponentsWithStats(solid)
    keep = (ids == 1+stats[1:, cv2.CC_STAT_AREA].argmax()).astype(np.uint8)
    keep = cv2.dilate(keep, disc(max(3, thin | 1)))
    o = photo.copy()
    o.putalpha(Image.fromarray(a*keep))
    return o

def load(folder, item):
    t = Image.open(folder/item['file'])
    if 'crop' in item:
        t = t.crop(tuple(round(f*s) for f, s in zip(item['crop'], t.size*2)))
    t = largest(cutout(folder, t, item['id']) if item.get('cut') else t.convert('RGBA'), item.get('thin', 0))
    t = t.crop(t.split()[3].point(lambda v: 255*(v > 110)).getbbox())
    k = .93*WORK/max(t.size)
    t = t.convert('RGBa').resize((round(t.width*k), round(t.height*k)), Image.LANCZOS).convert('RGBA')
    q = Image.new('RGBA', (WORK, WORK))
    q.paste(t, ((WORK-t.width)//2, (WORK-t.height)//2))
    a = np.asarray(q).astype(np.float32)/255
    a[..., 3] = np.clip((a[..., 3]-.22)/.7, 0, 1)  # drops the soft floor shadow, keeps the edge
    return a

def relight(folder, a, glow):
    A = a[..., 3]
    solid = (A > .5).astype(np.float32)
    m = solid > 0
    n = WORK
    own = 0
    if glow:
        hi, lo = a[..., :3].max(2), a[..., :3].min(2)
        step = lambda v, p, q: np.clip((v-p)/(q-p), 0, 1)
        g = step((hi-lo)/(hi+1e-3), .3, .55)*step(hi, .16, .34)*A
        own = g*np.clip(hi*1.05, 0, .92)
        a = a.copy()
        a[..., :3] = a[..., :3]*(1-g[..., None])+(lo*.3)[..., None]*g[..., None]
    rgb = a[..., :3]*A[..., None]+(1-A[..., None])*.75
    d = ask(net(folder, 'depth'), cv2.resize(rgb**.6, (770, 770), interpolation=cv2.INTER_AREA))
    d = cv2.resize(d, (n, n), interpolation=cv2.INTER_CUBIC)
    d = (d-d[m].min())/(np.ptp(d[m])+1e-6)
    soft = lambda v, s: cv2.GaussianBlur(v*solid, (0, 0), s)/(cv2.GaussianBlur(solid, (0, 0), s)+1e-3)
    grad = lambda v, k: [cv2.Sobel(v, cv2.CV_32F, x, 1-x, ksize=5)/128*k for x in (1, 0)]
    gx, gy = grad(soft(d, 5), n)
    # depth is flat near the outline, the distance to it rounds the edge off
    edge = cv2.distanceTransform(solid.astype(np.uint8)*255, cv2.DIST_L2, 5)
    ex, ey = grad(soft(np.minimum(edge, 34), 4)/34, 34)
    N = np.dstack([-gx*.9-ex*1.5, -gy*.9-ey*1.5, np.ones_like(d)])
    N /= np.linalg.norm(N, axis=2, keepdims=True)
    facing = lambda v: N @ (np.float32(v)/np.linalg.norm(v))
    lin = np.clip(a[..., :3], 0, 1)**2.2
    lum = lin @ np.float32([.2126, .7152, .0722])
    # black plastic has no colour to multiply, so it gets some sheen that follows its texture
    sheen = .055*np.clip(lum/(soft(lum, 14)+.012), .25, 2.2)
    key = np.clip(facing((-.55, -.65, .55)), 0, 1)**1.3
    rim = np.clip(facing((-.9, -.1, .25)), 0, 1)**2.5
    base = lin*(.62+.75*key)[..., None]+((sheen*.55+lum*.2)*rim)[..., None]*np.float32([.8, .84, 1])
    base = np.clip(base/(1+.18*base), 0, 1)**(1/2.2)
    # flat fronts stay out of the coloured light and it fades toward the far side
    side = np.clip((facing((.97, -.14, 0))-.1)/.75, 0, 1)**1.7
    xs = np.where(m.any(0))[0]
    ramp = np.clip((np.arange(n)-xs[0])/max(xs[-1]-xs[0], 1), 0, 1)[None]
    light = np.clip((sheen+lum*.4)*side*(.18+.82*ramp**1.2)*2.6, 0, None)**(1/2.2)
    light *= min(1.35, .72/max(np.percentile(light[m], 97), 1e-3))  # same strength on every mic
    return np.dstack([base, A]), np.maximum(np.clip(light, 0, .9)*A, own)

def rendered(folder, name):
    read = lambda f: np.asarray(Image.open(folder/(f+'.png')).convert('RGBA')).astype(np.float32)/255
    a, b = read(name), read(name+'-light')
    light = b[..., :3].max(2)*b[..., 3]
    # cycles lights whole sides, the photos only catch it along the edge
    light = np.clip((light-.05)/.95, 0, 1)**1.35
    return a, np.clip(light, 0, .9)

def save(out, name, base, light):
    byte = lambda v: (np.clip(v, 0, 1)*255).round().astype(np.uint8)
    Image.fromarray(byte(base), 'RGBA').save(out/(name+'.webp'), quality=98)
    w = Image.new('RGBA', light.shape[::-1], (255, 255, 255, 0))
    w.putalpha(Image.fromarray(byte(light), 'L'))
    w.save(out/(name+'-light.webp'), quality=90)

if __name__ == '__main__':
    args = sys.argv[1:]
    renders = '--renders' in args
    folder, out, *only = [a for a in args if a != '--renders']
    folder, out = Path(folder), Path(out)
    out.mkdir(parents=True, exist_ok=True)
    if renders:
        for f in sorted(folder.glob('*-light.png')):
            name = f.name[:-10]
            if not only or name in only:
                save(out, name, *rendered(folder, name))
    else:
        for item in json.loads((folder/'set.json').read_text('utf-8')):
            if not only or item['id'] in only:
                try:
                    save(out, item['id'], *relight(folder, load(folder, item), item.get('glow')))
                except Exception as e:
                    print(item['id'], repr(e))
