"""Erzeugt eine Testbibliothek für den Integrationstest (cargo test, Umgebungsvariable P2_TESTLIB).

Aufruf:  python tools/make_testlib.py C:\\Temp\\testlib      (benötigt: pip install pillow)
"""
import datetime
import os
import random
import sys

from PIL import Image, ImageDraw

lib = sys.argv[1] if len(sys.argv) > 1 else 'testlib'
random.seed(1)


def mk(path, w, h, dt, orient=1, color=None):
    color = color or (random.randint(30, 220), random.randint(30, 220), random.randint(30, 220))
    im = Image.new('RGB', (w, h), color)
    d = ImageDraw.Draw(im)
    for _ in range(12):
        x0, y0 = random.randint(0, w), random.randint(0, h)
        d.ellipse([x0, y0, x0 + w // 4, y0 + h // 4], fill=(random.randint(0, 255), random.randint(0, 255), random.randint(0, 255)))
    d.rectangle([0, 0, w // 6, h // 10], fill=(255, 255, 255))
    d.text((10, 10), os.path.basename(path), fill=(0, 0, 0))
    ex = Image.Exif()
    ex[0x0112] = orient
    ex[0x010F] = 'Canon'
    ex[0x0110] = 'EOS 80D'
    ifd = ex.get_ifd(0x8769)
    ifd[0x9003] = dt.strftime('%Y:%m:%d %H:%M:%S')
    ifd[0x829D] = (56, 10)
    ifd[0x8827] = 200
    im.save(path, 'JPEG', quality=88, exif=ex)


base = datetime.datetime(2019, 7, 14, 10, 0, 0)
f1 = os.path.join(lib, '2019 Urlaub Italien')
os.makedirs(f1, exist_ok=True)
for i in range(24):
    mk(os.path.join(f1, f'IMG_{1000 + i}.jpg'), 4000 if i % 3 else 3000, 3000 if i % 3 else 4000,
       base + datetime.timedelta(minutes=37 * i), orient=6 if i == 5 else 1)

f2 = os.path.join(lib, '2021 Garten')
os.makedirs(f2, exist_ok=True)
for i in range(8):
    im = Image.new('RGB', (1200, 900), (40, 120 + i * 10, 60))
    ImageDraw.Draw(im).ellipse([300, 200, 900, 700], fill=(240, 200, 40))
    im.save(os.path.join(f2, f'garten_{i}.png'))

for b in range(10):
    d = os.path.join(lib, 'Perf', f'Batch {b:02d}')
    os.makedirs(d, exist_ok=True)
    for i in range(150):
        mk(os.path.join(d, f'P{b:02d}_{i:04d}.jpg'), 1600, 1200, datetime.datetime(2015 + b % 8, 1 + b % 12, 1 + i % 28, 12, i % 60))

# .picasa.ini wie von Picasa 3 geschrieben
INI = """[Picasa]
name=Urlaub in Italien
description=Sommer 2019 am Gardasee
location=Gardasee
[Contacts2]
53c8b4ab6c3ea3c3=Max Mustermann;;
[.album:2b6b7f29d1e94f3c8a9b2d0e1f3a4b5c]
name=Beste Bilder
token=2b6b7f29d1e94f3c8a9b2d0e1f3a4b5c
date=2019-08-01T10:00:00+02:00
[IMG_1000.jpg]
star=yes
albums=2b6b7f29d1e94f3c8a9b2d0e1f3a4b5c
faces=rect64(3f845bcb59418507),53c8b4ab6c3ea3c3
[IMG_1001.jpg]
filters=crop64=1,199a199ae666e666;bw=1;
[IMG_1002.jpg]
rotate=rotate(1)
star=yes
albums=2b6b7f29d1e94f3c8a9b2d0e1f3a4b5c
[IMG_1003.jpg]
filters=sepia=1;
keywords=Strand,Sonne
"""
with open(os.path.join(f1, '.picasa.ini'), 'w', encoding='utf-8') as f:
    f.write(INI)
print('Testbibliothek erzeugt:', os.path.abspath(lib))
