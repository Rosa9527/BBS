import * as vectorIndex from './vector/index';
import * as vectorStore from './vector/store';
import * as embed from './vector/embed';
import * as rewrite from './vector/rewrite';
import { runVectorRecall, clearRecallInjection } from './vector/recall';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import * as context from '@/st/context';
import type { STMessage, STContext } from '@/st/context';
import * as settings from '@/api/settings';
import * as client from '@/api/client';
import { appendOpToLatestLeaf, deriveMemory, editLeafAt, editLeafFull, storySummaryValid } from './apply';
import { batchBackfill, setFloorOmit, pendingAiFloors, summarizeSelected, syncHiddenNow } from './engine';
import { memory, loadMemory } from './store';
import { createEmptyMemory, MEMORY_KEY } from './types';
import { createNewChatWithCarryover } from './carryover';

const msg = (mes: string, id?: string): STMessage => ({
  name: '角色', is_user: false, is_system: false, mes, swipe_id: 0,
  extra: id ? { bbs_leaf: { id, text: mes + '的摘要', delta: {}, createdAt: 1, swipe: 0, v: 1 } } : {},
});
function chatCtx(chat: STMessage[], id = 'A') {
  return {
    chat, name1: '用户', name2: '角色', getCurrentChatId: () => id,
    chatMetadata: {}, saveChat: vi.fn(async () => { }), saveMetadataDebounced: vi.fn()
  } as unknown as STContext;
}
let current: STContext;
const initialKeep = settings.apiSettings.keepRecent;
const initialVector = settings.apiSettings.vector.enabled;
const initialMin = settings.apiSettings.vector.recall.minAiFloors;
beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(memory, createEmptyMemory());
  settings.apiSettings.keepRecent = 1;
  vi.spyOn(context, 'getContext').mockImplementation(() => current);
  vi.spyOn(settings, 'engineActiveHere').mockReturnValue(true);
  vi.spyOn(settings, 'getChannelForTask').mockReturnValue(null);
  vi.spyOn(client, 'mainApiAvailable').mockReturnValue(true);
  vi.spyOn(context, 'getCheckWorldInfo').mockResolvedValue(null);
});
afterEach(() => {
  settings.apiSettings.keepRecent = initialKeep;
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  settings.apiSettings.vector.enabled = initialVector;
  settings.apiSettings.vector.recall.minAiFloors = initialMin;
});

it('手动合并发出后切换聊天，合并结果不得写入新聊天', async () => {
  current = chatCtx([msg('甲', 'a'), msg('乙', 'b')]);
  const target = chatCtx([msg('新对话')], 'B');
  vi.spyOn(client, 'requestViaMainApi').mockImplementation(async () => {
    current = target;
    await loadMemory();
    return JSON.stringify({ summary: '聊天 A 的合并结果' });
  });
  expect(await summarizeSelected(['a', 'b'])).toMatchObject({ made: 0 });
  expect(current).toBe(target);
  expect(JSON.stringify(target.chatMetadata)).not.toContain('聊天 A 的合并结果');
});

it('批量补摘返回前已经换页，旧页摘要不得写到新页', async () => {
  const m = msg('旧页');
  current = chatCtx([m]);
  vi.spyOn(client, 'requestViaMainApi').mockImplementation(async () => {
    m.mes = '新页'; m.swipe_id = 1;
    return JSON.stringify({ floors: [{ summary: '旧页内容' }] });
  });
  expect(await batchBackfill()).toMatchObject({ done: 0, cancelled: true });
  expect(m.swipe_id).toBe(1);
  expect(m.extra?.bbs_leaf?.text).not.toBe('旧页内容');
});

it('末楼标番外后，手动添加的物品应出现在主线物品表', async () => {
  const last = msg('番外', 'b');
  last.extra!.bbs_omit = true;
  current = chatCtx([msg('主线', 'a'), last]);
  await loadMemory();
  expect(appendOpToLatestLeaf({ items: { add: [{ name: '钥匙', qty: 1 }] } })).toBe(true);
  expect(deriveMemory(current.chat).items.map(i => i.name)).toContain('钥匙');
});

