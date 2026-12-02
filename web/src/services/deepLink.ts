export type RecordKind = 'production-order' | 'manual-weighing' | 'bagging-request' | 'production-plan-run';
export interface OpenRecord { kind:RecordKind; id:string; code:string; planId?:string }
export const OPEN_RECORD_EVENT='npc:open-record';
const pending=new Map<RecordKind,OpenRecord>();
export function requestOpenRecord(record:OpenRecord) {
  pending.set(record.kind,{...record});
  if(typeof window!=='undefined') window.dispatchEvent(new Event(OPEN_RECORD_EVENT));
}
export function consumeOpenRecord(kind:RecordKind):OpenRecord|undefined {
  const record=pending.get(kind);pending.delete(kind);return record;
}

export interface ErpRecordLink { type: RecordKind; id: string; code?: string; planId?: string }

export const recordTabs: Record<RecordKind, 'bin-management' | 'products' | 'production-plan'> = {
  'production-order': 'bin-management',
  'manual-weighing': 'bin-management',
  'bagging-request': 'products',
  'production-plan-run': 'production-plan',
};

export function parseErpRecordLink(text: string, origin = window.location.origin): ErpRecordLink | undefined {
  for (const token of text.match(/https?:\/\/[^\s<>]+|(?:^|(?<=\s))\/\?[^\s<>]+/g) ?? []) {
    try {
      const url = new URL(token.replace(/[),.;!?]+$/, ''), origin);
      const type = url.searchParams.get('record') as RecordKind;
      const id = url.searchParams.get('id');
      const planId = url.searchParams.get('planId');
      const code = url.searchParams.get('recordCode');
      if (url.origin === origin && Object.hasOwn(recordTabs, type) && id && /^[\w-]{1,128}$/.test(id)) {
        if (type === 'production-plan-run' && (!planId || !/^[\w-]{1,128}$/.test(planId))) continue;
        return { type, id, ...(code ? { code } : {}), ...(type === 'production-plan-run' && planId ? { planId } : {}) };
      }
    } catch { /* Ignore malformed links in plain text. */ }
  }
}

export function erpRecordUrl(record: ErpRecordLink) {
  return '/?' + new URLSearchParams({ record: record.type, id: record.id, ...(record.code ? { recordCode: record.code } : {}), ...(record.planId ? { planId: record.planId } : {}) });
}
