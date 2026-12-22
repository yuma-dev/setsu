"""setsu mix mark: the setsu corners with five wave bars where the star goes. writes assets/setsu/mix-logo.png, main/mix/mix.ico and the standalone window logo"""
import os
from PIL import Image, ImageDraw, ImageFilter
root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
S = 4000  # drawn at 4x of the 1000 unit grid, then scaled down
K = 0.6
corners = Image.open(os.path.join(root, 'assets/setsu/corners.png')).convert('RGBA').resize((S, S), Image.LANCZOS)
bars = Image.new('L', (S, S), 0)
gap = Image.new('L', (S, S), 0)
w, step = 110 * K, 160 * K
for i, h in enumerate([300, 600, 874, 600, 300]):
    x, h = 500 + (i - 2) * step, h * K
    box = [(x - w / 2) * 4, (500 - h / 2) * 4, (x + w / 2) * 4, (500 + h / 2) * 4]
    ImageDraw.Draw(bars).rounded_rectangle(box, radius=w * 2, fill=255)
    # 36 units of clearance around each bar, like the gap around the star
    g = [box[0] - 144, box[1] - 144, box[2] + 144, box[3] + 144]
    ImageDraw.Draw(gap).rounded_rectangle(g, radius=w * 2 + 144, fill=255)
a = corners.getchannel('A')
corners.putalpha(Image.composite(Image.new('L', (S, S), 0), a, gap))
white = Image.new('RGBA', (S, S), (255, 254, 255, 0))
white.putalpha(bars)
mark = Image.alpha_composite(corners, white)
mark.resize((1024, 1024), Image.LANCZOS).save(os.path.join(root, 'assets/setsu/mix-logo.png'))
sizes = [16, 20, 24, 32, 40, 48, 64, 256]
mark.resize((256, 256), Image.LANCZOS).save(os.path.join(root, 'main/mix/mix.ico'), sizes=[(s, s) for s in sizes])
mark.resize((96, 96), Image.LANCZOS).save(os.path.join(root, 'src/renderer/mix/app/logo.png'))
