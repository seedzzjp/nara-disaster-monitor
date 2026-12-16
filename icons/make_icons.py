# PWA用PNGアイコン生成（外部ライブラリ不要）
import zlib, struct, math, os

def png(path, size):
    bg = (8, 18, 30); blue = (31, 111, 235); green = (46, 160, 67); amber = (255, 176, 32)
    s = size / 512.0
    wave = [(96,300),(176,300),(206,210),(246,360),(286,170),(320,300),(416,300)]
    def seg_dist(px, py, a, b):
        ax, ay = a; bx, by = b
        dx, dy = bx-ax, by-ay
        t = max(0, min(1, ((px-ax)*dx+(py-ay)*dy)/(dx*dx+dy*dy)))
        return math.hypot(px-(ax+t*dx), py-(ay+t*dy))
    rows = []
    for y in range(size):
        row = bytearray([0])
        for x in range(size):
            px, py = x/s, y/s
            c = bg
            r = math.hypot(px-256, py-256)
            if abs(r-170) < 10: c = blue
            elif abs(r-110) < 8: c = green
            if min(seg_dist(px, py, wave[i], wave[i+1]) for i in range(len(wave)-1)) < 11: c = amber
            row += bytes(c)
        rows.append(bytes(row))
    raw = b''.join(rows)
    def chunk(t, d):
        return struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t+d) & 0xffffffff)
    data = b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', size, size, 8, 2, 0, 0, 0)) \
        + chunk(b'IDAT', zlib.compress(raw, 9)) + chunk(b'IEND', b'')
    with open(path, 'wb') as f: f.write(data)

here = os.path.dirname(os.path.abspath(__file__))
png(os.path.join(here, 'icon-192.png'), 192)
png(os.path.join(here, 'icon-512.png'), 512)
print('ok')
