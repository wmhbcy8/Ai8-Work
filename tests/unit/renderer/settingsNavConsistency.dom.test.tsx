/**
 * 回归测试:设置区的「顺序表」和「明细表」必须同步。
 *
 * 背景(v2.1.78 真实事故):SettingsSider 里有一张顺序表 BUILTIN_TAB_IDS,
 * SettingsPageWrapper 里有一张明细表(图标/文案/路由)。S6 只往顺序表里加了
 * server / environment / migration,忘了补明细表,于是
 *   BUILTIN_TAB_IDS.map((id) => builtinMap[id])
 * 产出 3 个 undefined,后面 `result[i].id` 一读就抛 —— 而 SettingsPageWrapper
 * 是所有设置页的外壳,结果是**整个设置区一起白屏**,不只是新加的那页。
 *
 * 这里守住两件事:
 *   1. 顺序表里的每个 id 都能在明细表里查到,不产生 undefined
 *   2. 渲染顺序与顺序表一致(顺序表存在的意义就是定顺序)
 */
import { describe, expect, it } from 'vitest';

import { getBuiltinSettingsNavItems } from '@/renderer/pages/settings/components/SettingsPageWrapper';
import { BUILTIN_TAB_IDS } from '@/renderer/pages/settings/components/SettingsSider';

/** 只关心 key 本身,不用真跑 i18n */
const stubT = ((key: string) => key) as never;

describe('设置区导航表的一致性', () => {
  it('顺序表里的每个 id 都能在明细表里查到,不产生 undefined', () => {
    const items = getBuiltinSettingsNavItems(true, stubT);
    const found = new Set(items.map((item) => item.id));
    const missing = BUILTIN_TAB_IDS.filter((id) => !found.has(id));
    // 直接点名漏了哪些 id,别让人再去数下标
    expect(missing, `明细表缺少这些入口:${missing.join(', ')}(顺序表里有,明细表里没补)`).toEqual([]);
    expect(items).toHaveLength(BUILTIN_TAB_IDS.length);
  });

  it('渲染顺序与顺序表完全一致', () => {
    const items = getBuiltinSettingsNavItems(true, stubT);
    expect(items.map((item) => item.id)).toEqual([...BUILTIN_TAB_IDS]);
  });

  it('每项都有非空的路由路径', () => {
    const items = getBuiltinSettingsNavItems(true, stubT);
    for (const item of items) {
      expect(typeof item.path).toBe('string');
      expect(item.path.length).toBeGreaterThan(0);
    }
  });
});
