import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as client from '@/api/client';
import * as settings from '@/api/settings';
import * as context from '@/st/context';
import { getFloor, getSnapshot } from '@/public/query';
import type { STContext, STMessage } from '@/st/context';
import { effectScope } from 'vue';
import { batchBackfill, bindEngine, checkResummary, compactRecordText, currentSummaryPromise, engineState, isRealAiReply, organizeFloor, planBatches, proposeProfileCorrection, startAutomaticSummary, summarizeFloor, summarizeSelected, syncHiddenNow } from './engine';
import { buildStateInjectionText, selectInjectionNodes } from './inject';
import { appendOpToLatestLeaf, deleteLeafAt, deriveMemory } from './apply';
import { buildBatchThinking, buildResummaryPrompt, RESUMMARY_THINKING_CHECKLIST, SUMMARY_OUTPUT_PROTOCOL } from './prompts';

/** 新提示词的成文顺序段落标记(替代旧 RULE_SUMMARY_COMPOSITION 常量)。 */
const COMPOSITION_HEADING = '【摘要成文顺序】';
import { renderSourceHints, SOURCE_HINTS_HEADER } from './sourceHints';
import { memory } from './store';
import { createEmptyMemory, type LeafExtra, type SummaryDelta } from './types';

const message = (isUser = false, overrides: Partial<STMessage> = {}): STMessage => ({
  name: isUser ? 'User' : 'Character',
  is_user: isUser,
  is_system: false,
  mes: isUser ? 'Start the story.' : 'The first response.',
  ...overrides,
});

const leaf = (): LeafExtra => ({
  id: 'first-page',
  text: 'An existing summary.',
  delta: {},
  createdAt: 0,
  swipe: 0,
  v: 1,
});

it.each(['柏宝书', '柏宝库'])('ignores internal notices posted under %s while preserving ordinary replies', name => {
  expect(isRealAiReply(message(false, { name, mes: `【${name}】本次生成已拦截` }))).toBe(false);
  expect(isRealAiReply(message(false, { name }))).toBe(true);
});

const summary = {
  summary: 'The story begins.',
  timeStart: '2026/9/7 10:00',
  timeEnd: '2026/9/7 10:05',
};

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(memory, createEmptyMemory());
  engineState.lastError = '';
  engineState.stateError = '';
  vi.spyOn(settings, 'engineActiveHere').mockReturnValue(true);
  vi.spyOn(settings, 'getChannelForTask').mockReturnValue(null);
  vi.spyOn(client, 'mainApiAvailable').mockReturnValue(true);
  vi.spyOn(client, 'requestViaMainApi').mockResolvedValue(JSON.stringify(summary));
  vi.spyOn(context, 'getCheckWorldInfo').mockResolvedValue(null);
});

