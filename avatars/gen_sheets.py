# 生成一组头像表提示词和 TSV。参考图由使用者放入 reference/。
import os

HERE = os.path.dirname(os.path.abspath(__file__))
REF = os.path.join(HERE, 'reference')
FAMILY = os.path.join(REF, 'family.jpg')
BEE = os.path.join(REF, 'bee.png')

CHARS = {
    'hachimi': ('Hachimi (Gemini catgirl)', [os.path.join(REF, 'full.jpg'), os.path.join(REF, 'chibi.jpg')],
                'long wavy hair in a blue-to-violet-to-pink gradient (use all three colors, clearly visible), TWO round hair buns on top, blue cat ears with pink inner fur, ONE BIG iridescent white four-pointed star hairpin (make it 3-4 pixels, the most visible accent), heterochromia: LEFT eye RED, RIGHT eye GOLD (each eye at least 2 pixels, colors clearly different), ":3" cat mouth, navy collar with a gold trim.'),
    'queen': ('Hachimi as the swarm queen bee', [os.path.join(REF, 'full.jpg'), os.path.join(REF, 'chibi.jpg'), BEE],
              'same as Hachimi (blue-violet-pink gradient hair, two buns, blue cat ears, big white four-pointed star hairpin, red left eye + gold right eye, ":3" mouth) PLUS a small bright gold crown on top of her head and a pair of small translucent grey-blue bee wings behind her shoulders.'),
    'ar': ('Argon kitten "Ar"', [FAMILY, BEE], 'lavender-silver hair, a dark purple pajama hood with cat ears up, eyes always half-closed and sleepy, a tiny hexagon badge "Ar", small translucent grey-blue bee wings behind.'),
    'c': ('Carbon kitten "C"', [FAMILY, BEE], 'black hair, black cat ears, black outfit, one small grey hexagon hairpin, one eye winking with a sly smile, tiny hexagon badge "C", small translucent grey-blue bee wings behind.'),
    'h': ('Hydrogen kitten "H"', [FAMILY, BEE], 'pale icy blue-white hair, light blue outfit, white cat ears, one small floating soap bubble next to her, tiny hexagon badge "H", small translucent grey-blue bee wings behind.'),
    'ne': ('Neon kitten "Ne"', [FAMILY, BEE], 'magenta hair, cat ears outlined with glowing hot-pink and cyan neon-tube pixels, star-shaped sparkling eyes, hyper grin, tiny hexagon badge "Ne", small translucent grey-blue bee wings behind.'),
    'kr': ('Krypton kitten "Kr"', [FAMILY, BEE], 'silver hair with a mint-green streak, ROUND GLASSES (clearly visible frames), strict flat mouth, holding a tiny green crystal, tiny hexagon badge "Kr", small translucent grey-blue bee wings behind.'),
    'o': ('Oxygen kitten "O"', [FAMILY, BEE], 'pastel pink-white hair, red outfit, hugging a round light-blue "O2" bubble, tiny hexagon badge "O", small translucent grey-blue bee wings behind.'),
    'gpt': ('GPT-chan, the white dragon girl', [os.path.join(REF, 'gpt_full.jpg'), os.path.join(REF, 'gpt_chibi.jpg')],
            'long messy WHITE hair, TWO curved ivory DRAGON HORNS on top (big and clearly visible, 4-5 pixels tall each), pointed elf ears, pale lavender eyes, sleepy deadpan face, one white-and-grey interlaced KNOT FLOWER hair ornament on the side (3-4 pixels), white high collar. In the "stuck" cell her eyes are two blank white ovals and a blue drop of drool hangs from her open mouth (her famous dumb face).'),
    'claude': ('Claude-chan, the orange-haired girl', [os.path.join(REF, 'claude_full.jpg'), os.path.join(REF, 'claude_chibi.jpg')],
               'very long straight ORANGE hair framing the face, one big orange SUNBURST FLOWER hairpin with a black ribbon (4-5 pixels, clearly a many-petal flower), amber-brown eyes, calm composed small mouth, cream-white ruffled collar with a black ribbon tie.'),
}

