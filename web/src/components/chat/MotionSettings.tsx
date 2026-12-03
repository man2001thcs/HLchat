import { useId } from 'react';
import { useT } from '../../i18n/index.ts';
import { setLocalPreferences, usePreferences } from '../../services/preferenceStore.ts';
import { chatInput } from './ChatLogin.tsx';

const options = { system: 'prefs.system', off: 'prefs.on', on: 'prefs.off' } as const;

export function MotionSettings({ embedded = false }: { embedded?: boolean }) {
  const t = useT();
  const description = useId();
  const { reduceMotion } = usePreferences();
  return <div className="grid min-w-0 gap-1 text-sm">
    {embedded ? <span>{t('prefs.motion')}</span> :
      <label htmlFor={description + '-select'}>{t('prefs.motion')}</label>}
    {embedded ? <span className="font-semibold">{t(options[reduceMotion])}</span> :
      <select id={description + '-select'} aria-describedby={description} className={chatInput}
        value={reduceMotion} onChange={event => {
          const value = event.currentTarget.value;
          if (value === 'system' || value === 'off' || value === 'on') setLocalPreferences({ reduceMotion: value });
        }}>
        {Object.entries(options).map(([value, label]) => <option key={value} value={value}>{t(label)}</option>)}
      </select>}
    <p id={description} className="text-xs text-slate-600">{t(embedded ? 'prefs.motionErp' : 'prefs.motionDescription')}</p>
  </div>;
}
