import { useState } from 'react';
import { getDefaultProvider, setDefaultProvider } from '../services/llm/defaultProvider';
import {
  DEFAULT_LOCAL_ENDPOINT, discoverLocalModels, LOCAL_PROVIDER_ID,
  LOCAL_TEST_PROMPT, readLocalConnection, saveLocalConnection, testLocalChat,
} from '../services/llm/providers/local-openai';
import s from './h18/ProfilePage.module.css';

export default function LocalOpenAIForm({
  onChange, onBack, saveLabel = '儲存並設為預設',
}: { onChange: (saved: boolean) => void; onBack?: () => void; saveLabel?: string }) {
  const [saved, setSaved] = useState(readLocalConnection);
  const [endpoint, setEndpoint] = useState(saved?.endpoint ?? DEFAULT_LOCAL_ENDPOINT);
  const [models, setModels] = useState<string[]>(saved ? [saved.model] : []);
  const [selected, setSelected] = useState(saved?.model ?? '');
  const [loading, setLoading] = useState(false);
  const [testing, setTesting] = useState(false);
  const [success, setSuccess] = useState('');
  const [error, setError] = useState('');
  const busy = loading || testing;

  async function testChat() {
    setTesting(true);
    setSuccess('');
    setError('');
    try {
      const result = await testLocalChat({ endpoint, model: selected });
      if (result.ok) setSuccess(result.message);
      else setError(result.message);
    } finally {
      setTesting(false);
    }
  }

  async function discover() {
    setLoading(true);
    setSuccess('');
    setError('');
    setModels([]);
    setSelected('');
    try {
      const ids = await discoverLocalModels(endpoint);
      setModels(ids);
      setSelected(ids.includes(selected) ? selected : ids[0]);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }

  function save(clear = false) {
    setSuccess('');
    try {
      saveLocalConnection(clear ? null : { endpoint, model: selected });
      // Clearing connection details does not authorize a cloud fallback.
      if (!clear) {
        setDefaultProvider(LOCAL_PROVIDER_ID);
        if (getDefaultProvider() !== LOCAL_PROVIDER_ID) {
          throw new Error('無法變更預設服務。請檢查本機儲存空間，再重新儲存。');
        }
      }
      setSaved(readLocalConnection());
      setError('');
      if (clear) {
        setModels([]);
        setSelected('');
      }
      onChange(!clear);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <div className={s.modalForm}>
      <label className={s.modalField}>
        <span className={s.modalLabel}>本機 API 網址</span>
        <input
          className={`${s.input} ${s.inputMono} ${s.inputWide}`}
          value={endpoint}
          placeholder={DEFAULT_LOCAL_ENDPOINT}
          disabled={busy}
          onChange={(e) => {
            setEndpoint(e.target.value);
            setSuccess('');
            setModels([]);
            setSelected('');
            setError('');
          }}
        />
      </label>
      <p className={s.modalHelp}>
        僅接受 127.0.0.1 或 localhost，無需金鑰。請先啟動信任的本機服務或 SSH 通道。
        設為預設後，即使連線失敗或清除本機設定，也不會自動改用雲端。
      </p>
      <button type="button" className={s.btn} onClick={discover} disabled={busy || !endpoint.trim()}>
        {loading ? '讀取中…' : '讀取模型'}
      </button>
      {models.length > 0 && (
        <label className={s.modalField}>
          <span className={s.modalLabel}>模型</span>
          <select className={s.select} value={selected} disabled={busy} onChange={(e) => {
            setSelected(e.target.value);
            setSuccess('');
            setError('');
          }}>
            {models.map((id) => <option key={id} value={id}>{id}</option>)}
          </select>
        </label>
      )}
      {selected && (
        <>
          <p className={s.modalHelp}>
            讀取清單無法確認能否對話。按「測試對話」才會向所選模型送出「{LOCAL_TEST_PROMPT}」，不傳課堂內容，也不儲存設定。
          </p>
          <button type="button" className={s.btn} onClick={testChat} disabled={busy}>
            {testing ? '測試中…' : '測試對話'}
          </button>
        </>
      )}
      {success && <div role="status" className={s.modalHelp}>{success}</div>}
      {error && <div role="alert" className={s.modalErrorBox}>{error}</div>}
      <div className={s.modalActions}>
        {onBack && <button type="button" className={s.btn} onClick={onBack}>返回</button>}
        {saved && (
          <button type="button" className={`${s.btn} ${s.btnDanger}`} onClick={() => save(true)} disabled={busy}>
            清除本機設定
          </button>
        )}
        <div style={{ flex: 1 }} />
        <button type="button" className={`${s.btn} ${s.btnPrimary}`}
          onClick={() => save()} disabled={busy || !selected}>
          {saveLabel}
        </button>
      </div>
    </div>
  );
}
