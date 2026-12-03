import { playChatEntrance } from '../../utils/chatTransitions.ts';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';

const estimatedHeight = 90;
const overscan = 500;

function rowAt(offsets: number[], pixel: number) {
  let low = 0;
  let high = offsets.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (offsets[middle] <= pixel) low = middle;
    else high = middle - 1;
  }
  return low;
}

export function VirtualMessages<T extends { message: { id: string; seq: string } }>({ rows, timeline, atBottom, live, targetId, reveal, render }: {
  rows: T[];
  timeline: RefObject<HTMLDivElement | null>;
  atBottom: RefObject<boolean>;
  live: boolean;
  targetId?: string;
  reveal?: { id: string };
  render: (row: T) => ReactNode;
}) {
  const list = useRef<HTMLDivElement>(null);
  const sizes = useRef(new Map<string, number>());
  const [measurement, setMeasurement] = useState(0);
  const [view, setView] = useState({ top: 0, height: 0 });
  const layout = useMemo(() => {
    const offsets = [0];
    const indexes = new Map<string, number>();
    rows.forEach(({ message }, index) => {
      indexes.set(message.id, index);
      offsets.push(offsets[index] + (sizes.current.get(message.id) ?? estimatedHeight));
    });
    return { offsets, indexes, rows };
  }, [rows, measurement]);
  const previous = useRef<{ layout: typeof layout; top: number } | null>(null);
  const newest = useRef<bigint | null>(null);
  const shownTarget = useRef<string | undefined>(undefined);
  const lastReveal = useRef<typeof reveal>(undefined);
  const { offsets, indexes } = layout;
  const first = rowAt(offsets, view.top - overscan);
  const end = Math.min(rows.length, rowAt(offsets, view.top + view.height + overscan) + 1);
  const total = offsets[rows.length];

  useEffect(() => {
    const scroller = timeline.current;
    const content = list.current;
    if (!scroller || !content) return;
    const sync = () => {
      const top = scroller.scrollTop - content.offsetTop;
      const height = scroller.clientHeight;
      setView(current => current.top === top && current.height === height ? current : { top, height });
    };
    const observer = new ResizeObserver(() => {
      if (atBottom.current && !targetId) scroller.scrollTop = scroller.scrollHeight;
      sync();
    });
    scroller.addEventListener('scroll', sync, { passive: true });
    observer.observe(scroller);
    if (scroller.firstElementChild) observer.observe(scroller.firstElementChild);
    sync();
    return () => { scroller.removeEventListener('scroll', sync); observer.disconnect(); };
  }, [timeline, atBottom, targetId]);

  useLayoutEffect(() => {
    const scroller = timeline.current;
    const content = list.current;
    if (!scroller || !content) return;
    const top = content.offsetTop;
    const old = previous.current;
    const target = targetId ? indexes.get(targetId) : undefined;
    const revealed = reveal && lastReveal.current !== reveal ? indexes.get(reveal.id) : undefined;
    if (revealed !== undefined) {
      lastReveal.current = reveal;
      const start = top + offsets[revealed];
      const end = top + offsets[revealed + 1];
      if (start < scroller.scrollTop || end > scroller.scrollTop + scroller.clientHeight) {
        atBottom.current = false;
        scroller.scrollTop = start - 40;
      }
    } else if (targetId && target !== undefined && shownTarget.current !== targetId) {
      shownTarget.current = targetId;
      scroller.scrollTop = top + offsets[target] - 40;
    } else if (atBottom.current && !targetId) {
      scroller.scrollTop = scroller.scrollHeight;
    } else if (old) {
      const relative = scroller.scrollTop - old.top;
      const index = rowAt(old.layout.offsets, relative);
      const id = old.layout.rows[index]?.message.id;
      const next = id ? indexes.get(id) : undefined;
      if (next !== undefined) scroller.scrollTop = top + offsets[next] + relative - old.layout.offsets[index];
    }
    previous.current = { layout, top };
    const nextTop = scroller.scrollTop - top;
    const height = scroller.clientHeight;
    setView(current => current.top === nextTop && current.height === height ? current : { top: nextTop, height });
  }, [layout, offsets, indexes, timeline, atBottom, targetId, reveal]);

  useLayoutEffect(() => {
    if (!live) return;
    const latest = rows.at(-1)?.message.seq;
    const before = newest.current;
    if (latest && (before === null || BigInt(latest) > before)) newest.current = BigInt(latest);
    else if (before === null) newest.current = 0n;
    if (before === null || newest.current === before) return;
    const visibleRows = list.current?.children;
    rows.slice(first, end).forEach(({ message }, index) => {
      const node = visibleRows?.[index];
      if (BigInt(message.seq) > before && node instanceof HTMLElement) playChatEntrance(node, 0, 6);
    });
  }, [rows, first, end, live]);

  useLayoutEffect(() => {
    const content = list.current;
    if (!content) return;
    const measure = (nodes: Iterable<Element>) => {
      let changed = false;
      for (const node of nodes) {
        const id = (node as HTMLElement).dataset.virtualMessage;
        if (!id) continue;
        const height = node.getBoundingClientRect().height;
        if (height > 0 && sizes.current.get(id) !== height) {
          sizes.current.set(id, height);
          changed = true;
        }
      }
      if (changed) setMeasurement(value => value + 1);
    };
    const observer = new ResizeObserver(entries => measure(entries.map(entry => entry.target)));
    const nodes = content.querySelectorAll('[data-virtual-message]');
    nodes.forEach(node => observer.observe(node));
    measure(nodes);
    return () => observer.disconnect();
  }, [rows, first, end]);

  return <div ref={list} style={{ paddingTop: offsets[first], paddingBottom: total - offsets[end] }}>
    {rows.slice(first, end).map(row => <div key={row.message.id} className="flow-root" data-virtual-message={row.message.id}>
      {render(row)}
    </div>)}
  </div>;
}
