# 把 raw\<角色>.png（4×3 绿底头像表）切成面板用的像素头像。
# 步骤：抠绿底 → 按 4×3 均分 → 每格裁到人物包围盒、补成正方形 → 面积平均缩到 32 / 24 → 压到 16 色 → 透明度二值化。
# 产出：<角色>\<状态>_<48|32|24>.png（第 2 帧加 _b）、avatars.json（{角色: {状态: {"48": uri, "32": uri, "24": uri, "f2": {"48": uri, ...}}}}，f2 = 动画第 2 帧，可能没有）、preview.png（放大总览，验收用）。
# 用法：python cut_sheets.py [角色 ...]（不给 = raw 里全部）
# 种类动作：python -I cut_sheets.py --kinds --colors 48 --sizes 88,68,64,62,38
# 迁移现有头像：python -I cut_sheets.py --index-only（保留 avatars.json）
import base64, io, json, os, re, sys, tempfile
from pathlib import Path
import numpy as np
from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
STATES = ['queue', 'read', 'think', 'edit', 'run', 'post', 'verify', 'record', 'done', 'stale', 'error', 'killed']
COLS, ROWS = 4, 3


def key_green(im):
    """绿底 → 透明；边缘去绿溢色。
    Pillow 12 下用 im.load() 逐像素修改曾触发内存访问异常，因此改用 NumPy 向量运算。"""
    a = np.asarray(im.convert('RGBA'), dtype=np.int16).copy()
    r, g, b = a[..., 0], a[..., 1], a[..., 2]
    bg = (g > 150) & (g > r * 1.35) & (g > b * 1.35)
    rb = np.maximum(r, b)
    spill = ~bg & (g > rb + 30)           # 边缘溢绿：把绿压到红蓝的较大值
    a[..., 1] = np.where(spill, rb, g)
    a[bg] = 0
    return Image.fromarray(a.astype(np.uint8), 'RGBA')


def clean_cell(cell, thin=0.05):
    """去掉邻格碎片。生图里人物常贴着格线，均分切格会吃进相邻格人物底边 / 顶边的一条，
    包围盒被它撑大，切出来头顶多一道黑横线（批次卡 62 很明显）。规则：贴格边（2 像素内）、且垂直该边方向的厚度
    < 格子边长 5% 的连通块，判为碎片清掉；主体、思考泡、道具（不贴边或够厚）都不动。"""
    from scipy import ndimage
    a = np.asarray(cell).copy()
    mask = a[..., 3] > 128
    lab, n = ndimage.label(mask, structure=np.ones((3, 3), bool))
    if n <= 1:
        return cell
    h, w = mask.shape
    hit = False
    for i, sl in enumerate(ndimage.find_objects(lab), 1):
        ys, xs = sl
        th_y, th_x = ys.stop - ys.start, xs.stop - xs.start
        top, bot = ys.start <= 2, ys.stop >= h - 2
        lef, rig = xs.start <= 2, xs.stop >= w - 2
        if ((top or bot) and th_y < h * thin) or ((lef or rig) and th_x < w * thin):
            a[lab == i, 3] = 0
            hit = True
    return Image.fromarray(a, 'RGBA') if hit else cell


def cell_box(cell, margin=0.04):
    """人物包围盒补成正方形，四周留 4%（第 2 帧的道具会挪出一点，两帧共用这个框）。"""
    bbox = cell.getchannel('A').point(lambda v: 255 if v > 128 else 0).getbbox()
    if not bbox:
        raise ValueError('这一格是空的（没有抠出人物）')
    x0, y0, x1, y1 = bbox
    side = int(max(x1 - x0, y1 - y0) * (1 + 2 * margin))
    cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
    return (int(cx - side / 2), int(cy - side / 2), int(cx - side / 2) + side, int(cy - side / 2) + side)


COLORS = 20   # --colors 可增加调色板大小，例如精细版用 48 色。


HEAD_MAX = 38      # 该尺寸及以下只裁头肩，保留小尺寸下的面部细节。
HEAD_FRAC = .72    # 对比过 1.0 / 0.72 / 0.62：0.62 切掉下巴，0.72 刚好头 + 肩线 + 头顶标记（z、思考泡、王冠）


