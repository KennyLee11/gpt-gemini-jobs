# 为不同任务种类生成头像状态表提示词。
# 12 个种类 × 2 个动作（edit = 动手、run = 跑起来）= 24 格 = 每个角色 2 张 4×3 表（k1、k2），版式和 raw_hi 精细版一致，cut_sheets 直接能切。
# 第 1 步（base）：hachimi / gpt / claude 三个本体照各自定稿精细版头像表（ref_a_hi\<角色>.png）画新动作 → raw_kind\<角色>_k1.png、_k2.png
# 第 2 步（--recolor）：蜂后 + 六只元素小猫照哈基米的 k1 / k2 只换发色（蜂后只加王冠），规矩同 gen_sheets.py RECOLOR
# 用法：python -I gen_kinds.py → kinds_base.tsv；python -I gen_kinds.py --recolor → kinds_recolor.tsv（需要 raw_kind\hachimi_k1/_k2 已出）
import os, sys

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, 'raw_kind')
PROMPTS = os.path.join(HERE, 'prompts_kind')

# 顺序固定（cut_sheets --kinds 按这个顺序读格子）：k1 = 前 6 种，k2 = 后 6 种；每种两格，先 edit 后 run
KINDS = [
    ('image',    'drawing with a small paintbrush on a tiny easel canvas, focused',
                 'proudly holding up a small framed picture she just finished, beaming'),
    ('render',   'snapping a small black-and-white film clapperboard shut',
                 'hugging a small film reel while staring at a tiny monitor screen'),
    ('review',   'ticking a red check mark on a small sheet of paper with a red pen',
                 'holding a magnifying glass between two tiny pictures, comparing them'),
    ('write',    'chewing the end of a pencil above a small sheet of manuscript paper',
                 'flipping the pages of a thick little notebook'),
    ('research', 'spinning a tiny desk globe with one finger, curious',
                 'hugging a small stack of books with a brown kraft-paper file folder on top'),
    ('audio',    'wearing big over-ear headphones, pushing a slider on a tiny mixing desk',
                 'singing / speaking into a small standing microphone, eyes closed'),
    ('data',     'pointing at a tiny whiteboard with a simple bar chart on it',
                 'tapping quickly on a small calculator'),
    ('motion',   'posing a small wooden artist mannequin doll with both hands',
                 'flicking through a small flip-book (motion blur lines on the pages)'),
    ('ui',       'fitting a small window-shaped block into a grid, like a puzzle piece',
                 'gesturing at a tiny screen that shows a mouse cursor'),
    ('law',      'leafing through a thick red law book',
                 'tapping a small wooden judge gavel on its block'),
    ('cut',      'snipping a strip of film with small scissors',
                 'watching a tiny video-editing timeline bar with colored clips'),
    ('ship',     'taping shut a small cardboard parcel box',
                 'carrying the taped cardboard box in both arms, about to hand it over'),
]
SHEETS = {'k1': KINDS[:6], 'k2': KINDS[6:]}

