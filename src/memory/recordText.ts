import type { BaibaiMemory, RecordTextEdit, RecordTextKind } from './types';

export type RecordTextCategory = Exclude<RecordTextKind, 'protagonist'>;
type Records = Pick<BaibaiMemory, RecordTextKind>;

const editableFields = {
  items: ['desc'],
  scenes: ['desc'],
  npcs: ['title', 'desc', 'personality', 'relation', 'ties', 'outfit', 'condition', 'affinityNote'],
  protagonist: ['identity', 'appearance', 'outfit', 'condition'],
} as const;

export interface RecordTextEntry {
  kind: RecordTextKind;
  id: string;
  name: string;
  fields: Record<string, string>;
}

export function textFields(record: object, kind: RecordTextKind): Record<string, string> {
  return Object.fromEntries(Object.entries(record).filter(([key, value]) =>
    (editableFields[kind] as readonly string[]).includes(key) && typeof value === 'string' && value.trim(),
  ));
}

export function profileText(mem: Records, id: string): RecordTextEntry | undefined {
  if (id === 'protagonist') {
    return { kind: 'protagonist', id, name: '主角', fields: textFields(mem.protagonist, 'protagonist') };
  }
  const npc = mem.npcs.find(n => n.id === id);
  if (npc) return { kind: 'npcs', id, name: npc.name, fields: textFields(npc, 'npcs') };
}

export function collectRecordText(mem: Records, category: RecordTextCategory): RecordTextEntry[] {
  const entries: RecordTextEntry[] = mem[category].map(record => ({
    kind: category,
    id: record.id,
    name: 'path' in record ? record.path.join(' › ') : record.name,
    fields: textFields(record, category),
  }));
  if (category === 'npcs') {
    entries.unshift({ kind: 'protagonist', id: 'protagonist', name: '主角', fields: textFields(mem.protagonist, 'protagonist') });
  }
  return entries.filter(entry => Object.keys(entry.fields).length > 0);
}

export function applyRecordTextEdits(mem: Records, edits: RecordTextEdit[]): void {
  for (const edit of edits) {
    if (!edit || !Object.hasOwn(editableFields, edit.kind)) continue;
    const record = edit.kind === 'protagonist' ? mem.protagonist : mem[edit.kind].find(entry => entry.id === edit.id);
    if (!record) continue;
    for (const field of editableFields[edit.kind]) {
      const change = edit.fields?.[field];
      if (typeof change?.before !== 'string' || typeof change.after !== 'string') continue;
      if (Reflect.get(record, field) !== change.before) continue;
      const after = change.after.trim();
      const correction = edit.correction === true && (edit.kind === 'npcs' || edit.kind === 'protagonist');
      if (!correction && (!after || after.length >= change.before.trim().length)) continue;
      if (after) Object.assign(record, { [field]: after });
      else Reflect.deleteProperty(record, field);
    }
  }
}
