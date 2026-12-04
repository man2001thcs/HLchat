import { LoadingInline } from './ChatLoading.tsx';
import { lazy, Suspense, useMemo, useState } from 'react';
import { useT } from '../../i18n/index.ts';
import { actionButton, field, iconButton } from './Composer.tsx';

const categories = ['faces', 'people', 'components', 'animals', 'food', 'travel', 'activities', 'objects', 'symbols', 'flags'] as const;
const recentKey = 'npc-chat-recent-emoji';
const bytes = new TextEncoder();

function readRecent(): string[] {
  try {
    const recent = JSON.parse(localStorage.getItem(recentKey) ?? '[]');
    return Array.isArray(recent) ? recent.filter(value => typeof value === 'string').slice(0, 24) : [];
  } catch { return []; }
}

const EmojiGrid = lazy(async () => {
  const { default: data } = await import('./emoji/emojiData.ts');
  return { default: function EmojiGrid({ select, maxBytes }: { select: (value: string) => void; maxBytes: number }) {
    const t = useT();
    const [label, setLabel] = useState('');
    const [query, setQuery] = useState('');
    const [category, setCategory] = useState(0);
    const [limit, setLimit] = useState(240);
    const [recent, setRecent] = useState(readRecent);
    const [variants, setVariants] = useState<string | null>(null);
    const search = query.trim().toLowerCase().split(/\s+/);
    const results = useMemo(() => {
      const groups = query.trim() ? data.flat() : data[category];
      return groups.filter(([name, keywords, glyphs]) => {
        const terms = name.toLowerCase() + ' ' + keywords.toLowerCase();
        return search.every(word => terms.includes(word) || glyphs.some(glyph => glyph === word));
      });
    }, [query, category]);
    const pick = (glyph: string) => {
      const next = [glyph, ...recent.filter(item => item !== glyph)].slice(0, 24);
      setRecent(next);
      try { localStorage.setItem(recentKey, JSON.stringify(next)); } catch { /* storage unavailable */ }
      setVariants(null);
      select(glyph);
    };
    const valid = (glyph: string) => bytes.encode(glyph).length <= maxBytes;
    return <div className="space-y-2">
      <input className={field} type="search" onKeyDown={event => { if (event.key === 'Enter') event.preventDefault(); }} value={query} placeholder={t('chat.emojiSearch')} aria-label={t('chat.emojiSearch')}
        onChange={event => { setQuery(event.target.value); setLimit(240); setVariants(null); }} />
      {!query.trim() && <>
        {recent.some(valid) && <section>
          <h3 className="text-xs font-semibold">{t('chat.emojiRecent')}</h3>
          <div className="flex flex-wrap">{recent.filter(valid).map(glyph =>
            <button key={glyph} type="button" className={iconButton + ' text-xl'} onClick={() => pick(glyph)}>{glyph}</button>)}</div>
        </section>}
        <nav className="flex gap-1 overflow-x-auto" data-no-swipe aria-label={t('chat.emoji')}>
          {categories.map((key, index) => <button key={key} type="button" aria-pressed={category === index}
            className={'min-h-11 shrink-0 rounded-lg border border-slate-300 px-3 text-xs font-semibold hover:bg-slate-100 ' + (category === index ? 'bg-slate-100' : '')}
            onClick={() => { setCategory(index); setLimit(240); setVariants(null); }}>{t(`chat.emojiGroups.${key}`)}</button>)}
        </nav>
      </>}
      <p className="min-h-5 truncate text-xs text-slate-600" aria-hidden="true">{label || '\u00a0'}</p>
      <div className="flex flex-wrap">
        {results.slice(0, limit).map(([name, , glyphs]) => {
          const matches = glyphs.filter(valid);
          const first = matches.find(glyph => glyph === query.trim()) ?? matches[0];
          if (!first) return null;
          return <div key={first} className={variants === first ? 'basis-full rounded-lg bg-slate-50' : 'relative'}>
            <button type="button" className={iconButton + ' text-xl'} aria-label={name} onPointerEnter={() => setLabel(name)} onPointerLeave={() => setLabel('')} onFocus={() => setLabel(name)} onBlur={() => setLabel('')} onClick={() => pick(first)}>{first}</button>
            {matches.length > 1 && <button type="button" aria-expanded={variants === first}
              aria-label={t('chat.emojiVariants') + ' · ' + name} className={iconButton + ' text-xs text-slate-600'}
              onClick={() => setVariants(variants === first ? null : first)}>▾</button>}
            {variants === first && matches.slice(1).map(glyph => <button key={glyph} type="button" className={iconButton + ' text-xl'}
              onClick={() => pick(glyph)}>{glyph}</button>)}
          </div>;
        })}
      </div>
      {results.length > limit && <button type="button" className={actionButton} onClick={() => setLimit(limit + 240)}>{t('chat.moreExpressions')}</button>}
      {!results.length && <p className="text-sm text-slate-600">{t('chat.expressionEmpty')}</p>}
    </div>;
  } };
});

export function EmojiPicker({ select, reaction = false, maxBytes = reaction ? 16 : Infinity }: { select: (value: string) => void; reaction?: boolean; maxBytes?: number }) {
  const t = useT();
  return <Suspense fallback={<LoadingInline />}><EmojiGrid select={select} maxBytes={maxBytes} /></Suspense>;
}