# → 每个种类再加 4 个阶段：read（读这一行的材料）、think（托腮 + 思考泡里画这一行的标志物）、verify（这一行的验收方式）、done（举着这一行的成品）。
# k3～k6：每张 3 行 = 3 个种类，4 列 = read / think / verify / done。queue / post / record / stale / error / killed 仍通用，不分种类。
STAGES = {   # 种类: (read, think 泡里画的东西, verify, done)
    'image':    ('holding up a small reference photo card, studying it',
                 'a tiny paintbrush and color palette',
                 'holding a small canvas at arm\'s length with one eye closed, thumb raised to measure like a painter',
                 'proudly showing a small framed painting with a gold ribbon rosette on the frame'),
    'render':   ('reading a small storyboard strip of 3 sketch panels',
                 'a tiny film reel',
                 'peering at a tiny monitor through a magnifying glass',
                 'holding up a finished film reel tied with a red ribbon bow'),
    'review':   ('leafing through a small stack of papers to be checked',
                 'a big red check mark',
                 'bringing down a red rubber stamp onto a paper',
                 'holding up a paper with a big red check mark and a red seal, smiling'),
    'write':    ('looking at a tiny corkboard covered with colorful sticky notes',
                 'a tiny pencil',
                 'running one finger line by line down a sheet of manuscript, concentrating',
                 'holding up a neatly stapled small manuscript, satisfied'),
    'research': ('looking at a small map through a magnifying glass',
                 'a tiny globe',
                 'comparing two open books side by side',
                 'holding up an index card with a green check mark, confident'),
    'audio':    ('reading a small sheet of music notes',
                 'a tiny musical note',
                 'eyes closed, one hand cupping a big headphone ear-cup, the other index finger raised, listening carefully',
                 'holding up a small black vinyl record, happy'),
    'data':     ('reading a long strip of printout paper with numbers',
                 'a tiny bar chart',
                 'holding a small ruler against a little line chart',
                 'holding up a small chart with a big green upward arrow, cheering'),
    'motion':   ('looking at a small card with stick-figure pose drawings',
                 'a tiny stick figure in a running pose',
                 'holding the wooden mannequin doll next to the pose card, comparing',
                 'the wooden mannequin doll standing on her open palm in a heroic pose'),
    'ui':       ('studying a small wireframe sketch on paper',
                 'a tiny app window',
                 'looking at a tiny screen through a magnifying glass',
                 'holding up a small window-shaped card with a green check mark'),
    'law':      ('reading a brown kraft-paper case file folder',
                 'tiny balance scales of justice',
                 'holding small balance scales in one hand, weighing carefully',
                 'holding up a judgment paper with a big red round seal'),
    'cut':      ('looking at a row of tiny film thumbnail frames',
                 'tiny scissors',
                 'leaning in to a tiny screen showing one highlighted clip',
                 'holding up a finished video cassette with a gold star sticker'),
    'ship':     ('reading a small checklist clipboard',
                 'a tiny cardboard box',
                 'ticking the checklist while looking at the taped box',
                 'waving goodbye to the taped cardboard box as it flies away on tiny white wings'),
}
STAGE_SHEETS = {'k3': ['image', 'render', 'review'], 'k4': ['write', 'research', 'audio'],
                'k5': ['data', 'motion', 'ui'], 'k6': ['law', 'cut', 'ship']}
STAGE_ORDER = ['read', 'think', 'verify', 'done']

# 唯一的格子对照表（cut_sheets --kinds 和面板都按这个读）：表名 → 12 格依次的 (种类, 状态键)
CELLS = {sh: [(k, st) for k, _, _ in SHEETS[sh] for st in ('edit', 'run')] for sh in SHEETS}
CELLS.update({sh: [(k, st) for k in ks for st in STAGE_ORDER] for sh, ks in STAGE_SHEETS.items()})
ALL_SHEETS = ['k1', 'k2', 'k3', 'k4', 'k5', 'k6']

BASE = ['hachimi', 'gpt', 'claude']

BASE_TPL = '''Make a NEW pixel-art avatar sprite sheet of the SAME character as the attached sheet, in EXACTLY the same art style.

COPY FROM THE ATTACHED SHEET (most important): the character's face, eyes and eye colors, hair shape and colors, ears / horns, hair accessories, outfit and collar, the head-and-shoulders bust framing, the head size and position inside each cell, the dark 1-pixel outline, the palette, and the pixel resolution (about 96×96 pixels per cell, crisp square pixels, no anti-aliasing, no blur, no painterly gradients).

LAYOUT (strict): exactly 4 columns × 3 rows = 12 square cells of identical size, evenly spaced, same as the attached sheet. The ENTIRE background, inside and between cells, is one flat pure chroma green #00FF00 — no gradient, no shadow, no grid lines, no borders, no text labels.

ONLY the hands, the small prop and the expression change. Props must be small, simple and readable at tiny size, held in front of the chest with both hands in the frame. Do not change her design.

THE 12 CELLS, in reading order (left to right, top to bottom):
{cells}
'''