def head_box(box):
    side = box[2] - box[0]
    s2 = int(side * HEAD_FRAC)
    x0 = (box[0] + box[2]) // 2 - s2 // 2
    return (x0, box[1], x0 + s2, box[1] + s2)


def cell_sprite(cell, size, box=None):
    box = box or cell_box(cell)
    if size <= HEAD_MAX:
        box = head_box(box)
    side = box[2] - box[0]
    sq = Image.new('RGBA', (side, side), (0, 0, 0, 0))
    sq.paste(cell.crop(box), (0, 0))
    # 第二版：面积平均会把龙角、异色瞳这类 1～2 格的特征抹掉 → 先在原尺寸上压 COLORS 色，再每块取“出现最多的颜色”（多数是透明就透明），保住硬边
    pal_img = sq.convert('RGB').quantize(colors=COLORS, method=Image.MEDIANCUT, dither=Image.NONE)
    pal = np.array(pal_img.getpalette()[:256 * 3], dtype=np.uint8).reshape(-1, 3)
    # 用 NumPy 处理像素块：第 o 块 = [int(o·step), int((o+1)·step))，每块取不透明像素里出现最多的颜色；
    # 透明像素多于不透明的 1.2 倍就留透明。
    if side < size:
        raise ValueError(f'裁出来的格子只有 {side} 像素，小于目标尺寸 {size}，原图分辨率不够')
    idx = np.asarray(pal_img, dtype=np.int64)
    opaque = np.asarray(sq.getchannel('A')) >= 128
    step = side / size
    starts = np.array([int(o * step) for o in range(size)])
    blk = np.searchsorted(starts, np.arange(side), side='right') - 1   # 像素坐标 → 块号
    cell_id = blk[:, None] * size + blk[None, :]                          # [y, x] → oy·size + ox
    k = len(pal)
    key = cell_id[opaque] * k + idx[opaque]
    counts = np.bincount(key, minlength=size * size * k).reshape(size * size, k)
    clear = np.bincount(cell_id[~opaque], minlength=size * size)
    solid = counts.sum(axis=1)
    keep = (solid > 0) & ~(clear > solid * 1.2)
    # 平票规则同旧版：次数一样多时取块内按行先扫到的那个颜色（旧版 dict 按出现顺序、max 取第一个最大值）
    first = np.full(size * size * k, side * side, dtype=np.int64)
    np.minimum.at(first, key, np.flatnonzero(opaque.ravel()))
    score = counts.astype(np.int64) * (side * side + 1) - first.reshape(size * size, k)
    rgba = np.zeros((size * size, 4), dtype=np.uint8)
    rgba[keep, :3] = pal[score[keep].argmax(axis=1)]
    rgba[keep, 3] = 255
    return Image.fromarray(rgba.reshape(size, size, 4), 'RGBA')


def data_uri(im):
    buf = io.BytesIO()
    im.save(buf, 'PNG', optimize=True)
    return 'data:image/png;base64,' + base64.b64encode(buf.getvalue()).decode()


def write_atomic(path, content):
    path = Path(path)
    tmp = None
    try:
        with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
            tmp = Path(f.name)
            f.write(content)
        os.replace(tmp, path)
    finally:
        if tmp is not None:
            tmp.unlink(missing_ok=True)