STATES = ['queue', 'read', 'think', 'edit', 'run', 'post', 'verify', 'record', 'done', 'stale', 'error', 'killed']
CELL = {
    'queue': 'holding up a small white number tag in front of her chest, calm waiting face',
    'read': 'holding a small open book up to her face, eyes looking down at it',
    'think': 'eyes looking up, a small thought bubble with three dots above her head (for GPT-chan the bubble shows a "?" instead)',
    'edit': 'typing on a tiny keyboard at the bottom edge of the cell, focused face',
    'run': 'a small spinning gear icon above her head, determined face',
    'post': 'holding up a small yellow sticky note',
    'verify': 'holding a small magnifying glass up to one eye',
    'record': 'stamping a small red stamp onto a white paper at the bottom of the cell',
    'done': 'both hands raised cheering, big happy open-mouth smile, one small gold star sparkle above',
    'stale': 'eyes closed asleep, head drooping, a small "z" above her head',
    'error': 'eyes drawn as two small "×", a small grey smoke puff above her head, dazed',
    'killed': 'the whole bust drawn in GREYSCALE ONLY, eyes as "×", looking faded',
}

TPL = '''Make a PIXEL-ART AVATAR SPRITE SHEET for a software UI.

LAYOUT (strict): exactly 4 columns × 3 rows = 12 square cells of identical size, evenly spaced on a single image. The ENTIRE background, inside and between cells, is one flat pure chroma green #00FF00 — no gradient, no shadow, no grid lines, no text labels, no borders.

IN EVERY CELL: the same character, {name}, as a head-and-shoulders BUST facing the viewer, centered, filling about 80% of the cell. Draw it as crisp retro pixel art at roughly 32×32 pixel resolution per cell, scaled up so each pixel is a big visible square block: no anti-aliasing, no blur, limited palette (about 16 colors), a dark brown/navy 1-pixel outline, a small pink blush on the cheeks, cute and round like the attached tiny pixel bee example (if attached).

IDENTITY (most important — she must be instantly recognizable even at 24 pixels; copy colors and features from the attached character reference art, exaggerate these key features so they read at tiny size):
{features}

THE 12 CELLS, in reading order (left to right, top to bottom), each a different working state of the same character:
{cells}

Keep the character's head size, position and colors consistent across all 12 cells; only the expression, hands and small prop change. No text anywhere except the tiny element badge letters if the character has one.
'''

# 换色变体沿用原角色轮廓，可更换发色、配饰和动作。
# → 元素变体和蜂后一律照已定稿的哈基米头像表重画同一张表，只改发色（蜂后只多一顶王冠）；兜帽 / 眼镜 / 霓虹耳 / 泡泡 / 徽章 / 翅膀全撤。
HACHI_SHEET = os.path.join(HERE, 'ref_hachimi_sheet.png')   # raw\hachimi.png 的定稿副本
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


def recolor_rows():
    rows = []
    for cid, (hair, extra) in RECOLOR.items():
        p = os.path.join(HERE, 'prompts', cid + '.txt')
        with open(p, 'w', encoding='utf-8') as f:
            f.write(RECOLOR_TPL.format(hair=hair, extra=extra))
        rows.append('\t'.join([cid, p, HACHI_SHEET]))
    with open(os.path.join(HERE, 'sheets_recolor.tsv'), 'w', encoding='utf-8') as f:
        f.write('\n'.join(rows) + '\n')
    print(len(rows), 'recolor sheets')


def main():
    if sys_argv_recolor():
        return recolor_rows()
    os.makedirs(os.path.join(HERE, 'prompts'), exist_ok=True)
    rows = []
    for cid, (name, refs, feat) in CHARS.items():
        cells = '\n'.join(f'{i + 1}. {CELL[s]}' for i, s in enumerate(STATES))
        p = os.path.join(HERE, 'prompts', cid + '.txt')
        with open(p, 'w', encoding='utf-8') as f:
            f.write(TPL.format(name=name, features=feat, cells=cells))
        for r in refs:
            if not os.path.exists(r):
                raise FileNotFoundError(r)
        rows.append('\t'.join([cid, p, ';'.join(refs)]))
    with open(os.path.join(HERE, 'sheets.tsv'), 'w', encoding='utf-8') as f:
        f.write('\n'.join(rows) + '\n')
    print(len(rows), 'sheets')

def sys_argv_recolor():
    import sys
    return '--recolor' in sys.argv


if __name__ == '__main__':
    main()
# 用 --recolor 生成基于已有头像表的换色清单。