RECOLOR = {
    'queen': ('keep the hair colors exactly as they are (blue-to-violet-to-pink)', 'ADD ONLY a small bright gold crown on top of her head in every cell (nothing else new: no wings).'),
    'ar': ('lavender-silver hair (pale lavender with silver-grey highlights)', ''),
    'c': ('glossy black hair (near-black with dark blue-grey highlights)', ''),
    'h': ('pale icy blue-white hair (very light blue with white highlights)', ''),
    'ne': ('vivid magenta / hot-pink hair', ''),
    'kr': ('silver hair with a soft mint-green tint', ''),
    'o': ('pastel pink-white hair (light pink with white highlights)', ''),
}
RECOLOR_TPL = '''Redraw the attached pixel-art avatar sprite sheet EXACTLY: same 4 columns × 3 rows layout, same 12 cells in the same order, same poses, same expressions, same props, same pixel-art style and resolution, same flat pure chroma green #00FF00 background, same outline, same face, same cat ears, same two hair buns, same big white four-pointed star hairpin, same heterochromia (red left eye, gold right eye), same ":3" mouth, same navy-and-white outfit.

THE ONLY CHANGE: recolor her hair to {hair}. Recolor the hair only — the hair shape, buns and strands stay identical; ears keep their current colors (outer ear may follow the new hair color, inner ear stays pink). {extra}

Do not add or remove anything else. No text, no labels, no borders.
'''


def cells_of(sheet):
    out, i = [], 1
    if sheet in SHEETS:
        for key, edit, run in SHEETS[sheet]:
            out.append(f'{i}. ({key}, working) {edit}')
            out.append(f'{i + 1}. ({key}, running) {run}')
            i += 2
        return '\n'.join(out)
    # 阶段表：每行一个种类，4 列依次 read / think / verify / done
    for key in STAGE_SHEETS[sheet]:
        read, bubble, verify, done = STAGES[key]
        out.append(f'{i}. ({key}, reading) {read}')
        out.append(f'{i + 1}. ({key}, thinking) chin resting on one hand, eyes looking up, a small white thought bubble above her head with {bubble} drawn inside it')
        out.append(f'{i + 2}. ({key}, checking) {verify}')
        out.append(f'{i + 3}. ({key}, delivered) {done}')
        i += 4
    return '\n'.join(out)


def base_rows(sheets):
    os.makedirs(PROMPTS, exist_ok=True)
    os.makedirs(OUT, exist_ok=True)
    rows = []
    for cid in BASE:
        ref = os.path.join(HERE, 'ref_a_hi', cid + '.png')
        if not os.path.exists(ref):
            raise FileNotFoundError(ref)
        for sh in sheets:
            p = os.path.join(PROMPTS, f'{cid}_{sh}.txt')
            with open(p, 'w', encoding='utf-8') as f:
                f.write(BASE_TPL.format(cells=cells_of(sh)))
            rows.append('\t'.join([f'{cid}_{sh}', p, ref]))
    name = 'kinds_base.tsv' if sheets == list(SHEETS) else 'kinds_base_stages.tsv'
    with open(os.path.join(HERE, name), 'w', encoding='utf-8') as f:
        f.write('\n'.join(rows) + '\n')
    print(len(rows), 'base kind sheets ->', name)


def recolor_rows(sheets):
    rows = []
    for sh in sheets:
        ref = os.path.join(OUT, f'hachimi_{sh}.png')
        if not os.path.exists(ref):
            raise FileNotFoundError('先出哈基米的种类表：' + ref)
        for cid, (hair, extra) in RECOLOR.items():
            p = os.path.join(PROMPTS, f'{cid}_{sh}.txt')
            with open(p, 'w', encoding='utf-8') as f:
                f.write(RECOLOR_TPL.format(hair=hair, extra=extra))
            rows.append('\t'.join([f'{cid}_{sh}', p, ref]))
    name = 'kinds_recolor.tsv' if sheets == list(SHEETS) else 'kinds_recolor_stages.tsv'
    with open(os.path.join(HERE, name), 'w', encoding='utf-8') as f:
        f.write('\n'.join(rows) + '\n')
    print(len(rows), 'recolor kind sheets ->', name)


if __name__ == '__main__':
    # --stages：只出 k3～k6 阶段表（kinds_base_stages.tsv / kinds_recolor_stages.tsv）；不带 = k1、k2
    sheets = list(STAGE_SHEETS) if '--stages' in sys.argv else list(SHEETS)
    recolor_rows(sheets) if '--recolor' in sys.argv else base_rows(sheets)
# 换色：同上，tsv 换 kinds_recolor.tsv，活名 codex_面板头像种类动作_换色