it('存空白摘要不应同时隐藏原文并跳过补摘', async () => {
  const m = msg('第一楼', 'a');
  current = chatCtx([m, msg('第二楼')]);
  expect(editLeafAt(0, '   ', '', '')).toBe(false);
  expect(editLeafFull(0, { text: '', timeStart: '', timeEnd: '', delta: {} })).toBe(false);
  expect(m.extra?.bbs_leaf?.text).toBe('第一楼的摘要');
  // 旧版本存下的空白摘要也应恢复原文和补摘资格。
  m.extra!.bbs_leaf!.text = '  ';
  await syncHiddenNow(true);
  expect(m.is_system).toBe(false);
  expect(storySummaryValid(m)).toBe(false);
  expect(pendingAiFloors(current.chat)).toContain(0);
});

it('保留窗口改变后，原生系统消息不能被变为普通角色回复', async () => {
  const sys = msg('系统通知');
  sys.is_system = true; sys.extra = { type: 'narrator' };
  current = chatCtx([sys, msg('第一楼', 'a'), msg('第二楼')]);
  await syncHiddenNow(true);
  settings.apiSettings.keepRecent = 10;
  await syncHiddenNow(true);
  expect(sys.is_system).toBe(true);
});

it('带数据换对话必须保留仅由聊天层初始模板提供的变量值', async () => {
  current = chatCtx([msg('一', 'a'), msg('二', 'b')]);
  current.chatMetadata[MEMORY_KEY] = { version: 3, summaries: [], varsTemplate: { json: { gold: 80 }, meaning: '', rule: '' } };
  await loadMemory();
  expect(deriveMemory(current.chat).vars.gold).toBe(80);
  vi.spyOn(context, 'getDoNewChat').mockResolvedValue(async () => {
    current = chatCtx([], 'B');
    await loadMemory();
  });
  expect(await createNewChatWithCarryover()).toBe(true);
  expect(deriveMemory(current.chat).vars.gold).toBe(80);
});

it('旧版迁移遇到无法定位的记录且末楼已有摘要时，保留旧物品', async () => {
  current = chatCtx([msg('仅存的楼')]);
  Object.assign(current.chatMetadata!, {
    [MEMORY_KEY]: {
      version: 2, summaries: [
        { id: 'a', level: 0, text: '现有', coveredIndices: [0], delta: {} },
        { id: 'b', level: 0, text: '另一楼', coveredIndices: [2], delta: { items: { add: [{ name: '钥匙', qty: 1 }] } } }
      ]
    }
  });
  await loadMemory();
  expect(deriveMemory(current.chat).items.map(i => i.name)).toContain('钥匙');
});

function setupVector() {
  const values = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
  const slots = new Map<string, string>();
  const setPrompt = (key: string, text: string) => { slots.set(key, text); };
  const old = msg('旧事', 'a');
  const user = { ...msg('继续'), is_user: true };
  current = chatCtx([old, msg('中间', 'b'), msg('最近', 'c'), user]);
  current.characters = [{ name: '角色', avatar: 'role.png' }];
  current.characterId = '0';
  current.setExtensionPrompt = setPrompt;
  settings.apiSettings.vector.enabled = true;
  settings.apiSettings.vector.recall.minAiFloors = 0;
  vi.spyOn(vectorIndex, 'ensureRecallIndex').mockResolvedValue();
  vi.spyOn(rewrite, 'rewriteQuery').mockResolvedValue({ intent: '前情', queries: ['前情'] });
  vi.spyOn(embed, 'embedTexts').mockResolvedValue([new Float32Array([1])]);
  vi.spyOn(embed, 'rerankDocuments').mockResolvedValue([{ index: 0, score: 1 }]);
  const results = [{ leafId: 'a', scope: 'chat:A', similarity: 1, queryIndex: 0, document: '旧事', mesFull: null, storyTime: null, msgIndex: 0 }];
  const search = vi.spyOn(vectorStore, 'vecSearch').mockResolvedValue({ results });
  return { search, results, setPrompt, recalled: () => slots.get('baibai_book_vector_recall') ?? '' };
}

it('标番外后，同一条用户输入重新生成时不能从缓存召回这楼', async () => {
  const { search, recalled } = setupVector();
  await runVectorRecall();
  expect(recalled()).toContain('旧事');
  await setFloorOmit(0, true);
  search.mockResolvedValue({ results: [] });
  await runVectorRecall();
  expect(search).toHaveBeenCalledTimes(2);
  expect(search.mock.calls[1][3]?.excludeLeafIds).toContain('a');
  expect(recalled()).not.toContain('旧事');
});

