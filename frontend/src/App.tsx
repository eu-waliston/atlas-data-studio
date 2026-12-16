import { createContext, useContext, useEffect, useMemo, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { Link, NavLink, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import {
  BarChart3, Bell, ChevronDown, CircleHelp, Database, Gauge, LogOut, Menu, Plus,
  ShieldCheck, Sparkles, X
} from 'lucide-react';
import { api } from './lib/api';
import { OverviewPage } from './pages/OverviewPage';
import { DatasetsPage } from './pages/DatasetsPage';
import { DatasetPage } from './pages/DatasetPage';
import { ExplorePage } from './pages/ExplorePage';
import { DashboardsPage, DashboardDetailPage } from './pages/DashboardsPage';
import { AuditPage } from './pages/AuditPage';
import { SettingsPage } from './pages/SettingsPage';
import { SecurityPage } from './pages/SecurityPage';

export type User = { id: string; fullName: string; email: string };
export type Workspace = { id: string; name: string; role: 'owner'|'admin'|'analyst'|'viewer' };
type AppContextValue = { user: User; workspace: Workspace | null; workspaces: Workspace[]; refreshWorkspaces: () => Promise<void>; setWorkspaceId: (id: string) => void };
const AppContext = createContext<AppContextValue | null>(null);
export const useApp = () => { const value = useContext(AppContext); if (!value) throw new Error('AppContext unavailable'); return value; };

function AuthPage({ mode, onAuthenticated }: { mode: 'login'|'register'; onAuthenticated: (user: User) => void }) {
  const navigate = useNavigate();
  const location = useLocation();
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [totpCode, setTotpCode] = useState('');
  const [mfaRequired, setMfaRequired] = useState(false);
  const [oidcEnabled, setOidcEnabled] = useState(false);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    const params = new URLSearchParams(location.search);
    if (params.get('mfa') === 'required') setMfaRequired(true);
    if (params.get('oidc_error')) setError('Não foi possível concluir o login SSO. Verifique a configuração do provedor.');
    if (mode === 'login') api.get('/auth/oidc/status').then((r) => setOidcEnabled(Boolean(r.data.enabled))).catch(() => setOidcEnabled(false));
  }, [mode, location.search]);

  const submit = async (event: FormEvent) => {
    event.preventDefault(); setError(''); setLoading(true);
    try {
      const response = mfaRequired
        ? await api.post('/auth/mfa/verify', { code: totpCode })
        : await api.post(`/auth/${mode}`, mode === 'register' ? { fullName, email, password } : { email, password });
      if (response.data.mfaRequired) {
        setMfaRequired(true);
        setPassword('');
        return;
      }
      onAuthenticated(response.data.user); navigate('/', { replace: true });
    } catch (err) { setError(err instanceof Error ? err.message : 'Falha na autenticação.'); }
    finally { setLoading(false); }
  };
  return <main className="auth-screen">
    <div className="auth-art"><div className="auth-grid"/><div className="auth-brand"><div className="brand-mark"><BarChart3 size={24}/></div><span>ATLAS <b>DATA STUDIO</b></span></div>
      <div className="auth-copy"><span className="eyebrow">DATA INTELLIGENCE WORKSPACE</span><h1>Do dado bruto<br/><em>à decisão confiável.</em></h1><p>Conecte, prepare, explore e transforme informação em decisões com contexto.</p><div className="auth-visual"><div className="visual-line line-one"/><div className="visual-line line-two"/><div className="visual-dot dot-one"/><div className="visual-dot dot-two"/><div className="visual-dot dot-three"/><div className="visual-orbit"/></div></div>
      <div className="auth-bottom"><span>BUILT FOR CLARITY</span><span>v1.0.0 · PRIVATE BETA</span></div>
    </div>
    <section className="auth-panel"><form className="auth-form" onSubmit={submit}>
      <div className="mobile-brand"><div className="brand-mark"><BarChart3 size={22}/></div><span>ATLAS <b>DATA STUDIO</b></span></div>
      <span className="eyebrow">{mode === 'login' ? 'BEM-VINDO DE VOLTA' : 'COMECE SUA JORNADA'}</span>
      <h2>{mode === 'login' ? 'Entre na plataforma' : 'Crie sua conta'}</h2>
      <p className="muted">{mode === 'login' ? 'Acesse seu workspace e continue suas análises.' : 'Seu primeiro workspace será criado automaticamente.'}</p>
      {mode === 'register' && <label>Nome completo<input value={fullName} onChange={e=>setFullName(e.target.value)} placeholder="Como devemos chamar você?" autoComplete="name" required minLength={2}/></label>}
      <label>E-mail<input type="email" value={email} onChange={e=>setEmail(e.target.value)} placeholder="voce@empresa.com" autoComplete="email" required/></label>
      {!mfaRequired && <label>Senha<input type="password" value={password} onChange={e=>setPassword(e.target.value)} placeholder="Mínimo de 10 caracteres" autoComplete={mode === 'login' ? 'current-password' : 'new-password'} required minLength={mode === 'register' ? 10 : 1}/></label>}
      {mfaRequired && <label>Código de autenticação<input inputMode="numeric" autoComplete="one-time-code" value={totpCode} onChange={e=>setTotpCode(e.target.value)} placeholder="Código do aplicativo ou recuperação" required minLength={6}/></label>}
      {mfaRequired && <p className="muted">Confirme sua identidade com o aplicativo autenticador ou um código de recuperação.</p>}
      {error && <div className="alert error">{error}</div>}
      <button className="button primary full" disabled={loading}>{loading ? 'Processando…' : mfaRequired ? 'Verificar código' : mode === 'login' ? 'Entrar no Atlas' : 'Criar conta'}<span>↗</span></button>
      {mode === 'login' && oidcEnabled && !mfaRequired && <a className="button secondary full" href="/api/v1/auth/oidc/start">Entrar com SSO corporativo ↗</a>}
      <div className="auth-switch">{mode === 'login' ? 'Ainda não tem uma conta?' : 'Já possui uma conta?'} <Link to={mode === 'login' ? '/register' : '/login'}>{mode === 'login' ? 'Criar conta' : 'Fazer login'}</Link></div>
      <div className="auth-security"><ShieldCheck size={15}/> Sessão protegida · Seus dados pertencem ao seu workspace</div>
    </form></section>
  </main>;
}

