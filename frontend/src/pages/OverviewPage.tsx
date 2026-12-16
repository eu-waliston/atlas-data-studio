import { useEffect, useState } from 'react';
import { Activity, ArrowUpRight, BarChart3, Database, FileSpreadsheet, Plus, Sparkles, Table2, UploadCloud } from 'lucide-react';
import { Link } from 'react-router-dom';
import { api } from '../lib/api';
import { useApp } from '../App';
import { dateTime, number } from '../lib/api';

type Overview = { metrics: { datasets: number; dashboards: number; rows: number }; activity: any[] };
const actionLabel: Record<string,string> = {
  'dataset.import':'Dataset importado', 'dataset.transform':'Dataset transformado', 'dataset.export':'Dataset exportado',
  'dashboard.create':'Dashboard criado', 'dashboard.update':'Dashboard atualizado', 'dashboard.delete':'Dashboard removido',
  'auth.login':'Login realizado', 'workspace.create':'Workspace criado', 'analysis.aggregate':'Análise executada'
};
export function OverviewPage() {
  const { workspace } = useApp();
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState('');
  useEffect(() => { if (workspace) api.get('/overview',{params:{workspaceId:workspace.id}}).then(r=>setData(r.data)).catch(e=>setError(e.message)); }, [workspace?.id]);
  const metrics = [
    { label:'Datasets disponíveis', value:number(data?.metrics.datasets), hint:'Fontes tabulares no workspace', icon:Database, accent:'blue' },
    { label:'Registros armazenados', value:number(data?.metrics.rows), hint:'Linhas importadas e disponíveis', icon:Table2, accent:'green' },
    { label:'Dashboards publicados', value:number(data?.metrics.dashboards), hint:'Painéis de análise salvos', icon:BarChart3, accent:'purple' }
  ];
  return <div className="stack-xl">
    <div className="welcome-banner"><div className="welcome-glow"/><div className="welcome-copy"><span className="eyebrow">DATA OPERATIONS CENTER <i className="tiny-spark">✦</i></span><h2>Seus dados, agora com <em>contexto.</em></h2><p>Centralize suas fontes, investigue padrões e mantenha suas análises rastreáveis.</p><div className="welcome-actions"><Link className="button primary" to="/datasets"><Plus size={16}/> Importar dados</Link><Link className="button ghost" to="/explore">Abrir laboratório <ArrowUpRight size={15}/></Link></div></div><div className="welcome-graphic"><div className="orbital orbital-a"/><div className="orbital orbital-b"/><div className="orbital-core"><BarChart3 size={31}/></div><span className="orbital-label label-a">RAW</span><span className="orbital-label label-b">ANALYTICS</span><span className="orbital-label label-c">INSIGHT</span></div><div className="banner-foot"><span><i className="status-dot"/> Pipeline pronto para receber dados</span><span>01 / OVERVIEW</span></div></div>
    <div className="metric-grid">{metrics.map(item=><article className="metric-card" key={item.label}><div className={`metric-icon ${item.accent}`}><item.icon size={18}/></div><span className="metric-label">{item.label}</span><strong>{item.value}</strong><small>{item.hint}</small><span className="metric-trend"><span className="status-dot"/> Atualizado agora</span></article>)}</div>
    {error && <div className="alert error">{error}</div>}
    <div className="overview-grid"><section className="panel quick-panel"><div className="panel-heading"><div><span className="eyebrow">COMECE POR AQUI</span><h3>Fluxo de trabalho</h3></div><span className="panel-kicker">CORE WORKFLOW</span></div><div className="workflow-list">
      <Link to="/datasets" className="workflow-item"><div className="workflow-icon"><UploadCloud size={18}/></div><div><b>1. Conecte seus dados</b><span>Importe arquivos CSV ou Excel e crie seu primeiro dataset.</span></div><ArrowUpRight size={16}/></Link>
      <Link to="/explore" className="workflow-item"><div className="workflow-icon mint"><Sparkles size={18}/></div><div><b>2. Explore os indicadores</b><span>Agrupe dimensões, compare métricas e encontre padrões.</span></div><ArrowUpRight size={16}/></Link>
      <Link to="/dashboards" className="workflow-item"><div className="workflow-icon violet"><BarChart3 size={18}/></div><div><b>3. Construa um dashboard</b><span>Organize suas análises em painéis reutilizáveis.</span></div><ArrowUpRight size={16}/></Link>
    </div></section><section className="panel activity-panel"><div className="panel-heading"><div><span className="eyebrow">TRILHA DE EVENTOS</span><h3>Atividade recente</h3></div><Link className="text-link" to="/audit">Ver auditoria <ArrowUpRight size={13}/></Link></div>{!data?.activity?.length ? <div className="empty-activity"><div className="empty-icon"><Activity size={20}/></div><b>Nenhuma atividade por enquanto</b><span>Quando você importar ou analisar dados, os eventos aparecerão aqui.</span></div> : <div className="activity-list">{data.activity.map(event=><div className="activity-item" key={event.id}><div className="activity-mark"><FileSpreadsheet size={15}/></div><div className="activity-description"><b>{actionLabel[event.action] ?? event.action}</b><span>{event.actor_name ?? 'Sistema'} · {event.entity_type}</span></div><time>{dateTime(event.created_at)}</time></div>)}</div>}</section></div>
    <div className="bottom-note"><div className="note-icon"><Sparkles size={16}/></div><span><b>O princípio do Atlas:</b> todo indicador deve ter uma origem, uma definição e um contexto verificável.</span><span className="note-version">DATA TRUST · 001</span></div>
  </div>;
}