def write_avatar_index(data, root):
    """从同一份头像数据发布 PNG，再发布路径清单。已有同像素的 PNG 直接复用。"""
    root = Path(root)
    index = {}

    def sizes_index(sizes, stem, frame=''):
        result = {}
        for size, uri in sizes.items():
            if not re.fullmatch(r'[0-9]+', size) or not isinstance(uri, str):
                continue
            prefix = 'data:image/png;base64,'
            if not uri.startswith(prefix):
                continue
            rel = f'{stem}_{size}{frame}.png'
            file = root / rel
            png = base64.b64decode(uri[len(prefix):], validate=True)
            if file.is_file():
                current = file.read_bytes()
                if current == png:
                    result[size] = './' + rel
                    continue
                try:
                    with Image.open(io.BytesIO(png)) as expected, Image.open(io.BytesIO(current)) as existing:
                        if expected.size == existing.size and expected.convert('RGBA').tobytes() == existing.convert('RGBA').tobytes():
                            result[size] = './' + rel
                            continue
                except OSError:
                    pass
            file.parent.mkdir(parents=True, exist_ok=True)
            write_atomic(file, png)
            result[size] = './' + rel
        return result

    def state_index(variants, stem):
        result = sizes_index(variants, stem)
        for frame in ('f2', 'f3', 'f4'):
            if isinstance(variants.get(frame), dict):
                files = sizes_index(variants[frame], stem, '_' + frame)
                if files:
                    result[frame] = files
        return result

    def valid_key(key):
        return re.fullmatch(r'[a-z0-9_-]+', key, re.I)

    for cid, states in data.items():
        if not valid_key(cid):
            continue
        char = {
            state: state_index(variants, f'{cid}/{state}')
            for state, variants in states.items() if state in STATES
        }
        if 'kinds' in states:
            char['kinds'] = {
                kind: {state: state_index(variants, f'{cid}/kinds/{kind}_{state}')
                       for state, variants in actions.items() if state in STATES}
                for kind, actions in states['kinds'].items() if valid_key(kind)
            }
        index[cid] = char
    write_atomic(root / 'avatars_index.json', json.dumps(index, separators=(',', ':')).encode('utf-8'))


def save_avatars(data, path):
    write_atomic(path, json.dumps(data, ensure_ascii=False).encode('utf-8'))
    write_avatar_index(data, Path(path).parent)


