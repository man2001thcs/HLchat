import { useState, type FormEvent } from 'react';
import { Plus, X } from 'lucide-react';
import { useT } from '../../i18n/index.ts';
import { chatBasicsApi, chatError, type ChatMessage, type ChatPerson, type PollInput } from '../../services/chatApi.ts';
import { showAlert, showConfirm } from '../common/dialogs.tsx';
import { Modal } from './ChatModal.tsx';
import { actionButton, field, iconButton } from './Composer.tsx';

export function CreatePoll({ close, send }: { close: () => void; send: (poll: PollInput) => void }) {
  const t = useT();
  const [question, setQuestion] = useState('');
  const [options, setOptions] = useState(['', '']);
  const [anonymous, setAnonymous] = useState(true);
  const [multiple, setMultiple] = useState(false);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    send({ question: question.trim(), options: options.map(value => value.trim()), anonymous, multiple });
    close();
  };
  return <Modal title={t('chat.poll')} onClose={close} footer={
    <button type="submit" form="chat-poll-form" className={actionButton}
      disabled={!question.trim() || options.some(option => !option.trim()) || new Set(options.map(option => option.trim())).size !== options.length}>
      {t('chat.send')}
    </button>}>
    <form id="chat-poll-form" className="space-y-2" onSubmit={submit}>
      <input className={field} value={question} onChange={event => setQuestion(event.target.value)} maxLength={300}
        aria-label={t('chat.pollQuestion')} placeholder={t('chat.pollQuestion')} />
      {options.map((value, index) => <div key={index} className="flex gap-1">
        <input className={field} value={value} maxLength={100} onChange={event => setOptions(options.map((old, i) => i === index ? event.target.value : old))}
          aria-label={t('chat.pollOption', { n: index + 1 })} placeholder={t('chat.pollOption', { n: index + 1 })} />
        {options.length > 2 && <button type="button" className={iconButton} aria-label={t('chat.pollRemoveOption')}
          onClick={() => setOptions(options.filter((_, i) => i !== index))}><X size={16} /></button>}
      </div>)}
      {options.length < 10 && <button type="button" className={actionButton + ' inline-flex items-center gap-1'} onClick={() => setOptions([...options, ''])}>
        <Plus size={16} />{t('chat.pollAddOption')}
      </button>}
      <label className="flex min-h-10 items-center gap-2 text-sm">
        <input type="checkbox" checked={anonymous} onChange={event => setAnonymous(event.target.checked)} />{t('chat.pollAnonymous')}
      </label>
      <label className="flex min-h-10 items-center gap-2 text-sm">
        <input type="checkbox" checked={multiple} onChange={event => setMultiple(event.target.checked)} />{t('chat.pollMultiple')}
      </label>
    </form>
  </Modal>;
}

export function PollCard({ message, members, canClose }: { message: ChatMessage; members: ChatPerson[]; canClose: boolean }) {
  const t = useT();
  const [choices, setChoices] = useState<number[]>();
  const [busy, setBusy] = useState(false);
  const [showVoters, setShowVoters] = useState(false);
  const poll = message.poll;
  if (!poll) return null;
  const mine = choices ?? poll.results.filter(option => option.mine).map(option => option.index);
  const vote = async (selected: number[], close = false) => {
    setBusy(true);
    try { await chatBasicsApi.poll(message.id, selected, close); setChoices(undefined); }
    catch (error) { void showAlert(chatError(t, error)); }
    finally { setBusy(false); }
  };
  return <div className="space-y-1 rounded-lg bg-white p-2 text-slate-900">
    <p className="font-semibold">{poll.question}</p>
    <p className="text-xs">{t(poll.anonymous ? 'chat.pollAnonymous' : 'chat.pollPublic')} · {t(poll.closed_at ? 'chat.pollClosed' : poll.multiple ? 'chat.pollMultiple' : 'chat.pollSingle')}</p>
    {poll.options.map((label, index) => {
      const result = poll.results.find(option => option.index === index);
      return <div key={index}>
        <button type="button" className={actionButton + ' flex w-full items-center justify-between gap-2 text-left ' + (mine.includes(index) ? 'bg-sky-100' : '')}
          aria-pressed={mine.includes(index)} disabled={busy || !!poll.closed_at} onClick={() => {
            const next = mine.includes(index) ? mine.filter(value => value !== index) : poll.multiple ? [...mine, index] : [index];
            if (poll.multiple) setChoices(next);
            else void vote(next);
          }}><span className="min-w-0 [overflow-wrap:anywhere]">{label}</span><span className="text-xs">{result?.count ?? 0}</span></button>
        {showVoters && !poll.anonymous && !!result?.voters?.length && <p className="px-2 text-xs">
          {result.voters.map(id => members.find(person => person.id === id)?.name ?? t('chat.unnamed')).join(', ')}
        </p>}
      </div>;
    })}
    <div className="flex flex-wrap gap-1">
      {poll.multiple && !poll.closed_at && <button type="button" className={actionButton} disabled={busy || !choices}
        onClick={() => void vote(mine)}>{t('chat.pollVote')}</button>}
      {!poll.anonymous && <button type="button" className={actionButton} onClick={() => setShowVoters(!showVoters)}
        aria-pressed={showVoters}>{t('chat.pollVoters')}</button>}
      {canClose && !poll.closed_at && <button type="button" className={actionButton} disabled={busy} onClick={() => void (async () => {
        if (await showConfirm(t('chat.pollClose'))) await vote([], true);
      })()}>{t('chat.pollClose')}</button>}
    </div>
  </div>;
}
