<script setup lang="ts">
import { computed, ref, shallowRef } from 'vue';
import Icon from '@/components/Icon.vue';
import ModalMask from '@/components/ModalMask.vue';
import { proposeProfileCorrection, recordTextBusy } from '@/memory/engine';
import { textFields } from '@/memory/recordText';
import { memory } from '@/memory/store';
import type { MemNpc } from '@/memory/types';
import { toast } from '@/st/toast';

const props = defineProps<{ npc?: MemNpc }>();
const labels: Record<string, string> = {
  title: '身份', identity: '身份', desc: '外貌', appearance: '外貌', personality: '性格',
  relation: '与主角的关系', ties: '与其他角色的关系', outfit: '当前着装', condition: '身体状态', affinityNote: '好感说明',
};
const busy = ref(false);
const preview = shallowRef<Awaited<ReturnType<typeof proposeProfileCorrection>> | null>(null);
const selected = ref<string[]>([]);
const available = computed(() => {
  const fields = props.npc ? textFields(props.npc, 'npcs') : textFields(memory.protagonist, 'protagonist');
  return Object.keys(fields).length > 0;
});
const title = computed(() => {
  if (busy.value) return 'AI 正在校正档案…';
  if (!available.value) return '暂无可校正的档案文字';
  if (recordTextBusy.npcs) return '正在精简全部角色';
  return 'AI 精简校正 · ' + (props.npc?.name ?? '主角');
});

async function review() {
  if (busy.value) return;
  busy.value = true;
  try {
    const result = await proposeProfileCorrection(props.npc?.id ?? 'protagonist');
    selected.value = Object.keys(result.fields);
    if (selected.value.length) preview.value = result;
    else toast('这份档案无需修改。', 'info');
  } catch (error) {
    toast(error instanceof Error ? error.message : '档案校正失败，请重试。', 'error');
  } finally {
    busy.value = false;
  }
}

function apply() {
  if (!preview.value || !selected.value.length) return;
  try {
    preview.value.apply(selected.value);
    toast('已保存所选的档案修改。', 'success');
  } catch (error) {
    toast(error instanceof Error ? error.message : '无法保存档案修改。', 'error');
  }
  preview.value = null;
}
</script>

<template>
  <button
    type="button"
    class="bbs-item-act bbs-correct-profile"
    :title="title"
    :aria-label="title"
    :aria-busy="busy"
    :disabled="busy || !available || recordTextBusy.npcs"
    @click="review"
  >
    <Icon :name="busy ? 'refresh' : 'sparkles'" :size="17" />
  </button>
  <ModalMask v-if="preview" open @close="preview = null">
    <div class="bbs-modal" role="dialog" aria-modal="true" aria-label="AI 精简校正" @keydown.esc.stop="preview = null">
      <header class="bbs-modal-head">
        <span class="bbs-modal-title">AI 精简校正 · {{ preview.name }}</span>
        <button class="bbs-btn" type="button" aria-label="关闭" @click="preview = null"><Icon name="close" /></button>
      </header>
      <label v-for="(change, key) in preview.fields" :key="key" class="bbs-correction-row">
        <input v-model="selected" type="checkbox" class="bbs-checkbox" :value="key" />
        <span>
          <strong>{{ labels[key] }}</strong>
          <span class="bbs-correction-before">原文　{{ change.before }}</span>
          <span :class="{ 'bbs-correction-clear': !change.after }">{{ change.after ? '建议　' + change.after : '建议清空此栏' }}</span>
        </span>
      </label>
      <footer class="bbs-modal-foot">
        <button class="bbs-btn" type="button" @click="preview = null">取消</button>
        <button class="bbs-btn bbs-btn-primary" type="button" :disabled="!selected.length" @click="apply">
          应用所选（{{ selected.length }}）
        </button>
      </footer>
    </div>
  </ModalMask>
</template>

<style scoped>
.bbs-correct-profile:disabled {
  cursor: default;
  opacity: 0.45;
}
.bbs-correct-profile[aria-busy="true"] {
  color: var(--bbs-accent);
  cursor: progress;
  opacity: 1;
}
@media (prefers-reduced-motion: no-preference) {
  .bbs-correct-profile[aria-busy="true"] .bbs-icon {
    animation: correction-spin 1s linear infinite;
  }
}
@keyframes correction-spin {
  to { transform: rotate(360deg); }
}
.bbs-correction-row {
  display: flex;
  gap: 10px;
  padding: 10px;
  border: 1px solid var(--bbs-line);
  border-radius: var(--bbs-radius);
  background: var(--bbs-surface);
  cursor: pointer;
  font-size: 13px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.bbs-correction-row input {
  align-self: flex-start;
  accent-color: var(--bbs-accent);
}
.bbs-correction-before {
  display: block;
  color: var(--bbs-ink-muted);
  margin: 4px 0;
}
.bbs-correction-clear {
  color: var(--bbs-danger);
}
</style>
