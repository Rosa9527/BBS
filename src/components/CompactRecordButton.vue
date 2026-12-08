<script setup lang="ts">
import Icon from '@/components/Icon.vue';
import { compactRecordText, recordTextBusy } from '@/memory/engine';
import { collectRecordText, type RecordTextCategory } from '@/memory/recordText';
import { memory } from '@/memory/store';
import { toast } from '@/st/toast';
import { computed } from 'vue';

const props = defineProps<{ category: RecordTextCategory }>();
const busy = computed(() => recordTextBusy[props.category]);
const available = computed(() => collectRecordText(memory, props.category).length > 0);

async function compact() {
  try {
    const count = await compactRecordText(props.category);
    if (count) toast(`已精简 ${count} 个条目的描述`, 'success');
    else toast('没有可保存的精简结果', 'info');
  } catch (error) {
    toast(error instanceof Error ? error.message : 'AI 精简失败，请重试。', 'error');
  }
}
</script>

<template>
  <button
    class="bbs-btn bbs-compact-records"
    type="button"
    :disabled="busy || !available"
    :aria-busy="busy"
    :title="available ? '让 AI 精简并保存本页的描述文字' : '本页暂无可精简的描述'"
    @click="compact"
  >
    <Icon name="sparkles" aria-hidden="true" />
    {{ busy ? '精简中…' : 'AI 精简' }}
  </button>
</template>

<style scoped>
.bbs-compact-records {
  padding: 4px 8px;
  font-size: 12px;
  white-space: nowrap;
}
</style>
