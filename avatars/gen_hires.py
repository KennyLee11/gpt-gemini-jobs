# 准备高分辨率头像表所需的提示词和参考图。
# 原版每格约 48 个像素 → 精细版每格约 96 个像素。拿各角色已定稿的头像表（raw\<角色>.png）当参考，造型、动作、配色、布局都不变，只把像素画细一倍。
# 出到 raw_hi\<角色>.png；第 2 帧另由 gen_frames.py --hi 照 raw_hi 再画（raw_hi_b\）。
# 用法：python gen_hires.py → prompts_hi\*.txt、sheets_hi.tsv、ref_hi\*.png；出图命令见文件末尾。
import os
from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
CHARS = ['hachimi', 'queen', 'ar', 'c', 'h', 'ne', 'kr', 'o', 'gpt', 'claude']
TPL = '''Redraw the attached pixel-art avatar sprite sheet at TWICE THE PIXEL RESOLUTION.

The attached sheet uses about 48×48 pixels per cell. Redraw it as finer pixel art with about 96×96 pixels per cell: every pixel block is half the size, so eyes, eyelashes, hair strands, hairpins, ears, hands and props get more detail and smoother curves — but it must still clearly be pixel art (crisp square pixels, no anti-aliasing, no blur, no painterly gradients, a dark 1-pixel outline, limited palette of about 24 colors).

Keep EVERYTHING else exactly as in the attached sheet: the same 4 columns × 3 rows layout and cell positions, the same 12 cells in the same order, the same character design, colors, hair, accessories, expressions, poses and props in every cell, the same head size and position inside each cell, and the same flat pure chroma green #00FF00 background everywhere (no gradient, no shadow, no grid lines, no borders, no text labels).
'''


def main():
    for d in ('prompts_hi', 'ref_hi'):
        os.makedirs(os.path.join(HERE, d), exist_ok=True)
    rows = []
    for cid in CHARS:
        im = Image.open(os.path.join(HERE, 'raw', cid + '.png')).convert('RGB')
        im.thumbnail((1600, 1600))
        ref = os.path.join(HERE, 'ref_hi', cid + '.png')
        im.save(ref)
        p = os.path.join(HERE, 'prompts_hi', cid + '.txt')
        with open(p, 'w', encoding='utf-8') as f:
            f.write(TPL)
        rows.append('\t'.join([cid, p, ref]))
    with open(os.path.join(HERE, 'sheets_hi.tsv'), 'w', encoding='utf-8') as f:
        f.write('\n'.join(rows) + '\n')
    print(len(rows), 'hi-res sheets')


if __name__ == '__main__':
    main()
