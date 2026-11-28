# 为各任务种类和阶段生成后续动画帧提示词。
# 参考 = raw_kind\<角色>_<表>.png（第 1 帧，k1～k6），每张再生成第 2、3、4 帧 → raw_kind_f\<角色>_<表>_f2/_f3/_f4.png。
# 格序、道具都来自 gen_kinds.py 的 CELLS / KINDS / STAGES（唯一来源，别在这里另抄一份）。
# 每格只按阶段做一个小循环动作（STEPS），其余像素不动；cut_sheets --kinds 切图时 4 帧共用第 1 帧裁切框，不抖。
# 用法：python -I gen_kinds_anim.py [角色 ...] → prompts_kind_anim\*.txt、kinds_anim.tsv
# 切图：python -I cut_sheets.py --kinds --colors 48 --sizes 88,68,64,62,38（默认就读 raw_kind_f）
import os, runpy, sys

HERE = os.path.dirname(os.path.abspath(__file__))
L = runpy.run_path(os.path.join(HERE, 'gen_kinds.py'), run_name='gen_kinds_layout')
CELLS, KINDS, STAGES, ALL_SHEETS = L['CELLS'], L['KINDS'], L['STAGES'], L['ALL_SHEETS']
CHARS = ['hachimi', 'queen', 'ar', 'c', 'h', 'ne', 'kr', 'o', 'gpt', 'claude']
STAGE_IDX = {'read': 0, 'think': 1, 'verify': 2, 'done': 3}

# 每个阶段的第 2、3、4 帧（相对附图第 1 帧）；{what} = 这一格她在做的事 / 拿的东西
STEPS = {
    'edit':   ['mid-action: her hands and the {what} move about 2 pixels forward', 'hands pull back 1 pixel and a tiny white motion spark appears next to the {what}', 'her hands and the {what} move about 2 pixels the other way'],
    'run':    ['the {what} tilts or shifts about 2 pixels to her left, one short motion line beside it', 'the {what} is back in place with a tiny white sparkle on it', 'the {what} tilts or shifts about 2 pixels to her right'],
    'read':   ['her eyes move down as if to the next line; the {what} tilts very slightly', 'she blinks: eyes drawn as two short curved lines', 'her eyes move further down; the {what} tilts back'],
    'think':  ['the thought bubble floats up 2 pixels and the picture inside it ({what}) grows slightly', 'the bubble is back in place; her finger taps her chin (finger 1 pixel higher)', 'the bubble floats down 1 pixel and a tiny sparkle appears beside the picture inside it'],
    'verify': ['the {what} and her gaze move about 3 pixels to her left', 'back in the middle, with a tiny bright white glint on the {what}', 'the {what} and her gaze move about 3 pixels to her right'],
    'done':   ['her arms rise a little and the {what} is lifted 2 pixels higher', 'arms at the highest point, mouth a bit wider, one tiny sparkle next to the {what}', 'arms slightly lower again, two tiny sparkles around the {what}'],
}

TPL = '''This is ANIMATION FRAME {k} of 4 of the attached pixel-art avatar sprite sheet (the attached image is frame 1).

Redraw the attached sheet EXACTLY — same 4 columns × 3 rows layout, same cell sizes and positions, same character in exactly the same place in every cell, same props, same pixel size and style, same colors, same hair, same outline, same flat pure chroma green #00FF00 background — with ONLY the small change listed for each cell, so that playing frames 1→2→3→4 in a loop makes a tiny smooth animation:
{cells}

Everything not mentioned must stay pixel-for-pixel the same (head position, body, hair shape, accessories, props, expression unless the change says otherwise). Keep every prop the same size and design as in frame 1. No text, no labels, no borders.
'''


def what_of(kind, st):
    """这一格她在做的事（用 gen_kinds 的原描述，让生图照这一格自己的道具动）。"""
    if st in ('edit', 'run'):
        edit, run = next((e, r) for k, e, r in KINDS if k == kind)
        return edit if st == 'edit' else run
    if st == 'think':   # STAGES 里 think 存的是思考泡里画的东西，不是动作
        return f'resting her chin on her hand, thinking; her thought bubble shows {STAGES[kind][1]}'
    return STAGES[kind][STAGE_IDX[st]]


def main():
    chars = sys.argv[1:] or CHARS
    pdir = os.path.join(HERE, 'prompts_kind_anim')
    os.makedirs(pdir, exist_ok=True)
    os.makedirs(os.path.join(HERE, 'raw_kind_f'), exist_ok=True)
    rows = []
    for sheet in ALL_SHEETS:
        for k in (2, 3, 4):
            cells = '\n'.join(f'{i + 1}. ({kind} · {st}: she is {what_of(kind, st)}) → ' + STEPS[st][k - 2].format(what=('picture in the thought bubble' if st == 'think' else 'item she is holding / using'))
                              for i, (kind, st) in enumerate(CELLS[sheet]))
            p = os.path.join(pdir, f'{sheet}_f{k}.txt')
            with open(p, 'w', encoding='utf-8') as f:
                f.write(TPL.format(k=k, cells=cells))
            for cid in chars:
                ref = os.path.join(HERE, 'raw_kind', f'{cid}_{sheet}.png')
                if not os.path.isfile(ref):
                    raise FileNotFoundError(f'缺第 1 帧参考图：{ref}')
                rows.append('\t'.join([f'{cid}_{sheet}_f{k}', p, ref]))
    with open(os.path.join(HERE, 'kinds_anim.tsv'), 'w', encoding='utf-8') as f:
        f.write('\n'.join(rows) + '\n')
    print(len(rows), 'kind animation sheets -> kinds_anim.tsv')


if __name__ == '__main__':
    main()