afterEach(async () => {
  await currentSummaryPromise();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function useChat(chat: STMessage[]) {
  vi.spyOn(context, 'getContext').mockReturnValue({
    chat,
    name1: 'User',
    name2: 'Character',
    getCurrentChatId: () => 'opening-regression',
  } as STContext);
}

describe('AI compaction of existing records', () => {
  it('reviews one NPC, applies only checked text fields and replays explicit clears', async () => {
    const npc = {
      name: '阿澜', title: '归雁客栈的掌柜', age: '28', relation: '总喊主角哥哥，昨日送药',
      ties: '小林之姊', condition: '左臂骨折，三周内禁止负重', follow: true, affinityInner: 1 as const,
    };
    const source = { ...leaf(), delta: {
      protagonist: { identity: '主角独有身份' },
      npcs: { add: [{ name: '旅人', title: '同行商人' }, npc] },
    } };
    const chat = [message(false, { extra: { bbs_leaf: source } })];
    useChat(chat);
    const request = vi.mocked(client.requestViaMainApi);
    request.mockResolvedValue(JSON.stringify({ fields: {
      title: '客栈掌柜', relation: '', ties: '小林的姐姐', age: '18', condition: null, outfit: '红衣', follow: false,
    } }));
    const before = deriveMemory(chat);
    const preview = await proposeProfileCorrection(before.npcs[1].id);

    expect(request).toHaveBeenCalledOnce();
    const [system, user] = request.mock.calls[0][0];
    expect(system.content).toContain('不能凭称呼');
    expect(JSON.parse(user.content)).toEqual({ name: npc.name, fields: {
      title: npc.title, relation: npc.relation, ties: npc.ties, condition: npc.condition,
    } });
    expect(Object.keys(preview.fields).sort()).toEqual(['relation', 'ties', 'title']);
    expect(deriveMemory(chat)).toEqual(before);
    preview.apply(['relation', 'ties']);
    const after = deriveMemory(JSON.parse(JSON.stringify(chat)));
    expect(after.npcs[0]).toEqual(before.npcs[0]);
    expect(after.protagonist).toEqual(before.protagonist);
    expect(after.npcs[1]).toEqual({ ...before.npcs[1], relation: undefined, ties: '小林的姐姐' });
    expect(memory.npcs[1].relation).toBeUndefined();
    expect(chat[0].extra?.bbs_leaf?.delta).toEqual(source.delta);
  });

  it('protects the protagonist from stale corrections and cross-chat saves', async () => {
    const source = { ...leaf(), delta: { protagonist: { identity: '守在城门的守卫', appearance: '一头长发' } } };
    const chat = [message(false, { extra: { bbs_leaf: source } })];
    useChat(chat);
    const request = vi.mocked(client.requestViaMainApi);
    request.mockResolvedValue(JSON.stringify({ fields: { identity: '城门守卫', appearance: '长发', relation: '同伴' } }));
    const preview = await proposeProfileCorrection('protagonist');
    expect(preview.fields).not.toHaveProperty('relation');
    appendOpToLatestLeaf({ protagonist: { identity: '巡夜人' } });
    expect(() => preview.apply(['identity'])).toThrow('档案已变动');
    expect(deriveMemory(chat).protagonist.identity).toBe('巡夜人');
    preview.apply(['appearance']);
    expect(deriveMemory(chat).protagonist.appearance).toBe('长发');

    const next = await proposeProfileCorrection('protagonist');
    useChat([message()]);
    expect(() => next.apply(['identity'])).toThrow('聊天已切换');
    expect(deriveMemory(chat).protagonist.identity).toBe('巡夜人');
  });

  it('sends only the selected category and preserves item quantities, storage and the inventory log', async () => {
    const item = { name: '钥匙', desc: '这是一把用来打开北门的铜钥匙。', qty: 2, carried: false, location: '库房' };
    const source = { ...leaf(), delta: {
      items: { add: [item] },
      npcs: { add: [{ name: '守卫', title: '负责守卫北门的人。' }] },
    } };
    const chat = [message(false, { extra: { bbs_leaf: source } })];
    useChat(chat);
    const prior = deriveMemory(chat);
    const request = vi.mocked(client.requestViaMainApi);
    request.mockResolvedValue(JSON.stringify({ entries: [
      { id: 1, fields: { desc: '北门铜钥匙', name: '改名', qty: 9, location: '广场' } },
      { id: 2, fields: { desc: '陌生条目' } },
    ] }));

    expect(await compactRecordText('items')).toBe(1);

    const outbound = request.mock.calls[0][0].find(m => m.role === 'user')!.content;
    expect(JSON.parse(outbound)).toEqual([{ id: 1, name: '钥匙', fields: { desc: item.desc } }]);
    const after = deriveMemory(chat);
    expect(after.items).toEqual([{ ...prior.items[0], desc: '北门铜钥匙' }]);
    expect(after.itemLog).toEqual(prior.itemLog);
    expect(after.npcs).toEqual(prior.npcs);
    expect(chat[0].extra?.bbs_leaf?.delta).toEqual(source.delta);
  });

  it('compacts character and scene text without changing identities, ages or the scene tree', async () => {
    const chat = [message(false, { extra: { bbs_leaf: { ...leaf(), delta: {
      protagonist: { identity: '这座城的巡夜人。', age: '25' },
      npcs: { add: [{ name: '小周', desc: '头发呈黑色，并且戴有一副眼镜。', follow: true }] },
      scenes: { add: [{ path: ['王城', '北门'], desc: '这扇门用来防御王城北面的袭击。' }] },
    } } } })];
    useChat(chat);
    const request = vi.mocked(client.requestViaMainApi);
    request.mockResolvedValueOnce(JSON.stringify({ entries: [
      { id: 1, fields: { identity: '巡夜人', age: '18' } },
      { id: 2, fields: { desc: '黑发戴眼镜', follow: 'false' } },
    ] })).mockResolvedValueOnce(JSON.stringify({ entries: [
      { id: 1, fields: { desc: '防守王城北面', path: ['外城'] } },
    ] }));

    expect(await compactRecordText('npcs')).toBe(2);
    expect(await compactRecordText('scenes')).toBe(1);

    const state = deriveMemory(chat);
    expect(state.protagonist).toMatchObject({ identity: '巡夜人', age: '25' });
    expect(state.npcs[0]).toMatchObject({ name: '小周', desc: '黑发戴眼镜', follow: true });
    expect(state.scenes.find(scene => scene.name === '北门')).toMatchObject({ path: ['王城', '北门'], desc: '防守王城北面' });
  });

  it('keeps a description edited while the request was running', async () => {
    const chat = [message(false, { extra: { bbs_leaf: { ...leaf(), delta: { items: { add: [
      { name: '钥匙', desc: '一把可以打开北门的钥匙。' },
      { name: '提灯', desc: '一盏还可以连续照明三小时的提灯。' },
    ] } } } } })];
    useChat(chat);
    const request = vi.mocked(client.requestViaMainApi);
    const response = Promise.withResolvers<string>();
    request.mockReturnValue(response.promise);

    const pending = compactRecordText('items');
    expect(await compactRecordText('items')).toBe(0);
    appendOpToLatestLeaf({ items: { update: [{ name: '钥匙', desc: '南门钥匙' }] } });
    response.resolve(JSON.stringify({ entries: [
      { id: 1, fields: { desc: '北门钥匙' } },
      { id: 2, fields: { desc: '可照明三小时' } },
    ] }));

    expect(await pending).toBe(1);
    expect(request).toHaveBeenCalledOnce();
    expect(deriveMemory(chat).items.map(item => item.desc)).toEqual(['南门钥匙', '可照明三小时']);
  });
});

describe('background summaries outside the retention window', () => {
  const originalKeep = settings.apiSettings.keepRecent;

  beforeEach(() => {
    settings.apiSettings.keepRecent = 3;
  });

  afterEach(() => {
    settings.apiSettings.keepRecent = originalKeep;
  });

  it('keeps the opening and recent replies raw until enough AI replies exist', async () => {
    const chat = [message(), message(true), message(), message(true), message()];
    useChat(chat);

    expect(startAutomaticSummary('normal')).toBeUndefined();
    await syncHiddenNow();

    expect(client.requestViaMainApi).not.toHaveBeenCalled();
    expect(chat.every(floor => !floor.is_system && !floor.extra?.bbs_leaf)).toBe(true);
  });

  it('starts summarizing the floor displaced by the newly rendered reply', async () => {
    const chat = [message(), message(), message()];
    useChat(chat);
    const ctx = context.getContext()!;
    let rendered: ((...args: unknown[]) => void) | undefined;
    ctx.eventTypes = { CHARACTER_MESSAGE_RENDERED: 'rendered' } as STContext['eventTypes'];
    ctx.eventSource = { on: (_event, handler) => { rendered = handler; } };
    const scope = effectScope();
    scope.run(bindEngine);
    try {
      const started = Promise.withResolvers<void>();
      const response = Promise.withResolvers<string>();
      vi.mocked(client.requestViaMainApi).mockImplementation(messages => {
        if (messages.at(-1)?.content.includes('【状态核查】')) return Promise.resolve('{}');
        started.resolve();
        return response.promise;
      });
      expect(startAutomaticSummary('normal')).toBeUndefined();
      chat.push(message());
      rendered?.(3, 'normal');
      await started.promise;
      const running = startAutomaticSummary('normal');
      response.resolve(JSON.stringify(summary));
      await running;
      await organizeFloor(3, true);
      expect(chat.map(floor => floor.extra?.bbs_leaf?.summaryReady)).toEqual([true, false, false, false]);
      expect(chat.map(floor => floor.extra?.bbs_leaf?.stateReady)).toEqual([true, true, true, true]);
    } finally {
      scope.stop();
    }
  });

  it('keeps a retained reply and its user message raw even if it has an existing summary', async () => {
    const chat = [message(), message(true), message(false, { extra: { bbs_leaf: leaf() } }), message(), message()];
    useChat(chat);

    await syncHiddenNow();

    expect(chat.every(floor => !floor.is_system)).toBe(true);
    expect(selectInjectionNodes([], chat)).toEqual([]);
  });

  it('leaves the prompt usable while a request is pending and catches up to the next window on another trigger', async () => {
    const replies = ['Floor one.', 'Floor two.', 'Floor three.', 'Floor four.', 'Floor five.'];
    const chat = replies.map(mes => message(false, { mes }));
    useChat(chat);
    const request = vi.mocked(client.requestViaMainApi);
    const started = Promise.withResolvers<void>();
    const response = Promise.withResolvers<string>();
    request.mockImplementationOnce(() => {
      started.resolve();
      return response.promise;
    });

    const running = startAutomaticSummary('normal');
    await started.promise;
    expect(startAutomaticSummary('normal')).toBe(running);

    await syncHiddenNow();
    expect(chat.every(floor => !floor.is_system)).toBe(true);
    expect(selectInjectionNodes([], chat)).toEqual([]);

    response.resolve(JSON.stringify(summary));
    await running;
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls.map(([messages]) => messages.find(m => m.role === 'user')?.content))
      .toEqual([expect.stringContaining(replies[0]), expect.stringContaining(replies[1])]);
    expect(chat.map(floor => Boolean(floor.extra?.bbs_leaf))).toEqual([true, true, false, false, false]);

    chat.push(message(false, { mes: 'Floor six.' }));
    await syncHiddenNow();
    expect(chat.map(floor => floor.is_system)).toEqual([true, true, false, false, false, false]);
    expect(selectInjectionNodes([], chat)).toHaveLength(2);
    await startAutomaticSummary('normal');
    expect(request).toHaveBeenCalledTimes(3);
    expect(chat.map(floor => Boolean(floor.extra?.bbs_leaf))).toEqual([true, true, true, false, false, false]);
  });

  it('keeps a gap and its user text visible even when a subsequent floor already has a summary', async () => {
    const chat = [
      message(true, { is_system: true, extra: { bbs_hidden: true } }),
      message(false, { is_system: true, extra: { bbs_hidden: true } }),
      message(true),
      message(false, { extra: { bbs_leaf: leaf() } }),
      message(), message(), message(),
    ];
    useChat(chat);
    const request = vi.mocked(client.requestViaMainApi);
    request.mockRejectedValue(new Error('API unavailable'));

    await startAutomaticSummary('normal');
    await syncHiddenNow();

    expect(chat.map(floor => floor.is_system)).toEqual([false, false, true, true, false, false, false]);
    expect(selectInjectionNodes([], chat).map(node => node.text)).toEqual([leaf().text]);
    expect(chat[1].extra?.bbs_leaf).toBeUndefined();

    request.mockResolvedValue(JSON.stringify(summary));
    await startAutomaticSummary('normal');
    expect(chat[1].extra?.bbs_leaf?.text).toBe(summary.summary);
  });

  it.each(['swipe', 'regenerate'])('protects the latest AI for %s even when retention is zero', async type => {
    settings.apiSettings.keepRecent = 0;
    const chat = [message(), message(false, { swipe_id: 1, extra: { bbs_leaf: leaf() } })];
    useChat(chat);

    await startAutomaticSummary(type);

    expect(client.requestViaMainApi).toHaveBeenCalledOnce();
    expect(chat[0].extra?.bbs_leaf?.text).toBe(summary.summary);
    expect(chat[1].extra?.bbs_leaf).toEqual(leaf());
  });

  it('stops the backfill when the user switches chats during a request', async () => {
    const chat = [message(), message(), message(), message(), message()];
    useChat(chat);
    const started = Promise.withResolvers<void>();
    const response = Promise.withResolvers<string>();
    const request = vi.mocked(client.requestViaMainApi);
    request.mockImplementationOnce(() => {
      started.resolve();
      return response.promise;
    });
    const running = startAutomaticSummary('normal');
    await started.promise;

    const otherChat = [message(), message()];
    useChat(otherChat);
    response.resolve(JSON.stringify(summary));
    await running;

    expect(request).toHaveBeenCalledOnce();
    expect([...chat, ...otherChat].every(floor => !floor.extra?.bbs_leaf)).toBe(true);
  });
});

describe('summary request roles', () => {
  const originalPrompts = { ...settings.apiSettings.prompts };
  const originalBatch = {
    batchMaxFloors: settings.apiSettings.batchMaxFloors,
    batchMaxChars: settings.apiSettings.batchMaxChars,
  };

  beforeEach(() => {
    Object.assign(settings.apiSettings.prompts, { summary: '', resummary: '', resummary2: '' });
    Object.assign(settings.apiSettings, { batchMaxFloors: 2, batchMaxChars: 10000 });
  });

  afterEach(() => {
    Object.assign(settings.apiSettings.prompts, originalPrompts);
    Object.assign(settings.apiSettings, originalBatch);
  });

  it.each([false, true])('sends single-floor instructions separately and stores only final JSON (custom=%s)', async custom => {
    if (custom) settings.apiSettings.prompts.summary = 'CUSTOM {{content}}';
    const chat = [message()];
    useChat(chat);
    vi.mocked(client.requestViaMainApi).mockResolvedValue(
      `<thinking>Source and coverage records.</thinking>${JSON.stringify(summary)}`,
    );

    await summarizeFloor(0);

    expect(client.requestViaMainApi).toHaveBeenCalledOnce();
    const all = vi.mocked(client.requestViaMainApi).mock.calls[0][0];
    // NVWA 独立核心集中在破限 system 位:整个请求恰好出现一次,其余消息不重复携带。
    expect(all.filter(m => m.content.includes('<nvwa_standalone_core>'))).toHaveLength(1);
    expect(all[0].content).toContain('<nvwa_standalone_core>');
    const tail = vi.mocked(client.requestViaMainApi).mock.calls[0][0].slice(-3);
    expect(tail).toEqual([
      { role: 'system', content: expect.stringContaining('【摘要撰写规则】') },
      { role: 'user', content: expect.stringContaining('The first response.') },
      { role: 'system', content: SUMMARY_OUTPUT_PROTOCOL },
    ]);
    expect(tail[0].content).not.toContain('The first response.');
    expect(tail[1].content).toContain('[M1-P1] The first response.');
    // 已取消预填充:末尾是 system 检查清单,不再有 assistant 预填充
    expect(tail.at(-1)?.role).toBe('system');
    expect(tail[0].content).not.toContain('【物品规则】');
    expect(tail[1].content).not.toContain('═══ 【物品规则】');
    expect(tail[1].content).not.toContain(SOURCE_HINTS_HEADER);
    expect(tail.map(m => m.content).join('\n').split(COMPOSITION_HEADING)).toHaveLength(2);
    expect(tail.map(m => m.content).join('\n').split(SUMMARY_OUTPUT_PROTOCOL)).toHaveLength(2);
    expect(chat[0].extra?.bbs_leaf?.text).toBe(summary.summary);
  });

  it('uses one request for scene and NPC state, and another for the story without rewriting either result', async () => {
    const chat = [message(false, {
      mes: 'User enters the stone Archive. Archivist gives User the brass vault key and agrees to meet on 2026/9/10 at 10:00.',
    })];
    useChat(chat);
    const changes = {
      location: 'Archive',
      locationPath: ['Archive'],
      sceneFocus: { situation: 'User meets Archivist in the Archive.', participants: ['User', 'Archivist'] },
      items: { add: [{ name: 'Vault key', desc: 'A brass key.', qty: 1, carried: true }] },
      scenes: { add: [{ path: ['Archive'], desc: 'A stone archive.' }] },
      npcs: { add: [{ name: 'Archivist', title: 'Keeper of the archive', location: 'Archive' }] },
      plans: { add: [{ kind: 'plan', content: 'Meet Archivist.', targetTime: '2026/9/10 10:00' }] },
    } satisfies SummaryDelta;
    const text = 'User entered the Archive, received its vault key and arranged a meeting with Archivist.';
    vi.mocked(client.requestViaMainApi).mockResolvedValue(
      `<thinking>Key, place, contact and appointment recorded.</thinking>${JSON.stringify({ ...summary, summary: text, ...changes })}`,
    );

    await organizeFloor(0);

    const request = vi.mocked(client.requestViaMainApi);
    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.calls[0][0].map(m => m.content).join('\n')).toContain('"scenes"');
    expect(request.mock.calls[0][0].map(m => m.content).join('\n')).toContain('"npcs"');
    expect(chat[0].extra?.bbs_leaf).toMatchObject({ text: '', delta: changes, stateReady: true, summaryReady: false });
    await syncHiddenNow();
    expect(chat[0].is_system).toBe(false);
    expect(selectInjectionNodes([], chat)).toEqual([]);

    await summarizeFloor(0);

    expect(request).toHaveBeenCalledTimes(2);
    expect(chat[0].extra?.bbs_leaf).toMatchObject({ text, delta: changes, stateReady: true, summaryReady: true });
    expect(memory.state).toMatchObject({
      location: changes.location, locationPath: changes.locationPath, sceneFocus: changes.sceneFocus,
    });
    expect(memory.items).toEqual([expect.objectContaining(changes.items.add[0])]);
    expect(memory.scenes).toHaveLength(1);
    expect(memory.scenes[0].desc).toBe(changes.scenes.add[0].desc);
    expect(memory.npcs).toEqual([expect.objectContaining(changes.npcs.add[0])]);
    expect(memory.plans).toEqual([expect.objectContaining(changes.plans.add[0])]);
    expect(JSON.stringify(chat[0].extra?.bbs_leaf)).not.toContain('Key, place, contact and appointment recorded.');
    expect(deleteLeafAt(0)).toBe(true);
    expect(chat[0].extra?.bbs_leaf).toMatchObject({ text: '', summaryReady: false, stateReady: true });
    expect(memory.npcs).toEqual([expect.objectContaining(changes.npcs.add[0])]);
  });

  it('ignores retired profile entries from old chats and from model output', async () => {
    const oldDetail = 'The archivist only drinks unsweetened tea.';
    const oldDelta = {
      lifeDetails: { add: [{ subject: 'Archivist', text: oldDetail }] },
      npcs: { add: [{ name: 'Archivist', title: 'Keeper of the archive' }] },
    };
    const chat = [message(false, { extra: { bbs_leaf: { ...leaf(), delta: oldDelta } } }), message()];
    useChat(chat);
    const request = vi.mocked(client.requestViaMainApi);
    request.mockResolvedValue(JSON.stringify({
      lifeDetails: { add: [{ subject: 'Archivist', text: 'Another retired entry.' }] },
      items: { add: [{ name: 'Key', qty: 1 }] },
    }));

    await organizeFloor(1);

    expect(request).toHaveBeenCalledOnce();
    const payload = request.mock.calls[0][0].map(m => m.content).join('\n');
    expect(payload).toContain('Keeper of the archive');
    expect(payload).not.toContain(oldDetail);
    expect(payload).not.toMatch(/生活小档案|lifeDetails/i);
    expect(chat[1].extra?.bbs_leaf?.delta).not.toHaveProperty('lifeDetails');
    expect(buildStateInjectionText()).not.toContain(oldDetail);
    expect(getSnapshot()).toMatchObject({ items: [{ name: 'Key', qty: 1 }], npcs: [{ name: 'Archivist' }] });
    expect(getSnapshot()).not.toHaveProperty('lifeDetails');
    expect(getFloor(0).memory.delta).toEqual({ npcs: oldDelta.npcs });
    expect(chat[0].extra?.bbs_leaf?.delta).toHaveProperty('lifeDetails.add.0.text', oldDetail);
  });

  it('lets a story request finish while state is pending and ignores fields outside each request', async () => {
    const chat = [message(true, { mes: 'The user introduces the Archivist.' }), message()];
    useChat(chat);
    const started = Promise.withResolvers<void>();
    const stateResponse = Promise.withResolvers<string>();
    const request = vi.mocked(client.requestViaMainApi);
    request.mockImplementation(messages => {
      if (messages.at(-1)?.content.includes('【状态核查】')) {
        started.resolve();
        return stateResponse.promise;
      }
      return Promise.resolve(JSON.stringify({ ...summary, npcs: { add: [{ name: 'Wrong character' }] } }));
    });

    const stateRun = organizeFloor(1);
    await started.promise;
    await summarizeFloor(1);
    const id = chat[1].extra?.bbs_leaf?.id;
    expect(chat[1].extra?.bbs_leaf).toMatchObject({ text: summary.summary, stateReady: false });
    expect(memory.npcs).toEqual([]);

    stateResponse.resolve(JSON.stringify({ summary: 'Wrong summary', npcs: { add: [{ name: 'Archivist' }] } }));
    await stateRun;
    expect(chat[1].extra?.bbs_leaf).toMatchObject({ id, text: summary.summary, stateReady: true });
    expect(memory.npcs.map(npc => npc.name)).toEqual(['Archivist']);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('sends the user turn to state organization when the story summary is already present', async () => {
    const chat = [message(true, { mes: 'The user introduces the Archivist.' }), message()];
    useChat(chat);
    await summarizeFloor(1);
    const request = vi.mocked(client.requestViaMainApi);
    request.mockResolvedValue('{}');

    await organizeFloor(1);

    expect(request.mock.calls[1][0].find(m => m.role === 'user')?.content).toContain('The user introduces the Archivist.');
    expect(chat[1].extra?.bbs_leaf).toMatchObject({ text: summary.summary, stateReady: true });
  });

  it.each(['\n', '\r\n'])('numbers cleaned source paragraphs without changing stored chat (newline=%j)', async newline => {
    const body = [
      '<thinking>Discarded audit.</thinking>',
      `<bbs_start>${summary.timeStart}</bbs_start>`,
      '<content>',
      'The first response.',
      '',
      ' \t',
      'The second paragraph.',
      '</content>',
      `<bbs_end>${summary.timeEnd}</bbs_end>`,
      'Discarded status panel.',
    ].join(newline);
    const chat = [message(true), message(false, { mes: body })];
    useChat(chat);

    await summarizeFloor(1);

    expect(client.requestViaMainApi).toHaveBeenCalledOnce();
    const material = vi.mocked(client.requestViaMainApi).mock.calls[0][0].at(-2)?.content ?? '';
    expect(material).toContain('【用户·User】\n[M1-P1] Start the story.');
    expect(material).toContain([
      '【角色·Character】',
      `[M2-P1] (起始时间:${summary.timeStart})`,
      '[M2-P2] <content>',
      '[M2-P3] The first response.',
      '[M2-P4] The second paragraph.',
      '[M2-P5] </content>',
      `[M2-P6] (结束时间:${summary.timeEnd})`,
    ].join('\n'));
    expect(material).not.toContain('Discarded');
    expect(material).not.toContain('[M2-P7]');
    expect(chat[0].mes).toBe('Start the story.');
    expect(chat[1].mes).toBe(body);
    expect(chat[1].extra?.bbs_leaf?.text).toBe(summary.summary);
  });

  it.each([
    [false, '\n'], [false, '\r\n'], [true, '\n'], [true, '\r\n'],
  ] as const)('attaches verbatim reminders from cleaned user and AI paragraphs only (custom=%s, newline=%j)', async (custom, newline) => {
    if (custom) settings.apiSettings.prompts.summary = 'CUSTOM {{content}}';
    const userBody = '我已经搬出旧宿舍，独自住进条件更好的公寓。';
    const paragraphs = [
      '「谷口风速已经过了九级，气温降到零下三十三度。」',
      '「能见度不足三十米，红外热成像仪的探测距离会被压制在大半以内。」',
      '「风太大了，我的狙击铳很难锁定主峰高地！」',
      '「谷口两侧有暗坑，必须先放侦察蜂排查……」',
    ];
    const body = [
      '<thinking>无法使用的旧检查记录，不应进入提醒。</thinking>',
      `<bbs_start>${summary.timeStart}</bbs_start>`,
      '<content>',
      ...paragraphs,
      'The door opened.',
      '</content>',
      `<bbs_end>${summary.timeEnd}</bbs_end>`,
      '无法使用的状态栏，不应进入提醒。',
    ].join(newline);
    const chat = [message(true, { mes: userBody }), message(false, { mes: body })];
    useChat(chat);

    await summarizeFloor(1);

    const messages = vi.mocked(client.requestViaMainApi).mock.calls[0][0];
    const material = messages.at(-2)!.content;
    expect(material.split(SOURCE_HINTS_HEADER)).toHaveLength(2);
    const hints = material.split(SOURCE_HINTS_HEADER)[1];
    const expected = [
      `[M1-P1] ${userBody}`,
      ...paragraphs.map((text, index) => `[M2-P${index + 3}] ${text}`),
    ];
    for (const line of expected) {
      expect(hints.split(line)).toHaveLength(2);
      expect(material.split(SOURCE_HINTS_HEADER)[0]).toContain(line);
      expect(messages.filter(m => m.role === 'system').every(m => !m.content.includes(line))).toBe(true);
    }
    expect(hints).not.toContain('The door opened.');
    expect(material).not.toContain('不应进入提醒');
    expect(chat.map(m => m.mes)).toEqual([userBody, body]);
    expect(chat[1].extra?.bbs_leaf?.text).toBe(summary.summary);
    if (custom) expect(material).toContain('CUSTOM 【用户·User】');
  });

  it('does not select reminder sources from history or later turns', async () => {
    const history = '历史记录：旧设备无法使用。';
    const future = '未来消息：设备已经恢复正常。';
    const body = '本届联赛参赛者中最强的学生是二转巅峰。';
    const chat = [
      message(false, { extra: { bbs_leaf: { ...leaf(), text: history } } }),
      message(true),
      message(false, { mes: body }),
      message(false, { mes: future }),
    ];
    useChat(chat);

    await summarizeFloor(2);

    const material = vi.mocked(client.requestViaMainApi).mock.calls[0][0].at(-2)!.content;
    const hints = material.split(SOURCE_HINTS_HEADER)[1];
    expect(material).toContain(history);
    expect(hints).toContain(`[M3-P1] ${body}`);
    expect(hints).not.toContain(history);
    expect(hints).not.toContain('[M1-');
    expect(material).not.toContain(future);
    expect(hints).not.toContain('[M4-');
  });

  it('includes source marker overhead when splitting batches by input size', () => {
    const chat = [message(false, { mes: Array(35).fill('a').join('\n') }), message(false, {
      mes: Array(35).fill('b').join('\n'),
    })];
    useChat(chat);

    expect(planBatches(chat, [0, 1], 500, 10)).toEqual([[0], [1]]);
  });

  it('includes copied reminder text when splitting batches by input size', () => {
    const body = '能见度不足三十米。'.repeat(8);
    const chat = [message(false, { mes: body }), message(false, { mes: body })];
    useChat(chat);
    expect((`【角色·Character】\n[M1-P1] ${body}`.length) * 2).toBeLessThan(500);

    expect(planBatches(chat, [0, 1], 500, 10)).toEqual([[0], [1]]);
  });

  it('includes preceding user paragraphs and their reminders in batch sizing', () => {
    const userBody = '我已经搬出旧居，生活条件改善了。'.repeat(6);
    const chat = [
      message(true, { mes: userBody }), message(),
      message(true, { mes: userBody }), message(),
    ];
    useChat(chat);

    expect(planBatches(chat, [1, 3], 500, 10)).toEqual([[1], [3]]);
    expect(planBatches(chat, [1, 3], 10000, 10)).toEqual([[1, 3]]);
  });

  it('sends batch instructions separately, retaining floor order and clean stored summaries', async () => {
    const chat = [
      message(true), message(),
      message(true, { mes: 'Continue the story.' }), message(false, { mes: 'The second response.' }),
    ];
    useChat(chat);
    const floors = [1, 2].map(n => ({ ...summary, n, summary: `Verified floor ${n}.` }));
    vi.mocked(client.requestViaMainApi).mockResolvedValue(
      `<thinking>Per-floor source records.</thinking>${JSON.stringify({ floors })}`,
    );

    expect(await batchBackfill({ floors: [1, 3] })).toMatchObject({ done: 2, total: 2, cancelled: false });

    expect(client.requestViaMainApi).toHaveBeenCalledOnce();
    // 批量请求过去是全局唯一漏掉 NVWA 核心的路径;确保破限位仍带核心且只带一次。
    const allBatch = vi.mocked(client.requestViaMainApi).mock.calls[0][0];
    expect(allBatch.filter(m => m.content.includes('<nvwa_standalone_core>'))).toHaveLength(1);
    expect(allBatch[0].content).toContain('<nvwa_standalone_core>');
    const tail = vi.mocked(client.requestViaMainApi).mock.calls[0][0].slice(-3);
    const thinking = buildBatchThinking(2);
    expect(tail).toEqual([
      { role: 'system', content: expect.stringContaining('长度必须等于 2') },
      { role: 'user', content: expect.stringContaining('The second response.') },
      { role: 'system', content: thinking },
    ]);
    expect(tail[0].content).not.toContain('The first response.');
    expect(tail[0].content).toContain(COMPOSITION_HEADING);
    expect(tail[1].content).not.toContain('【批量任务说明(关键)】');
    expect(tail[1].content).toContain('━━ 第 1 楼 ━━\n【用户·User】\n[M1-P1] Start the story.');
    expect(tail[1].content).toContain('[M2-P1] The first response.');
    expect(tail[1].content).toContain('━━ 第 2 楼 ━━\n【用户·User】\n[M3-P1] Continue the story.');
    expect(tail[1].content).toContain('[M4-P1] The second response.');
    expect(tail[1].content.match(/\[M\d+-P\d+\]/g)).toEqual(['[M1-P1]', '[M2-P1]', '[M3-P1]', '[M4-P1]']);
    expect(tail[1].content.indexOf('The first response.')).toBeLessThan(tail[1].content.indexOf('The second response.'));
    expect([chat[1], chat[3]].map(m => m.extra?.bbs_leaf?.text)).toEqual(floors.map(f => f.summary));
  });

  it('keeps each batch reminder inside its own floor with original message IDs', async () => {
    const bodies = ['风速超过九级，气温降到零下三十三度。', '她已经搬出旧居，生活条件改善了。'];
    const chat = [
      message(true), message(false, { mes: bodies[0] }),
      message(true), message(false, { mes: bodies[1] }),
    ];
    useChat(chat);
    const floors = [1, 2].map(n => ({ ...summary, n, summary: `Verified floor ${n}.` }));
    vi.mocked(client.requestViaMainApi).mockResolvedValue(JSON.stringify({ floors }));

    expect(await batchBackfill({ floors: [1, 3] })).toMatchObject({ done: 2 });

    expect(client.requestViaMainApi).toHaveBeenCalledOnce();
    const material = vi.mocked(client.requestViaMainApi).mock.calls[0][0].at(-2)!.content;
    const [first, second] = material.split('━━ 第 2 楼 ━━');
    expect(first.split(SOURCE_HINTS_HEADER)).toHaveLength(2);
    expect(second.split(SOURCE_HINTS_HEADER)).toHaveLength(2);
    expect(first.split(SOURCE_HINTS_HEADER)[1]).toContain(`[M2-P1] ${bodies[0]}`);
    expect(first).not.toContain('[M4-P1]');
    expect(second.split(SOURCE_HINTS_HEADER)[1]).toContain(`[M4-P1] ${bodies[1]}`);
    expect(second).not.toContain('[M2-P1]');
    expect([chat[1], chat[3]].map(m => m.mes)).toEqual(bodies);
    expect([chat[1], chat[3]].map(m => m.extra?.bbs_leaf?.text)).toEqual(floors.map(f => f.summary));
  });
});

describe.each(['automatic', 'manual'] as const)('compression audit output (%s)', mode => {
  const originalPrompts = { ...settings.apiSettings.prompts };
  const original = {
    leafBatchThreshold: settings.apiSettings.leafBatchThreshold,
    leafKeepRecent: settings.apiSettings.leafKeepRecent,
    resummaryThreshold: settings.apiSettings.resummaryThreshold,
    higherResummaryThreshold: settings.apiSettings.higherResummaryThreshold,
    summaryMaxRetries: settings.apiSettings.summaryMaxRetries,
  };

  beforeEach(() => {
    Object.assign(settings.apiSettings.prompts, { resummary: '', resummary2: '' });
    Object.assign(settings.apiSettings, {
      leafBatchThreshold: 2,
      leafKeepRecent: 0,
      resummaryThreshold: 2,
      higherResummaryThreshold: 2,
      summaryMaxRetries: 0,
    });
  });

  afterEach(() => {
    Object.assign(settings.apiSettings.prompts, originalPrompts);
    Object.assign(settings.apiSettings, original);
  });

  function seedInputs(level: number, texts?: string[]): string[] {
    const chat = [0, 1].map(index => message(false, {
      extra: { bbs_leaf: { ...leaf(), id: `leaf-${index}`, text: texts?.[index] ?? leaf().text, createdAt: index } },
    }));
    useChat(chat);
    if (level === 0) return ['leaf-0', 'leaf-1'];
    memory.summaries.push(...[0, 1].map(index => ({
      id: `input-${index}`,
      text: texts?.[index] ?? `Earlier summary ${index}.`,
      level,
      createdAt: index,
      auto: true,
      childIds: [`leaf-${index}`],
    })));
    return ['input-0', 'input-1'];
  }

  async function compress(ids: string[]) {
    return mode === 'automatic' ? checkResummary() : (await summarizeSelected(ids)).made;
  }

  it.each([0, 1, 2])('sends a checklist, storing only final data (input level=%s)', async level => {
    const ids = seedInputs(level);
    const finalSummary = 'The confirmed merged facts.';
    // 模型自行打开 <thinking> 检查块（不再有预填充）。
    vi.mocked(client.requestViaMainApi).mockResolvedValue(
      `F1 | source 1 | confirmed fact\nCoverage: F1 | confirmed merged facts\n</thinking>\n${JSON.stringify({ summary: finalSummary })}`,
    );

    expect(await compress(ids)).toBe(1);
    expect(client.requestViaMainApi).toHaveBeenCalledOnce();
    const messages = vi.mocked(client.requestViaMainApi).mock.calls[0][0];
    expect(messages.slice(-3)).toEqual([
      { role: 'system', content: expect.stringContaining('{ "summary":') },
      expect.objectContaining({ role: 'user' }),
      { role: 'system', content: RESUMMARY_THINKING_CHECKLIST },
    ]);
    const sourceText = level === 0 ? 'An existing summary.' : 'Earlier summary 0.';
    expect(messages.at(-2)?.content).toContain(sourceText);
    expect(messages.at(-2)?.content).toContain(`[1] ${sourceText}`);
    expect(messages.at(-2)?.content).toContain('[2] ');
    expect(messages.at(-2)?.content).not.toMatch(/\[M\d+-P\d+\]/);
    expect(messages.at(-3)?.content).not.toContain(sourceText);
    expect(messages.at(-3)?.content).toContain(COMPOSITION_HEADING);
    expect(messages.at(-2)?.content).not.toContain('【输出要求】');
    expect(messages.at(-2)?.content).not.toContain(SOURCE_HINTS_HEADER);
    expect(messages.map(m => m.content).join('\n').split(SUMMARY_OUTPUT_PROTOCOL)).toHaveLength(2);
    const saved = memory.summaries.at(-1);
    expect(saved).toMatchObject({ text: finalSummary, level: level + 1, childIds: ids });
    expect(JSON.stringify(saved)).not.toContain('Coverage:');
  });

  it.each([
    [0, false], [1, false], [2, false], [1, true],
  ] as const)('copies numbered sources with time ranges without inflating budgets (input level=%s, custom=%s)', async (level, custom) => {
    if (custom) {
      settings.apiSettings.prompts.resummary2 = 'CUSTOM {{content}}\nBUDGET {{target_min}}-{{target_max}}';
    }
    const texts = [
      '本段能见度不足三十米，红外探测距离受限。',
      '她已经搬出旧居，生活条件改善了。',
    ];
    const ids = seedInputs(level, texts);
    const inputs = level === 0
      ? context.getContext()!.chat.map(m => m.extra!.bbs_leaf!)
      : [...memory.summaries];
    for (const input of inputs) {
      input.timeStart = summary.timeStart;
      input.timeEnd = summary.timeEnd;
    }
    const sources = texts.map((text, index) => ({
      source: `[${index + 1}]`,
      text: `(${summary.timeStart} – ${summary.timeEnd}) ${text}`,
    }));
    const content = sources.map(({ source, text }) => `${source} ${text}`).join('\n\n');
    const expected = buildResummaryPrompt({ user: 'User', char: 'Character', content, level: level + 1 });

    expect(await compress(ids)).toBe(1);

    const messages = vi.mocked(client.requestViaMainApi).mock.calls[0][0];
    expect(messages.at(-3)?.content).toBe(expected.system);
    expect(messages.at(-2)?.content).toBe(expected.user + renderSourceHints(sources));
    expect(messages.at(-2)?.content.split(SOURCE_HINTS_HEADER)).toHaveLength(2);
    expect(messages.at(-2)?.content).not.toMatch(/\[M\d+-P\d+\]/);
    expect(inputs.map(input => input.text)).toEqual(texts);
    expect(memory.summaries.at(-1)?.text).toBe(summary.summary);
    expect(messages.at(-1)?.content).toBe(RESUMMARY_THINKING_CHECKLIST);
    if (custom) {
      expect(messages.at(-2)?.content).toContain('CUSTOM ');
      expect(settings.apiSettings.prompts.resummary2).toBe('CUSTOM {{content}}\nBUDGET {{target_min}}-{{target_max}}');
    }
  });

  it('does not save JSON embedded in an unfinished audit', async () => {
    const ids = seedInputs(0);
    vi.mocked(client.requestViaMainApi).mockResolvedValue('<thinking>{"summary":"unfinished audit"}');

    expect(await compress(ids)).toBe(0);
    expect(memory.summaries).toHaveLength(0);
  });
});
