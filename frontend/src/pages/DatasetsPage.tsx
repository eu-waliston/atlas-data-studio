import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { ArrowUpRight, Database, FileSpreadsheet, FileUp, Plus, Search, Trash2, UploadCloud } from 'lucide-react';
import { Link } from 'react-router-dom';
import { api, dateTime, number } from '../lib/api';
import { useApp } from '../App';

type Dataset = { id:string; name:string; original_filename:string; file_type:string; row_count:number; column_count:number; created_at:string; created_by_name:string };
export function DatasetsPage() {
  const { workspace } = useApp();
  const canDelete = workspace ? ['owner','admin'].includes(workspace.role) : false;
  const canImport = workspace ? ['owner','admin','analyst'].includes(workspace.role) : false;
  const inputRef = useRef<HTMLInputElement>(null);
  const [datasets,setDatasets] = useState<Dataset[]>([]);
  const [file,setFile] = useState<File|null>(null);
  const [name,setName] = useState('');
  const [search,setSearch] = useState('');
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const [success,setSuccess] = useState('');
  const [dragging,setDragging] = useState(false);
  const load = async () => { if (!workspace) return; const r=await api.get('/datasets',{params:{workspaceId:workspace.id}}); setDatasets(r.data.datasets); };
  useEffect(()=>{load().catch(e=>setError(e.message));},[workspace?.id]);
  const upload = async (event:FormEvent) => {
    event.preventDefault(); if(!file||!workspace) return; setBusy(true);setError('');setSuccess('');
    try { const body=new FormData();body.append('file',file);body.append('workspaceId',workspace.id);if(name.trim())body.append('name',name.trim()); await api.post('/datasets/upload',body,{headers:{'Content-Type':'multipart/form-data'}});setFile(null);setName('');if(inputRef.current)inputRef.current.value='';setSuccess('Dataset importado e perfilado com sucesso.');await load(); }
    catch(e){setError(e instanceof Error?e.message:'Falha ao importar arquivo.');}finally{setBusy(false);}
  };
  const remove = async (dataset:Dataset) => { if(!confirm(`Excluir o dataset “${dataset.name}” e todos os seus registros?`))return; try{await api.delete(`/datasets/${dataset.id}`);setDatasets(prev=>prev.filter(x=>x.id!==dataset.id));}catch(e){setError(e instanceof Error?e.message:'Falha ao excluir.');} };
  const visible = datasets.filter(d=>`${d.name} ${d.original_filename}`.toLowerCase().includes(search.toLowerCase()));
  return <div className="stack-lg">
    {canImport ? <section className="panel upload-panel"><div className="upload-intro"><div className="upload-symbol"><UploadCloud size={20}/></div><div><span className="eyebrow">DATA INGESTION</span><h3>Adicione uma nova fonte</h3><p>Importe dados tabulares para começar sua análise. O Atlas preserva a estrutura e cria um perfil inicial automaticamente.</p></div></div>
      <form className="upload-form" onSubmit={upload}><div className={`dropzone ${dragging?'dragging':''}`} onDragOver={e=>{e.preventDefault();setDragging(true);}} onDragLeave={()=>setDragging(false)} onDrop={e=>{e.preventDefault();setDragging(false);setFile(e.dataTransfer.files[0]??null);}} onClick={()=>inputRef.current?.click()}><input ref={inputRef} type="file" accept=".csv,.xlsx,.xls,.txt" hidden onChange={e=>setFile(e.target.files?.[0]??null)}/><div className="drop-icon"><FileUp size={20}/></div><div><b>{file?file.name:'Arraste seu arquivo até aqui'}</b><span>{file?`${(file.size/1024/1024).toFixed(2)} MB · pronto para importar`:'ou clique para selecionar do computador'}</span></div><span className="file-types">CSV · XLSX · XLS</span></div>
        <div className="upload-fields"><label>Nome do dataset <input value={name} onChange={e=>setName(e.target.value)} placeholder="Ex.: Vendas por região"/></label><button className="button primary" disabled={!file||busy}>{busy?'Importando…':<><Plus size={16}/> Importar dataset</>}</button></div></form><div className="upload-meta"><span><i className="status-dot"/> Perfilamento automático incluído</span><span>Limite: 20 MB · 50 mil linhas</span></div>
    </section> : <section className="panel upload-panel"><div className="upload-intro"><div className="upload-symbol"><Database size={20}/></div><div><span className="eyebrow">READ ONLY ACCESS</span><h3>Você tem acesso de visualização</h3><p>É possível consultar datasets e exportar resultados. Um analista ou administrador pode importar novas fontes.</p></div></div></section>}
    {(error||success)&&<div className={`alert ${error?'error':'success'}`}>{error||success}</div>}
    <section className="panel dataset-list-panel"><div className="panel-heading"><div><span className="eyebrow">DATA CATALOG</span><h3>Seus datasets <span className="count-pill">{datasets.length}</span></h3></div><div className="table-tools"><div className="search-field"><Search size={15}/><input value={search} onChange={e=>setSearch(e.target.value)} placeholder="Buscar dataset…"/></div></div></div>
      {!visible.length ? <div className="empty-state"><div className="empty-icon"><Database size={22}/></div><h3>{datasets.length?'Nenhum resultado encontrado':'Seu catálogo está vazio'}</h3><p>{datasets.length?'Tente outro termo de busca.':'Importe seu primeiro CSV ou Excel para iniciar a exploração.'}</p>{canImport && <button className="button secondary" onClick={()=>inputRef.current?.click()}><Plus size={15}/> Selecionar arquivo</button>}</div> : <div className="table-scroll"><table className="data-table"><thead><tr><th>DATASET</th><th>FORMATO</th><th>REGISTROS</th><th>COLUNAS</th><th>CRIADO EM</th><th></th></tr></thead><tbody>{visible.map(d=><tr key={d.id}><td><Link to={`/datasets/${d.id}`} className="dataset-name"><span className="file-icon"><FileSpreadsheet size={16}/></span><span><b>{d.name}</b><small>{d.original_filename}</small></span></Link></td><td><span className="format-tag">{d.file_type.toUpperCase()}</span></td><td className="mono">{number(d.row_count)}</td><td className="mono">{d.column_count}</td><td><span className="date-cell">{dateTime(d.created_at)}</span></td><td><div className="row-actions"><Link to={`/datasets/${d.id}`} className="icon-button" title="Abrir dataset"><ArrowUpRight size={16}/></Link>{canDelete && <button className="icon-button danger-hover" title="Excluir dataset" onClick={()=>remove(d)}><Trash2 size={15}/></button>}</div></td></tr>)}</tbody></table></div>}
    </section>
    <div className="bottom-note"><div className="note-icon"><Database size={16}/></div><span>Os arquivos importados são armazenados no workspace e associados ao seu histórico de auditoria.</span><span className="note-version">INGESTION · 002</span></div>
  </div>;
}
