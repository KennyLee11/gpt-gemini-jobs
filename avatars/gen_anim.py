# 为每种工作状态生成多帧动画提示词。
# 原生图（raw_hi\<角色>.png，精细版第 1 帧）当参考，每个角色再生成第 2、3、4 帧三张表；面板 4 帧循环（每帧约 0.25 秒）。
# 每帧只改该状态的一处小动作（见 STEPS），其余像素保持不变；切图时 4 帧共用第 1 帧的裁切框，不抖。
# 用法：python gen_anim.py → prompts_anim\*.txt、anim.tsv（名字 <角色>_f2 / _f3 / _f4，出到 raw_hi_f\）。
import os

HERE = os.path.dirname(os.path.abspath(__file__))
CHARS = ['hachimi', 'queen', 'ar', 'c', 'h', 'ne', 'kr', 'o', 'gpt', 'claude']
STATES = ['queue', 'read', 'think', 'edit', 'run', 'post', 'verify', 'record', 'done', 'stale', 'error', 'killed']
# 每个状态：第 2、3、4 帧相对第 1 帧（附图）的变化
STEPS = {
    'queue':  ['the number tag tilts slightly to her left', 'she blinks: eyes closed as two short curved lines, tag level', 'the number tag tilts slightly to her right'],
    'read':   ['the right page of the book starts lifting up', 'the page is standing straight up in the middle of the book, mid-flip', 'the page has landed on the left side; her eyes moved to the new right page'],
    'think':  ['in the thought bubble only the FIRST dot is big and bright, the other two small', 'only the MIDDLE dot is big and bright', 'only the LAST dot is big and bright (for GPT-chan: the "?" tilts left, upright, right across frames 2-4)'],
    'edit':   ['her left hand presses a key (pressed hand 1 pixel lower), right hand lifted', 'both hands lifted 1 pixel above the keys', 'her right hand presses a key, left hand lifted, one tiny white key-press spark'],
    'run':    ['the gear above her head is rotated 15 degrees clockwise', 'the gear is rotated 30 degrees clockwise', 'the gear is rotated 45 degrees clockwise and the little arrows moved further around'],
    'post':   ['the sticky note is raised 2 pixels higher', 'the sticky note is raised 4 pixels higher and tilted, like a small wave', 'she blinks (eyes closed as two short curved lines), note back at 2 pixels higher'],
    'verify': ['the magnifying glass moved 3 pixels to her left', 'the magnifying glass is back in the middle with a bright white glint on the lens', 'the magnifying glass moved 3 pixels to her right'],
    'record': ['the stamp is lifted a little off the paper', 'the stamp is lifted high above the paper', 'the stamp is pressed down again and the paper shows a red stamp mark'],
    'done':   ['arms raised a little higher, the gold star sparkle a bit bigger', 'arms at the highest point, mouth wider, the star moved to the other side of her head', 'arms slightly lower again, two tiny extra sparkles around the star'],
    'stale':  ['the "z" floated 3 pixels higher', 'the "z" floated 6 pixels higher and a second small "z" appeared below it', 'the first "z" is fading at the top, the second "z" floated up (if she has a drool drop, it is a little longer)'],
    'error':  ['the grey smoke puff floated 3 pixels higher and changed shape', 'the smoke puff floated 6 pixels higher, a second small puff appears', 'the first puff is fading at the top, the second puff floated up'],
    'killed': ['NO change at all — identical to the attached frame 1', 'NO change at all', 'NO change at all'],
}
TPL = '''This is ANIMATION FRAME {k} of 4 of the attached pixel-art avatar sprite sheet (the attached image is frame 1).

Redraw the attached sheet EXACTLY — same 4 columns × 3 rows layout, same cell sizes and positions, same character in exactly the same place in every cell, same pixel size and style, same colors, same hair, same outline, same flat pure chroma green #00FF00 background — with ONLY the small change listed for each cell, so that playing frames 1→2→3→4 in a loop makes a tiny smooth animation:
{cells}

Everything not mentioned must stay pixel-for-pixel the same (head position, body, hair shape, accessories, expression unless the change says otherwise). No text, no labels, no borders.
'''


def main():
    os.makedirs(os.path.join(HERE, 'prompts_anim'), exist_ok=True)
    os.makedirs(os.path.join(HERE, 'raw_hi_f'), exist_ok=True)
    rows = []
    for k in (2, 3, 4):
        cells = '\n'.join(f'{i + 1}. {STEPS[s][k - 2]}' for i, s in enumerate(STATES))
        p = os.path.join(HERE, 'prompts_anim', f'f{k}.txt')
        with open(p, 'w', encoding='utf-8') as f:
            f.write(TPL.format(k=k, cells=cells))
        for cid in CHARS:
            ref = os.path.join(HERE, 'ref_a_hi', cid + '.png')
            rows.append('\t'.join([f'{cid}_f{k}', p, ref]))
    with open(os.path.join(HERE, 'anim.tsv'), 'w', encoding='utf-8') as f:
        f.write('\n'.join(rows) + '\n')
    print(len(rows), 'animation sheets')


if __name__ == '__main__':
    main()
# 先确保 ref_a_hi\<角色>.png 存在（raw_hi 缩到 1600 以内，chain_anim.ps1 会做）
