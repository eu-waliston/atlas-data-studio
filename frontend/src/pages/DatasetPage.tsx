import { useEffect, useState } from 'react';
import { ArrowLeft, Check, ChevronLeft, ChevronRight, Columns3, Database, Download, FileSpreadsheet, Gauge, History, Pencil, RefreshCw, Scissors, Trash2, WandSparkles } from 'lucide-react';
import { Link, useParams } from 'react-router-dom';
import { api, dateTime, downloadBlob, number } from '../lib/api';
import { useApp } from '../App';

type Column = { key:string; label:string; type:string; nullable:boolean };
type Dataset = { id:string; name:string; original_filename:string; file_type:string; row_count:number; column_count:number; current_version:number; columns:Column[]; created_at:string };
type DatasetVersion = { version_number:number; parent_version:number|null; row_count:number; description:string; created_at:string; created_by:string };
type Profile = Column & { total:number; missing:number; distinct:number; completeness:number; statistics?:{min:number;max:number;mean:number;median:number;q1:number|null;q3:number|null;stddev:number|null;outliers:number;sum:number}|null; samples:string[] };
type AnalyticsJob = { id:string; status:'queued'|'processing'|'completed'|'failed'; job_type:'materialize'|'transform'|'export'|'benchmark'; error_message?:string|null; result?:Record<string,unknown>|null };
export function DatasetPage() {
  const { datasetId } = useParams();
  const { workspace } = useApp();
  const canTransform = workspace ? ['owner','admin','analyst'].includes(workspace.role) : false;
  const [dataset,setDataset]=useState<Dataset|null>(null);
  const [profile,setProfile]=useState<Profile[]>([]);const [profileSampled,setProfileSampled]=useState(false);
  const [rows,setRows]=useState<Record<string,unknown>[]>([]);
  const [versions,setVersions]=useState<DatasetVersion[]>([]);
  const [page,setPage]=useState(1);
  const [pages,setPages]=useState(1);
  const [tab,setTab]=useState<'preview'|'quality'>('preview');
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [notice,setNotice]=useState('');
  const [correlation,setCorrelation]=useState<{columns:string[];matrix:{column:string;values:(number|null)[]}[]}|null>(null);
  const [correlationBusy,setCorrelationBusy]=useState(false);
  const [activeJob,setActiveJob]=useState<AnalyticsJob|null>(null);
  const [benchmarkResult,setBenchmarkResult]=useState<Record<string,unknown>|null>(null);
  const canBenchmark = workspace ? ['owner','admin'].includes(workspace.role) : false;
  const load=async()=>{if(!datasetId)return;setBusy(true);setError('');try{const [detail,prof,rowData,versionData]=await Promise.all([api.get(`/datasets/${datasetId}`),api.get(`/datasets/${datasetId}/profile`),api.get(`/datasets/${datasetId}/rows`,{params:{page,pageSize:25}}),api.get(`/datasets/${datasetId}/versions`)]);setDataset(detail.data.dataset);setProfile(prof.data.profile);setProfileSampled(Boolean(prof.data.sampled));setRows(rowData.data.rows);setPages(rowData.data.pages);setVersions(versionData.data.versions);}catch(e){setError(e instanceof Error?e.message:'Falha ao carregar dataset.');}finally{setBusy(false);}};
  useEffect(()=>{load();},[datasetId,page]);
  useEffect(()=>{
    if(!activeJob?.id)return;
    let stopped=false;
    const poll=async()=>{
      try{
        const response=await api.get('/jobs/'+activeJob.id);
        const job=response.data.job as AnalyticsJob;
        if(stopped)return;
        if(job.status==='failed'){
          setError(job.error_message||'O processamento analítico falhou após as tentativas disponíveis.');
          setActiveJob(null);
          return;
        }
        if(job.status==='completed'){
          setActiveJob(null);
          if(job.job_type==='export'){
            const file=await api.get('/jobs/'+job.id+'/download',{responseType:'blob'});
            downloadBlob(file.data,`${dataset?.name??'dataset'}.csv`);
            setNotice('Exportação concluída e baixada.');
          }else if(job.job_type==='transform'){
            setNotice('Transformação assíncrona concluída. Uma nova versão foi criada.');
            await load();
          }else if(job.job_type==='benchmark'){
            setBenchmarkResult(job.result??null);
            setNotice('Benchmark concluído. Resultados disponíveis abaixo.');
          }else if(job.job_type==='materialize'){
            setNotice('Dataset materializado em Parquet e armazenado no object storage.');
          }
          return;
        }
        setActiveJob(job);
      }catch(e){if(!stopped)setError(e instanceof Error?e.message:'Falha ao acompanhar o processamento.');}
    };
    void poll();
    const timer=window.setInterval(()=>void poll(),1800);
    return()=>{stopped=true;window.clearInterval(timer);};
  },[activeJob?.id]);
  const transform=async(operations:unknown[])=>{if(!datasetId)return;setBusy(true);setNotice('');setError('');try{const response=await api.post(`/datasets/${datasetId}/jobs`,{type:'transform',operations});setActiveJob(response.data.job as AnalyticsJob);setNotice('Transformação adicionada à fila. A versão atual será preservada.');}catch(e){setError(e instanceof Error?e.message:'Falha ao enfileirar transformação.');}finally{setBusy(false);}};
  const rename=(column:Column)=>{const to=prompt(`Novo nome para “${column.label}”:`,column.label);if(to&&to.trim()&&to.trim()!==column.label)transform([{type:'rename',from:column.key,to:to.trim()}]);};
  const fill=(column:Column)=>{const value=prompt(`Preencher valores vazios de “${column.label}” com:`);if(value!==null)transform([{type:'fill',column:column.key,value}]);};
  const trim=(column:Column)=>transform([{type:'trim',column:column.key}]);
  const drop=(column:Column)=>{if(confirm(`Remover a coluna “${column.label}” definitivamente deste dataset?`))transform([{type:'drop',column:column.key}]);};
  const restoreVersion=async(version:number)=>{if(!datasetId||!confirm(`Restaurar a versão ${version}? A versão atual será preservada no histórico.`))return;setBusy(true);setError('');setNotice('');try{await api.post(`/datasets/${datasetId}/versions/${version}/restore`);setPage(1);setNotice(`Versão ${version} restaurada com sucesso.`);await load();}catch(e){setError(e instanceof Error?e.message:'Falha ao restaurar versão.');}finally{setBusy(false);}};
  const calculateCorrelation=async()=>{if(!datasetId)return;const numeric=dataset?.columns.filter(c=>c.type==='number').slice(0,8)??[];if(numeric.length<2){setError('São necessárias pelo menos duas colunas numéricas.');return;}setCorrelationBusy(true);setError('');try{const r=await api.post('/queries/correlation',{datasetId,columns:numeric.map(c=>c.key)});setCorrelation(r.data);}catch(e){setError(e instanceof Error?e.message:'Falha ao calcular correlação.');}finally{setCorrelationBusy(false);}};
  const exportCsv=async()=>{if(!datasetId)return;setError('');setNotice('');try{const response=await api.post(`/datasets/${datasetId}/jobs`,{type:'export',format:'csv'});setActiveJob(response.data.job as AnalyticsJob);setNotice('Exportação adicionada à fila analítica.');}catch(e){setError(e instanceof Error?e.message:'Falha ao enfileirar exportação.');}};
  const runBenchmark=async()=>{if(!workspace)return;setError('');setNotice('');setBenchmarkResult(null);try{const response=await api.post('/benchmarks',{workspaceId:workspace.id});setActiveJob(response.data.job as AnalyticsJob);setNotice('Benchmark sintético adicionado à fila. Ele mede 100 mil, 500 mil, 1 milhão e 2 milhões de linhas.');}catch(e){setError(e instanceof Error?e.message:'Falha ao iniciar benchmark.');}};
  if(error&&!dataset)return <div className="alert error">{error}</div>;
  if(!dataset)return <div className="loading-inline"><span className="spinner"/> Carregando dataset…</div>;
  return <div className="stack-lg">
    <div className="detail-back-row"><Link to="/datasets" className="back-link"><ArrowLeft size={15}/> Voltar aos datasets</Link><div className="detail-actions"><button className="button secondary" onClick={exportCsv} disabled={busy||Boolean(activeJob)}><Download size={15}/> Exportar CSV</button>{canBenchmark&&<button className="button ghost" onClick={runBenchmark} disabled={busy||Boolean(activeJob)}><Gauge size={15}/> Benchmark</button>}<button className="button ghost" onClick={load} disabled={busy}><RefreshCw size={15}/> Atualizar</button></div></div>
    <section className="dataset-hero panel"><div className="dataset-hero-icon"><FileSpreadsheet size={23}/></div><div className="dataset-hero-info"><span className="eyebrow">DATA ASSET / {dataset.file_type.toUpperCase()}</span><h2>{dataset.name}</h2><p>{dataset.original_filename} <span>·</span> {new Date(dataset.created_at).toLocaleString('pt-BR')}</p></div><div className="dataset-hero-stats"><div><b>v{dataset.current_version}</b><span>VERSÃO ATUAL</span></div><div><b>{number(dataset.row_count)}</b><span>REGISTROS</span></div><div><b>{dataset.column_count}</b><span>COLUNAS</span></div></div></section>
    {(error||notice)&&<div className={`alert ${error?'error':'success'}`}>{error||notice}</div>}
    {activeJob&&<div className="alert success"><b>{activeJob.job_type==='export'?'Exportação':activeJob.job_type==='transform'?'Transformação':activeJob.job_type==='benchmark'?'Benchmark':'Materialização'} {activeJob.status==='queued'?'na fila':'em processamento'}</b><div>Job {activeJob.id} · {activeJob.status}</div></div>}
    {benchmarkResult&&<section className="panel"><div className="panel-heading"><div><span className="eyebrow">PERFORMANCE LAB</span><h3>Resultado do benchmark</h3></div></div><pre style={{whiteSpace:'pre-wrap',overflowX:'auto',fontSize:12}}>{JSON.stringify(benchmarkResult,null,2)}</pre></section>}
    <section className="panel version-history-panel"><div className="panel-heading"><div><span className="eyebrow">DATASET GOVERNANCE</span><h3><History size={17}/> Histórico de versões</h3></div><span className="count-pill">{versions.length} versão(ões)</span></div><div className="version-list">{versions.map(version=><div className={`version-row ${version.version_number===dataset.current_version?'current':''}`} key={version.version_number}><div className="version-marker">v{version.version_number}</div><div className="version-description"><b>{version.description}</b><small>{dateTime(version.created_at)} · {number(version.row_count)} registros {version.parent_version?`· derivada de v${version.parent_version}`:'· importação original'}</small></div>{version.version_number===dataset.current_version?<span className="current-tag">ATUAL</span>:canTransform?<button className="button ghost small-button" disabled={busy} onClick={()=>restoreVersion(version.version_number)}>Restaurar</button>:<span className="muted-tag">Histórico</span>}</div>)}</div></section>
    <div className="metric-grid compact-metrics"><article className="metric-card"><div className="metric-icon blue"><Database size={17}/></div><span className="metric-label">Total de linhas</span><strong>{number(dataset.row_count)}</strong><small>Registros no conjunto</small></article><article className="metric-card"><div className="metric-icon purple"><Columns3 size={17}/></div><span className="metric-label">Campos identificados</span><strong>{dataset.column_count}</strong><small>Colunas disponíveis</small></article><article className="metric-card"><div className="metric-icon green"><WandSparkles size={17}/></div><span className="metric-label">Completude média</span><strong>{profile.length?`${(profile.reduce((a,b)=>a+b.completeness,0)/profile.length).toFixed(1)}%`:'—'}</strong><small>Presença de valores</small></article></div>
    <section className="panel data-explorer-panel"><div className="panel-heading"><div><span className="eyebrow">DATA INSPECTOR</span><h3>Explorador do dataset</h3></div><div className="segmented-tabs"><button className={tab==='preview'?'active':''} onClick={()=>setTab('preview')}>Prévia dos dados</button><button className={tab==='quality'?'active':''} onClick={()=>setTab('quality')}>Qualidade e perfil</button></div></div>
      {tab==='preview'? <><div className="table-scroll"><table className="data-table preview-table"><thead><tr>{dataset.columns.map(c=><th key={c.key}><span>{c.label}</span><small>{c.type}</small></th>)}</tr></thead><tbody>{rows.map((row,i)=><tr key={i}>{dataset.columns.map(c=><td key={c.key}>{row[c.key]===null||row[c.key]===undefined?<span className="null-value">NULL</span>:String(row[c.key])}</td>)}</tr>)}</tbody></table></div><div className="pagination"><span>Mostrando {rows.length?((page-1)*25+1):0}–{Math.min(page*25,dataset.row_count)} de {number(dataset.row_count)} registros</span><div><button className="icon-button" disabled={page<=1} onClick={()=>setPage(p=>p-1)}><ChevronLeft size={16}/></button><span className="page-current">{page} / {pages}</span><button className="icon-button" disabled={page>=pages} onClick={()=>setPage(p=>p+1)}><ChevronRight size={16}/></button></div></div></>:
      <>{profileSampled&&<p className="bottom-note">Perfil calculado sobre as primeiras 50 mil linhas, não sobre o dataset completo.</p>}<div className="quality-grid">{profile.map(column=><article className="quality-card" key={column.key}><div className="quality-head"><div><b>{column.label}</b><span className="column-type">{column.type}</span></div><div className="quality-score">{column.completeness.toFixed(1)}%</div></div><div className="quality-bar"><span style={{width:`${column.completeness}%`}}/></div><div className="quality-stats"><div><span>Vazios</span><b>{number(column.missing)}</b></div><div><span>Únicos</span><b>{number(column.distinct)}</b></div>{column.statistics&&<><div><span>Mínimo</span><b>{number(column.statistics.min)}</b></div><div><span>Máximo</span><b>{number(column.statistics.max)}</b></div><div><span>Média</span><b>{number(column.statistics.mean)}</b></div><div><span>Desvio padrão</span><b>{number(column.statistics.stddev)}</b></div><div><span>Outliers</span><b>{number(column.statistics.outliers)}</b></div></>}</div><div className="sample-values"><span>AMOSTRAS</span>{column.samples.map((sample,i)=><code key={i}>{sample}</code>)}</div>{canTransform && <div className="column-actions"><button onClick={()=>rename(column)} title="Renomear"><Pencil size={13}/> Renomear</button>{column.type==='text'&&<button onClick={()=>trim(column)} title="Remover espaços"><Scissors size={13}/> Aparar</button>}<button onClick={()=>fill(column)} title="Preencher vazios"><Check size={13}/> Preencher</button><button className="danger-text" onClick={()=>drop(column)} title="Remover coluna"><Trash2 size={13}/> Remover</button></div>}</article>)}</div></>}
      {tab==='quality' && <section className="correlation-panel"><div className="correlation-heading"><div><span className="eyebrow">STATISTICAL ANALYSIS</span><h3>Matriz de correlação</h3><p>Correlação de Pearson entre as colunas numéricas, considerando os registros disponíveis.</p></div><button className="button secondary" onClick={calculateCorrelation} disabled={correlationBusy}>{correlationBusy?<span className="spinner small"/>:<WandSparkles size={14}/>} Calcular correlação</button></div>{correlation && <div className="table-scroll correlation-scroll"><table className="data-table correlation-table"><thead><tr><th>VARIÁVEL</th>{correlation.columns.map(key=><th key={key}>{dataset.columns.find(c=>c.key===key)?.label??key}</th>)}</tr></thead><tbody>{correlation.matrix.map(row=><tr key={row.column}><td><b>{dataset.columns.find(c=>c.key===row.column)?.label??row.column}</b></td>{row.values.map((value,i)=><td key={i}><span className={`correlation-value ${value===null?'na':value>=0.7?'positive':value<=-0.7?'negative':''}`}>{value===null?'—':value.toFixed(2)}</span></td>)}</tr>)}</tbody></table></div>}</section>}
    </section>
    <div className="bottom-note"><div className="note-icon"><WandSparkles size={16}/></div><span>Cada transformação cria uma revisão imutável. A versão original e as alterações anteriores podem ser recuperadas no histórico.</span><span className="note-version">DATA QUALITY · 003</span></div>
  </div>;
}