function Shell({ children, onLogout }: { children: ReactNode; onLogout: () => void }) {
  const { user, workspace, workspaces, setWorkspaceId } = useApp();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const location = useLocation();
  const title = useMemo(() => {
    if (location.pathname === '/') return ['Visão geral', 'Acompanhe a saúde do seu ambiente de dados.'];
    if (location.pathname.startsWith('/datasets/')) return ['Explorador de dados', 'Entenda a estrutura, qualidade e conteúdo dos seus dados.'];
    if (location.pathname === '/datasets') return ['Datasets', 'Gerencie e prepare suas fontes tabulares.'];
    if (location.pathname === '/explore') return ['Laboratório analítico', 'Investigue dimensões, métricas e relações.'];
    if (location.pathname.startsWith('/dashboards/')) return ['Dashboard', 'Visualizações para acompanhar o que importa.'];
    if (location.pathname === '/dashboards') return ['Dashboards', 'Organize análises em painéis compartilháveis.'];
    if (location.pathname === '/audit') return ['Auditoria', 'Acompanhe as atividades realizadas no workspace.'];
    if (location.pathname === '/settings') return ['Administração', 'Gerencie workspaces, membros e permissões.'];
    if (location.pathname === '/security') return ['Segurança da conta', 'Proteja seu acesso e gerencie seus dados pessoais.'];
    return ['Atlas Data Studio', ''];
  }, [location.pathname]);
  const nav = [
    { label: 'WORKSPACE', items: [
      { to: '/', label: 'Visão geral', icon: Gauge },
      { to: '/datasets', label: 'Datasets', icon: Database },
      { to: '/explore', label: 'Explorar dados', icon: Sparkles },
      { to: '/dashboards', label: 'Dashboards', icon: BarChart3 }
    ]},
    { label: 'CONTA', items: [
      { to: '/security', label: 'Segurança da conta', icon: ShieldCheck }
    ]},
    ...(workspace && ['owner','admin'].includes(workspace.role) ? [{ label: 'GOVERNANÇA', items: [
      { to: '/audit', label: 'Auditoria', icon: ShieldCheck },
      { to: '/settings', label: 'Administração', icon: ShieldCheck }
    ]}] : [])
  ];
  return <div className="app-shell">
    <aside className={`sidebar ${mobileOpen ? 'open' : ''}`}>
      <div className="sidebar-brand"><div className="brand-mark"><BarChart3 size={21}/></div><div><b>ATLAS</b><span>DATA STUDIO</span></div><button className="icon-button mobile-close" onClick={()=>setMobileOpen(false)}><X size={18}/></button></div>
      <div className="workspace-picker-wrap"><button className="workspace-picker" onClick={()=>setWorkspaceOpen(v=>!v)}><span className="workspace-avatar">{workspace?.name.slice(0,1).toUpperCase() ?? 'A'}</span><span className="workspace-label"><b>{workspace?.name ?? 'Carregando…'}</b><small>{workspace?.role ?? 'workspace'}</small></span><ChevronDown size={15}/></button>
        {workspaceOpen && <div className="workspace-menu">{workspaces.map(w=><button key={w.id} onClick={()=>{setWorkspaceId(w.id);setWorkspaceOpen(false);}} className={workspace?.id===w.id?'selected':''}><span>{w.name}</span><small>{w.role}</small></button>)}</div>}
      </div>
      <nav className="side-nav">{nav.map(section=><div className="nav-section" key={section.label}><span className="nav-caption">{section.label}</span>{section.items.map(item=><NavLink key={item.to} to={item.to} end={item.to==='/'} onClick={()=>setMobileOpen(false)} className={({isActive})=>`nav-link ${isActive?'active':''}`}><item.icon size={17}/><span>{item.label}</span>{item.to==='/datasets' && <span className="nav-pulse"/>}</NavLink>)}</div>)}</nav>
      <div className="sidebar-bottom"><div className="help-card"><div className="help-icon"><CircleHelp size={17}/></div><b>Precisa de ajuda?</b><span>Consulte a documentação do Atlas.</span><span className="help-link">Guia de uso disponível no README do projeto.</span></div><div className="sidebar-footer"><span className="status-dot"/> Ambiente analítico</div></div>
    </aside>
    {mobileOpen && <button className="mobile-backdrop" onClick={()=>setMobileOpen(false)} aria-label="Fechar menu"/>}
    <main className="main-area"><header className="topbar"><div className="topbar-left"><button className="icon-button menu-toggle" onClick={()=>setMobileOpen(true)}><Menu size={19}/></button><div className="breadcrumb"><span>Atlas</span><i>/</i><b>{title[0]}</b></div></div><div className="topbar-actions"><div className="system-status"><span className="status-dot"/> Workspace ativo</div><button className="icon-button" title="Notificações"><Bell size={18}/><i className="notification-dot"/></button><div className="profile-menu"><div className="profile-avatar">{user.fullName.split(' ').map(p=>p[0]).slice(0,2).join('').toUpperCase()}</div><div><b>{user.fullName}</b><small>{user.email}</small></div><button className="icon-button" title="Sair" onClick={onLogout}><LogOut size={17}/></button></div></div></header>
      <section className="page-content"><div className="page-heading"><div><span className="eyebrow">{workspace?.name?.toUpperCase() ?? 'WORKSPACE'}</span><h1>{title[0]}</h1><p>{title[1]}</p></div><div className="heading-actions"><span className="live-tag">DATA WORKSPACE</span></div></div>{children}</section>
      <footer className="page-footer"><span>ATLAS DATA STUDIO <b>·</b> v1.0.0</span><span>DO DADO BRUTO À DECISÃO CONFIÁVEL</span></footer>
    </main>
  </div>;
}