def cell_rect(i, w, h):
    c, r = i % COLS, i // COLS
    return (c * w // COLS, r * h // ROWS, (c + 1) * w // COLS, (r + 1) * h // ROWS)


def kind_sheet(path, size=None):
    with Image.open(path) as im:
        return key_green(im if size is None else im.resize(size, Image.NEAREST))


def cut_kinds(args, sizes, path):
    import runpy

    # -I 下脚本目录不在 sys.path；读取同目录生成脚本的格序。
    layout = runpy.run_path(os.path.join(HERE, 'gen_kinds.py'))
    sheets, cells = layout['ALL_SHEETS'], layout['CELLS']
    raw = Path(HERE, args.src or 'raw_kind')
    frames = Path(HERE, args.anim_dir or 'raw_kind_f')
    want = args.chars or sorted({
        f.stem.rsplit('_', 1)[0] for sheet in sheets for f in raw.glob(f'*_{sheet}.png')
    })
    updates = {}
    for cid in want:
        kinds = {}
        for sheet_key in sheets:
            stem = f'{cid}_{sheet_key}'
            src = raw / (stem + '.png')
            if not src.is_file():
                continue
            sheet = kind_sheet(src)
            layers = {None: sheet}
            for n in (2, 3, 4):
                frame = frames / f'{stem}_f{n}.png'
                if frame.is_file():
                    layers[f'f{n}'] = kind_sheet(frame, sheet.size)
            for i, (kind, state) in enumerate(cells[sheet_key]):
                rect = cell_rect(i, *sheet.size)
                cell = clean_cell(sheet.crop(rect))
                try:
                    box = cell_box(cell)
                except ValueError:
                    print(f'{src.name}: {kind}/{state} 空格，跳过', file=sys.stderr)
                    continue
                sprites = {}
                for key, layer in layers.items():
                    img = cell if key is None else clean_cell(layer.crop(rect))
                    variants = {}
                    for size in sizes:
                        sprite = cell_sprite(img, size, box)
                        if sprite.getbbox():
                            variants[str(size)] = data_uri(sprite)
                    if key is None:
                        sprites.update(variants)
                    elif variants:
                        sprites[key] = variants
                if any(key.isdigit() for key in sprites):
                    kinds.setdefault(kind, {})[state] = sprites
        if kinds:
            updates[cid] = kinds

    if updates:
        with open(path, encoding='utf-8') as f:
            data = json.load(f)
        for cid, kinds in updates.items():
            existing = data.setdefault(cid, {}).setdefault('kinds', {})
            for kind, actions in kinds.items():
                existing.setdefault(kind, {}).update(actions)
        save_avatars(data, path)
    print('ok kinds', {cid: len(kinds) for cid, kinds in updates.items()}, '->', path)


def main():
    # 加 --src / --src-b / --sizes。精细版：--src raw_hi --src-b raw_hi_b --sizes 88,64,44,32
    #（44 / 32 是 1 倍屏，88 / 64 是 2 倍屏；面板按 devicePixelRatio 挑，让一个画像素对上一个屏幕像素）
    import argparse
    ap = argparse.ArgumentParser()
    ap.add_argument('chars', nargs='*')
    ap.add_argument('--src')
    ap.add_argument('--src-b', default='raw_b')
    modes = ap.add_mutually_exclusive_group()
    modes.add_argument('--kinds', action='store_true')
    modes.add_argument('--index-only', action='store_true', help='从现有 avatars.json 发布 PNG 和路径清单')
    ap.add_argument('--sizes', default='48,32,24')
    ap.add_argument('--anim-dir', default='')   # 多帧动画 <角色>_f2/_f3/_f4.png → 键 f2/f3/f4
    ap.add_argument('--colors', type=int, default=20)   # 每格先压的颜色数，越大明暗层次越细
    a = ap.parse_args()
    global COLORS
    COLORS = a.colors
    sizes = [int(s) for s in a.sizes.split(',')]
    path = os.path.join(HERE, 'avatars.json')
    if a.index_only:
        with open(path, encoding='utf-8') as f:
            write_avatar_index(json.load(f), HERE)
        return
    if a.kinds:
        cut_kinds(a, sizes, path)
        return
    raw = os.path.join(HERE, a.src or 'raw')
    want = a.chars or sorted(os.path.splitext(f)[0] for f in os.listdir(raw) if f.endswith('.png'))
    data = json.load(open(path, encoding='utf-8')) if os.path.exists(path) else {}
    rows = []
    for cid in want:
        sheet = key_green(Image.open(os.path.join(raw, cid + '.png')))
        w, h = sheet.size
        # 第 2 帧（<src-b>\<角色>.png，有就切）：缩到和第 1 帧同尺寸，每格沿用第 1 帧的裁切框，两帧对齐不抖
        extras = []   # [(键, 表)]：多帧动画优先，否则退回旧的单张第 2 帧
        if a.anim_dir:
            for k in (2, 3, 4):
                fk = os.path.join(HERE, a.anim_dir, f'{cid}_f{k}.png')
                if os.path.exists(fk):
                    extras.append((f'f{k}', key_green(Image.open(fk).resize((w, h), Image.NEAREST))))
        if not extras:
            fb = os.path.join(HERE, a.src_b, cid + '.png')
            if os.path.exists(fb):
                extras.append(('f2', key_green(Image.open(fb).resize((w, h), Image.NEAREST))))
        kinds = data.get(cid, {}).get('kinds')
        data[cid] = {} if kinds is None else {'kinds': kinds}
        row = []
        for i, st in enumerate(STATES):
            rect = cell_rect(i, w, h)
            cell = clean_cell(sheet.crop(rect))
            box = cell_box(cell)
            data[cid][st] = {}
            sprites = []
            for size in sizes:
                sp = cell_sprite(cell, size, box)
                sprites.append(sp)
                data[cid][st][str(size)] = data_uri(sp)
            if st != 'killed':
                for key, sheet_x in extras:
                    cell_x = clean_cell(sheet_x.crop(rect))
                    data[cid][st][key] = {}
                    for size in sizes:
                        sp = cell_sprite(cell_x, size, box)
                        data[cid][st][key][str(size)] = data_uri(sp)
            row.append(sprites)
        rows.append((cid, row))
    save_avatars(data, path)
    # 验收总览：每档尺寸按实物大小 × 2 画，浅底，一档一栏
    S = 2
    colw = [z * S for z in sizes]
    W = sum(len(STATES) * c + 24 for c in colw)
    prev = Image.new('RGBA', (W, len(rows) * max(sizes) * S + 16), (238, 232, 216, 255))
    for j, (cid, row) in enumerate(rows):
        x = 8
        for z, c in enumerate(colw):
            for i, sps in enumerate(row):
                prev.alpha_composite(sps[z].resize((c, c), Image.NEAREST), (x + i * c, 8 + j * max(sizes) * S))
            x += len(STATES) * c + 24
    prev.save(os.path.join(HERE, 'preview.png'))
    print('ok', [c for c, _ in rows], '->', path)


if __name__ == '__main__':
    main()
