import { LANGUAGES, useT, type TKey } from '../i18n/index.ts';
import { setLocalPreferences, usePreferences, type UserPreferences } from '../services/preferenceStore.ts';
import { chatInput } from '../components/chat/ChatLogin.tsx';

const controls = {
  theme: [['light', 'prefs.light'], ['dark', 'prefs.dark'], ['system', 'prefs.system']],
  fontScale: [['sm', 'prefs.small'], ['md', 'prefs.medium'], ['lg', 'prefs.large']],
  reduceMotion: [['system', 'prefs.system'], ['on', 'prefs.on'], ['off', 'prefs.off']],
} as const satisfies Record<string, readonly (readonly [string, TKey])[]>;

export function DisplaySettings() {
  const t = useT();
  const prefs = usePreferences();
  const select = <K extends keyof typeof controls>(key: K, label: TKey) => <label className="grid gap-1">
    {t(label)}
    <select className={chatInput} value={prefs[key]} onChange={event => setLocalPreferences({ [key]: event.target.value })}>
      {controls[key].map(([value, text]) => <option key={value} value={value}>{t(text)}</option>)}
    </select>
  </label>;
  return <section className="mx-auto grid w-full max-w-md gap-4 p-4 text-sm">
    <h2 className="text-sm font-bold sm:text-base">{t('prefs.title')}</h2>
    <label className="grid gap-1">{t('prefs.language')}
      <select className={chatInput} value={prefs.language} onChange={event => setLocalPreferences({ language: event.target.value as UserPreferences['language'] })}>
        {LANGUAGES.map(language => <option key={language.id} value={language.id}>{language.label}</option>)}
      </select>
    </label>
    {select('theme', 'prefs.theme')}
    {select('fontScale', 'prefs.font')}
    {select('reduceMotion', 'prefs.motion')}
    <label className="grid gap-1">{t('prefs.chrome')}
      <input className={chatInput} type="color" value={prefs.chromeColor} onChange={event => setLocalPreferences({ chromeColor: event.target.value })} />
    </label>
  </section>;
}