export default function App() {
  const [user, setUser] = useState<User | null>(null);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [workspaceId, setWorkspaceIdState] = useState('');
  const [loading, setLoading] = useState(true);
  const location = useLocation();
  const refreshWorkspaces = async () => {
    const result = await api.get('/workspaces');
    const next = result.data.workspaces as Workspace[];
    setWorkspaces(next);
    setWorkspaceIdState((current) => next.some(w=>w.id===current) ? current : next[0]?.id ?? '');
  };
  useEffect(() => {
    api.get('/auth/me').then(async (response) => { setUser(response.data.user); await refreshWorkspaces(); })
      .catch(() => setUser(null)).finally(() => setLoading(false));
  }, []);
  useEffect(() => { if (user) refreshWorkspaces().catch(()=>{}); }, [user?.id]);
  const workspace = workspaces.find(w=>w.id===workspaceId) ?? workspaces[0] ?? null;
  const context = useMemo<AppContextValue | null>(() => user ? ({ user, workspace, workspaces, refreshWorkspaces, setWorkspaceId: setWorkspaceIdState }) : null, [user, workspace, workspaces]);
  const onLogout = async () => { try { await api.post('/auth/logout'); } finally { setUser(null); setWorkspaces([]); setWorkspaceIdState(''); } };
  if (loading) return <div className="app-loading"><div className="brand-mark"><BarChart3 size={22}/></div><span>Preparando seu workspace…</span></div>;
  if (!user) {
    const mode = location.pathname === '/register' ? 'register' : 'login';
    return <Routes><Route path="/register" element={<AuthPage mode="register" onAuthenticated={setUser}/>}/><Route path="*" element={<AuthPage mode={mode} onAuthenticated={setUser}/>}/></Routes>;
  }
  return <AppContext.Provider value={context!}><Shell onLogout={onLogout}><Routes>
    <Route path="/" element={<OverviewPage/>}/>
    <Route path="/datasets" element={<DatasetsPage/>}/>
    <Route path="/datasets/:datasetId" element={<DatasetPage/>}/>
    <Route path="/explore" element={<ExplorePage/>}/>
    <Route path="/dashboards" element={<DashboardsPage/>}/>
    <Route path="/dashboards/:dashboardId" element={<DashboardDetailPage/>}/>
    <Route path="/audit" element={<AuditPage/>}/>
    <Route path="/settings" element={<SettingsPage/>}/>
    <Route path="/security" element={<SecurityPage/>}/>
    <Route path="*" element={<Navigate to="/" replace/>}/>
  </Routes></Shell></AppContext.Provider>;
}
