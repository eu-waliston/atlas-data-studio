import { useEffect, useState } from 'react';
import { Download, KeyRound, ShieldCheck, ShieldOff, LockKeyhole, FileText } from 'lucide-react';
import { api, downloadBlob } from '../lib/api';

type MfaStatus = { enabled: boolean; pendingSetup: boolean; recoveryCodesRemaining: number };

export function SecurityPage() {
  const [status, setStatus] = useState<MfaStatus>({ enabled: false, pendingSetup: false, recoveryCodesRemaining: 0 });
  const [secret, setSecret] = useState('');
  const [otpauthUrl, setOtpauthUrl] = useState('');
  const [code, setCode] = useState('');
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  const [requestType, setRequestType] = useState('access');
  const [details, setDetails] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  const load = async () => {
    const response = await api.get('/auth/mfa/status');
    setStatus(response.data);
  };
  useEffect(() => { load().catch((e) => setError(e.message)); }, []);

  const beginSetup = async () => {
    setBusy(true); setError(''); setNotice(''); setRecoveryCodes([]);
    try {
      const response = await api.post('/auth/mfa/setup');
      setSecret(response.data.secret);
      setOtpauthUrl(response.data.otpauthUrl);
      setNotice('Segredo criado. Cadastre-o no aplicativo autenticador e confirme com o código de seis dígitos.');
      await load();
    } catch (e) { setError(e instanceof Error ? e.message : 'Não foi possível iniciar a MFA.'); }
    finally { setBusy(false); }
  };

  const enable = async () => {
    setBusy(true); setError(''); setNotice('');
    try {
      const response = await api.post('/auth/mfa/enable', { code });
      setRecoveryCodes(response.data.recoveryCodes ?? []);
      setCode('');
      setSecret(''); setOtpauthUrl('');
      setNotice('MFA ativada. Guarde os códigos de recuperação agora. Eles não serão exibidos novamente.');
      await load();
    } catch (e) { setError(e instanceof Error ? e.message : 'Código inválido.'); }
    finally { setBusy(false); }
  };

  const disable = async () => {
    setBusy(true); setError(''); setNotice('');
    try {
      await api.post('/auth/mfa/disable', { code });
      setCode(''); setRecoveryCodes([]);
      setNotice('MFA desativada.');
      await load();
    } catch (e) { setError(e instanceof Error ? e.message : 'Não foi possível desativar a MFA.'); }
    finally { setBusy(false); }
  };

  const exportPersonalData = async () => {
    setBusy(true); setError('');
    try {
      const response = await api.get('/auth/privacy/export', { responseType: 'blob' });
      downloadBlob(response.data, 'atlas-personal-data-export.json');
      setNotice('Exportação dos dados associados à conta iniciada.');
    } catch (e) { setError(e instanceof Error ? e.message : 'Falha ao exportar seus dados.'); }
    finally { setBusy(false); }
  };

  const createPrivacyRequest = async () => {
    setBusy(true); setError(''); setNotice('');
    try {
      const response = await api.post('/auth/privacy/requests', { type: requestType, details });
      setNotice('Solicitação registrada: ' + response.data.request.id);
      setDetails('');
    } catch (e) { setError(e instanceof Error ? e.message : 'Falha ao registrar a solicitação.'); }
    finally { setBusy(false); }
  };

  return <div className="stack-lg">
    <section className="panel settings-hero">
      <div className="settings-hero-icon"><LockKeyhole size={22}/></div>
      <div><span className="eyebrow">ACCOUNT SECURITY</span><h3>Proteção da sua conta</h3><p>Use autenticação em duas etapas e mantenha códigos de recuperação em local seguro.</p></div>
      <span className="role-chip">{status.enabled ? 'MFA ATIVA' : 'MFA INATIVA'}</span>
    </section>

    {error && <div className="alert error">{error}</div>}
    {notice && <div className="alert success">{notice}</div>}

    <section className="panel settings-card">
      <div className="panel-heading"><div><span className="eyebrow">MULTI-FACTOR AUTHENTICATION</span><h3>Autenticação em duas etapas (TOTP)</h3></div><ShieldCheck size={18} color="#91b2f4"/></div>
      <p className="settings-hint">Compatível com aplicativos autenticadores que suportem TOTP. O segredo é criptografado no servidor. Códigos de recuperação são armazenados somente como hashes.</p>
      {status.enabled ? <>
        <div className="alert success">MFA ativa · {status.recoveryCodesRemaining} códigos de recuperação restantes.</div>
        <label>Código TOTP ou código de recuperação<input value={code} onChange={e=>setCode(e.target.value)} placeholder="000000 ou XXXX-XXXX-XXXX" autoComplete="one-time-code"/></label>
        <button className="button secondary" onClick={disable} disabled={busy || code.length < 6}><ShieldOff size={15}/> Desativar MFA</button>
      </> : <>
        {!secret && <button className="button primary" onClick={beginSetup} disabled={busy}><KeyRound size={15}/> Configurar MFA</button>}
        {secret && <div className="stack-md">
          <div className="alert">Cadastre manualmente este segredo no seu aplicativo autenticador. Não compartilhe esta tela.</div>
          <label>Segredo de configuração<input readOnly value={secret}/></label>
          <label>URI otpauth<input readOnly value={otpauthUrl}/></label>
          <label>Confirme o código gerado<input inputMode="numeric" autoComplete="one-time-code" value={code} onChange={e=>setCode(e.target.value)} placeholder="Código de seis dígitos"/></label>
          <button className="button primary" onClick={enable} disabled={busy || code.length < 6}>Ativar MFA</button>
        </div>}
        {status.pendingSetup && !secret && <div className="alert">Existe uma configuração pendente. Reinicie a configuração para gerar um novo segredo.</div>}
      </>}
      {recoveryCodes.length > 0 && <div className="panel">
        <h4>Códigos de recuperação</h4>
        <p className="settings-hint">Cada código pode ser usado uma única vez. Salve-os em um gerenciador de senhas.</p>
        <div className="stack-sm">{recoveryCodes.map(item=><code key={item}>{item}</code>)}</div>
        <button className="button secondary" onClick={()=>downloadBlob(new Blob([recoveryCodes.join('\n')],{type:'text/plain'}),'atlas-recovery-codes.txt')}><Download size={15}/> Salvar códigos</button>
      </div>}
    </section>

    <section className="panel settings-card">
      <div className="panel-heading"><div><span className="eyebrow">DATA SUBJECT RIGHTS</span><h3>Seus dados e privacidade</h3></div><FileText size={18} color="#91b2f4"/></div>
      <p className="settings-hint">Exporte informações associadas à sua conta ou registre uma solicitação de privacidade. Solicitações de exclusão e retificação exigem análise do responsável pela plataforma e não são executadas automaticamente.</p>
      <button className="button secondary" onClick={exportPersonalData} disabled={busy}><Download size={15}/> Exportar meus dados</button>
      <div className="divider"/>
      <label>Tipo de solicitação<select value={requestType} onChange={e=>setRequestType(e.target.value)}>
        <option value="access">Acesso</option><option value="rectification">Retificação</option><option value="deletion">Exclusão</option><option value="portability">Portabilidade</option><option value="objection">Oposição</option>
      </select></label>
      <label>Detalhes<textarea value={details} onChange={e=>setDetails(e.target.value)} rows={3} maxLength={2000} placeholder="Descreva sua solicitação (opcional)."/></label>
      <button className="button primary" onClick={createPrivacyRequest} disabled={busy}>Registrar solicitação</button>
    </section>
  </div>;
}