it('向量搜索期间切聊天，迟到的结果不能写回已清空的提示槽', async () => {
  const { search, results, setPrompt, recalled } = setupVector();
  search.mockImplementation(async () => {
    current = chatCtx([msg('新对话')], 'B');
    current.characters = [{ name: '角色', avatar: 'role.png' }];
    current.characterId = '0';
    current.setExtensionPrompt = setPrompt;
    clearRecallInjection();
    return { results };
  });
  await runVectorRecall();
  expect(search).toHaveBeenCalled();
  expect(recalled()).not.toContain('旧事');
});

it('保存失败保留旧版数据，重试迁移时不重复计算物品，计划仍可按旧 ID 了结', async () => {
  current = chatCtx([msg('唯一楼层')]);
  const old = {
    version: 2, summaries: [
      { id: 'a', level: 0, text: '主摘要', coveredIndices: [0], delta: { items: { add: [{ name: '钥匙', qty: 1 }] } } },
      {
        id: 'b', level: 0, text: '遗失楼层', coveredIndices: [5], delta: {
          items: { add: [{ name: '钥匙', qty: 2 }] }, plans: { add: [{ content: '回家' }] },
        }
      },
      { id: 'c', level: 0, coveredIndices: [6], delta: { plans: { resolve: ['plan:b#0'] } } },
    ]
  };
  current.chatMetadata[MEMORY_KEY] = old;
  vi.mocked(current.saveChat).mockRejectedValueOnce(new Error('模拟保存失败'));
  vi.spyOn(console, 'warn').mockImplementation(() => { });
  await loadMemory();
  expect(current.chatMetadata[MEMORY_KEY]).toBe(old);
  expect(current.saveMetadataDebounced).not.toHaveBeenCalled();
  await loadMemory();
  expect(current.chatMetadata[MEMORY_KEY]).toMatchObject({ version: 3 });
  expect(current.chat[0].extra?.bbs_leaf?.text).toBe('主摘要');
  const state = deriveMemory(JSON.parse(JSON.stringify(current.chat)));
  expect(state.items).toMatchObject([{ name: '钥匙', qty: 3 }]);
  expect(state.plans).toMatchObject([{ id: 'plan:b#0', status: 'resolved' }]);
});

it('合并期间修改选中摘要，不保存过时的总结', async () => {
  current = chatCtx([msg('甲', 'a'), msg('乙', 'b')]);
  vi.spyOn(client, 'requestViaMainApi').mockImplementation(async () => {
    editLeafAt(0, '已改写', '', '');
    return JSON.stringify({ summary: '旧内容' });
  });
  expect(await summarizeSelected(['a', 'b'])).toMatchObject({ made: 0 });
  expect(memory.summaries).toHaveLength(0);
});

it('批量请求失败时聊天已切换，不再重试或回退到新聊天逐楼补摘', async () => {
  const chat = [msg('旧聊天')];
  current = chatCtx(chat);
  const request = vi.spyOn(client, 'requestViaMainApi').mockImplementation(async () => {
    chat.splice(0, 1, msg('新聊天'));
    current = chatCtx(chat, 'B');
    throw new Error('模拟请求失败');
  });
  expect(await batchBackfill()).toEqual({ done: 0, total: 1, cancelled: true });
  expect(request).toHaveBeenCalledOnce();
  expect(chat[0].extra?.bbs_leaf).toBeUndefined();
});

it('批量请求期间修改前置用户楼，拒绝写入整批旧结果', async () => {
  const user = { ...msg('前言'), is_user: true };
  current = chatCtx([msg('甲'), user, msg('乙')]);
  vi.spyOn(client, 'requestViaMainApi').mockImplementation(async () => {
    user.mes = '已修改';
    return JSON.stringify({ floors: [{ summary: '一' }, { summary: '二' }] });
  });
  expect(await batchBackfill()).toEqual({ done: 0, total: 2, cancelled: true });
  expect(pendingAiFloors(current.chat)).toEqual([0, 2]);
});

it('旧召回失败不能清空新聊天已写入的提示槽', async () => {
  const { search, setPrompt, recalled } = setupVector();
  search.mockImplementation(async () => {
    current = chatCtx([msg('新对话')], 'B');
    current.setExtensionPrompt = setPrompt;
    clearRecallInjection();
    setPrompt('baibai_book_vector_recall', '新内容');
    throw new Error('旧请求失败');
  });
  await runVectorRecall();
  expect(recalled()).toBe('新内容');
});
