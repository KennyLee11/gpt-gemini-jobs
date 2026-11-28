# 为每种工作状态生成第二帧提示词。
# 第 2 帧照该角色已定稿的第 1 帧头像表（raw\<角色>.png）重画同一张表，每格只改一处小动作；切图时第 2 帧沿用第 1 帧的裁切框（cut_sheets.py --frames），两帧对齐不抖。
# 用法：python gen_frames.py → prompts_b\*.txt、frames_b.tsv、ref_a\*.png；出图命令见文件末尾。
import os
from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
CHARS = ['hachimi', 'queen', 'ar', 'c', 'h', 'ne', 'kr', 'o', 'gpt', 'claude']
CHANGE = [
    ('queue', 'she blinks: eyes closed as two short curved lines; the number tag tilts slightly'),
    ('read', 'the book page is turned mid-flip (one page lifted in the middle of the book), eyes moved to the other page'),
    ('think', 'the thought bubble dots change: only the middle dot is big and the other two are small (or the "?" tilts the other way)'),
    ('edit', 'her hands swap: the other hand is now pressed down on the keyboard and the first hand is lifted 1 pixel; one tiny key-press spark'),
    ('run', 'the gear above her head is rotated by half a tooth (about 22 degrees) and the little arrows around it moved a bit further around'),
    ('post', 'she blinks (eyes closed as two short curved lines) and the sticky note is raised 1-2 pixels higher'),
    ('verify', 'the magnifying glass moved 2 pixels sideways and its lens shows a small white glint'),
    ('record', 'the stamp is lifted up off the paper, and the paper now shows a small red stamp mark where it pressed'),
    ('done', 'arms raised higher, mouth wider open, the gold star sparkle moved to a different spot and is bigger'),
    ('stale', 'the "z" floated higher and a second smaller "z" appeared below it; her head drooped 1 pixel lower (if she has a drool drop, it is longer)'),
    ('error', 'the grey smoke puff floated higher and changed shape slightly'),
    ('killed', 'NO change at all — identical to frame 1'),
]
TPL = '''This is ANIMATION FRAME 2 of the attached pixel-art avatar sprite sheet (frame 1 is attached).

Redraw the attached sheet EXACTLY — same 4 columns × 3 rows layout, same cell sizes and positions, same character in the same place in every cell, same colors, same hair, same outline, same flat pure chroma green #00FF00 background — with ONLY ONE small change per cell, so that flipping between frame 1 and frame 2 makes a tiny looping animation:
{cells}

Everything not mentioned must stay pixel-for-pixel the same (head position, body, hair shape, accessories). No text, no labels, no borders.
'''


def main():
    # --hi = 照精细版（raw_hi）画第 2 帧，任务表写 frames_hi_b.tsv，出图到 raw_hi_b
    import sys
    hi = '--hi' in sys.argv
    src_dir, ref_dir, tsv = ('raw_hi', 'ref_a_hi', 'frames_hi_b.tsv') if hi else ('raw', 'ref_a', 'frames_b.tsv')
    os.makedirs(os.path.join(HERE, 'prompts_b'), exist_ok=True)
    os.makedirs(os.path.join(HERE, ref_dir), exist_ok=True)
    cells = '\n'.join(f'{i + 1}. {c}' for i, (_, c) in enumerate(CHANGE))
    rows = []
    for cid in CHARS:
        src = os.path.join(HERE, src_dir, cid + '.png')
        ref = os.path.join(HERE, ref_dir, cid + '.png')
        im = Image.open(src).convert('RGB')
        im.thumbnail((1600, 1600))
        im.save(ref)
        p = os.path.join(HERE, 'prompts_b', cid + '.txt')
        with open(p, 'w', encoding='utf-8') as f:
            f.write(TPL.format(cells=cells))
        rows.append('\t'.join([cid, p, ref]))
    with open(os.path.join(HERE, tsv), 'w', encoding='utf-8') as f:
        f.write('\n'.join(rows) + '\n')
    print(len(rows), 'frame-2 sheets')


if __name__ == '__main__':
    main()
# 精细版：python gen_frames.py --hi，再把下面命令里的 raw_b / frames_b.tsv 换成 raw_hi_b / frames_hi_b.tsv
