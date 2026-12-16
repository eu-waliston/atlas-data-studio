import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { ArrowUpRight, Database, FileSpreadsheet, FileUp, Plus, Search, Trash2, UploadCloud } from 'lucide-react';
import { Link } from 'react-router-dom';
import { api, dateTime, number } from '../lib/api';
import { useApp } from '../App';

type Dataset = {
  id: string;
  name: string;
  original_filename: string;
  file_type: string;
  row_count: number;
  column_count: number;
  created_at: string;
  created_by_name: string;
};

type ImportJob = {
  id: string;
  status: 'queued' | 'processing' | 'completed' | 'failed';
  original_filename: string;
  processed_rows: number | string;
  total_rows: number | string;
  error_message?: string | null;
};

export function DatasetsPage() {
  const { workspace } = useApp();
  const canDelete = workspace ? ['owner', 'admin'].includes(workspace.role) : false;
  const canImport = workspace ? ['owner', 'admin', 'analyst'].includes(workspace.role) : false;
  const inputRef = useRef<HTMLInputElement>(null);
  const [datasets, setDatasets] = useState<Dataset[]>([]);
  const [file, setFile] = useState<File | null>(null);
  const [name, setName] = useState('');
  const [search, setSearch] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [dragging, setDragging] = useState(false);
  const [activeJob, setActiveJob] = useState<ImportJob | null>(null);

  const load = async () => {
    if (!workspace) return;
    const response = await api.get('/datasets', { params: { workspaceId: workspace.id } });
    setDatasets(response.data.datasets);
  };

  useEffect(() => {
    load().catch((cause) => setError(cause instanceof Error ? cause.message : 'Falha ao carregar datasets.'));
  }, [workspace?.id]);

  useEffect(() => {
    if (!activeJob?.id) return;
    let stopped = false;

    const poll = async () => {
      try {
        const response = await api.get('/ingestion/jobs/' + activeJob.id);
        const job = response.data.job as ImportJob;
        if (stopped) return;
        setActiveJob(job);

        if (job.status === 'completed') {
          setActiveJob(null);
          setSuccess('Importação concluída: ' + number(job.total_rows) + ' linhas processadas.');
          await load();
        } else if (job.status === 'failed') {
          setActiveJob(null);
          setError(job.error_message || 'Não foi possível processar o arquivo CSV.');
        }
      } catch (cause) {
        if (!stopped) setError(cause instanceof Error ? cause.message : 'Falha ao consultar a importação.');
      }
    };

    void poll();
    const timer = window.setInterval(() => void poll(), 1800);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [activeJob?.id, workspace?.id]);

  const upload = async (event: FormEvent) => {
    event.preventDefault();
    if (!file || !workspace) return;
    setBusy(true);
    setError('');
    setSuccess('');

    try {
      const body = new FormData();
      body.append('workspaceId', workspace.id);
      if (name.trim()) body.append('name', name.trim());
      body.append('file', file);

      const isCsv = file.name.toLowerCase().endsWith('.csv') || file.name.toLowerCase().endsWith('.txt');
      if (isCsv) {
        const response = await api.post('/ingestion/jobs', body, { timeout: 15 * 60 * 1000 });
        setActiveJob(response.data.job as ImportJob);
        setSuccess('Arquivo recebido. O processamento continuará em segundo plano.');
      } else {
        await api.post('/datasets/upload', body, { timeout: 15 * 60 * 1000 });
        setSuccess('Planilha importada e perfilada com sucesso.');
        await load();
      }

      setFile(null);
      setName('');
      if (inputRef.current) inputRef.current.value = '';
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Falha ao importar arquivo.');
    } finally {
      setBusy(false);
    }
  };

  const remove = async (dataset: Dataset) => {
    if (!confirm('Excluir o dataset "' + dataset.name + '" e todos os seus registros?')) return;
    try {
      await api.delete('/datasets/' + dataset.id);
      setDatasets((previous) => previous.filter((item) => item.id !== dataset.id));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Falha ao excluir dataset.');
    }
  };

  const visible = datasets.filter((dataset) =>
    (dataset.name + ' ' + dataset.original_filename).toLowerCase().includes(search.toLowerCase())
  );
  const processedRows = Number(activeJob?.processed_rows ?? 0);
  const totalRows = Number(activeJob?.total_rows ?? 0);
  const progress = totalRows > 0 ? Math.min(100, Math.round((processedRows / totalRows) * 100)) : 0;

  return <div className="stack-lg">
    {canImport ? (
      <section className="panel upload-panel">
        <div className="upload-intro">
          <div className="upload-symbol"><UploadCloud size={20} /></div>
          <div>
            <span className="eyebrow">DATA INGESTION</span>
            <h3>Adicione uma nova fonte</h3>
            <p>CSV e TXT são processados em segundo plano por um worker. Planilhas Excel seguem pelo fluxo de importação atual.</p>
          </div>
        </div>
        <form className="upload-form" onSubmit={upload}>
          <div
            className={'dropzone ' + (dragging ? 'dragging' : '')}
            onDragOver={(event) => { event.preventDefault(); setDragging(true); }}
            onDragLeave={() => setDragging(false)}
            onDrop={(event) => {
              event.preventDefault();
              setDragging(false);
              setFile(event.dataTransfer.files[0] ?? null);
            }}
            onClick={() => inputRef.current?.click()}
          >
            <input
              ref={inputRef}
              type="file"
              accept=".csv,.xlsx,.xls,.txt"
              hidden
              onChange={(event) => setFile(event.target.files?.[0] ?? null)}
            />
            <div className="drop-icon"><FileUp size={20} /></div>
            <div>
              <b>{file ? file.name : 'Arraste seu arquivo até aqui'}</b>
              <span>{file ? (file.size / 1024 / 1024).toFixed(2) + ' MB · pronto para importar' : 'ou clique para selecionar do computador'}</span>
            </div>
            <span className="file-types">CSV · TXT · XLSX · XLS</span>
          </div>
          <div className="upload-fields">
            <label>Nome do dataset <input value={name} onChange={(event) => setName(event.target.value)} placeholder="Ex.: Vendas por região" /></label>
            <button className="button primary" disabled={!file || busy || Boolean(activeJob)}>
              {busy ? 'Enviando…' : <><Plus size={16} /> Importar dataset</>}
            </button>
          </div>
        </form>
        <div className="upload-meta">
          <span><i className="status-dot" /> Perfilamento inicial incluído</span>
          <span>CSV/TXT: até 512 MB e 2 milhões de linhas · Excel: até 20 MB e 50 mil linhas</span>
        </div>
        {activeJob && (
          <div className="alert success" style={{ marginTop: 16 }}>
            <div><b>{activeJob.status === 'queued' ? 'Importação na fila' : 'Processando arquivo'}</b></div>
            <div>{activeJob.original_filename} · {number(processedRows)} linhas processadas{totalRows > 0 ? ' de ' + number(totalRows) : ''}</div>
            <div style={{ height: 7, borderRadius: 99, background: 'rgba(120,130,150,.2)', overflow: 'hidden', marginTop: 10 }}>
              <div style={{ height: '100%', width: progress + '%', borderRadius: 99, background: 'var(--accent, #7c6cf2)', transition: 'width .25s ease' }} />
            </div>
          </div>
        )}
      </section>
    ) : (
      <section className="panel upload-panel">
        <div className="upload-intro">
          <div className="upload-symbol"><Database size={20} /></div>
          <div>
            <span className="eyebrow">READ ONLY ACCESS</span>
            <h3>Você tem acesso de visualização</h3>
            <p>É possível consultar datasets e exportar resultados. Um analista ou administrador pode importar novas fontes.</p>
          </div>
        </div>
      </section>
    )}

    {(error || success) && <div className={'alert ' + (error ? 'error' : 'success')}>{error || success}</div>}

    <section className="panel dataset-list-panel">
      <div className="panel-heading">
        <div>
          <span className="eyebrow">DATA CATALOG</span>
          <h3>Seus datasets <span className="count-pill">{datasets.length}</span></h3>
        </div>
        <div className="table-tools">
          <div className="search-field"><Search size={15} /><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Buscar dataset…" /></div>
        </div>
      </div>
      {!visible.length ? (
        <div className="empty-state">
          <div className="empty-icon"><Database size={22} /></div>
          <h3>{datasets.length ? 'Nenhum resultado encontrado' : 'Seu catálogo está vazio'}</h3>
          <p>{datasets.length ? 'Tente outro termo de busca.' : 'Importe seu primeiro CSV ou Excel para iniciar a exploração.'}</p>
          {canImport && <button className="button secondary" onClick={() => inputRef.current?.click()}><Plus size={15} /> Selecionar arquivo</button>}
        </div>
      ) : (
        <div className="table-scroll">
          <table className="data-table">
            <thead><tr><th>DATASET</th><th>FORMATO</th><th>REGISTROS</th><th>COLUNAS</th><th>CRIADO EM</th><th /></tr></thead>
            <tbody>
              {visible.map((dataset) => (
                <tr key={dataset.id}>
                  <td>
                    <Link to={'/datasets/' + dataset.id} className="dataset-name">
                      <span className="file-icon"><FileSpreadsheet size={16} /></span>
                      <span><b>{dataset.name}</b><small>{dataset.original_filename}</small></span>
                    </Link>
                  </td>
                  <td><span className="format-tag">{dataset.file_type.toUpperCase()}</span></td>
                  <td className="mono">{number(dataset.row_count)}</td>
                  <td className="mono">{dataset.column_count}</td>
                  <td><span className="date-cell">{dateTime(dataset.created_at)}</span></td>
                  <td>
                    <div className="row-actions">
                      <Link to={'/datasets/' + dataset.id} className="icon-button" title="Abrir dataset"><ArrowUpRight size={16} /></Link>
                      {canDelete && <button className="icon-button danger-hover" title="Excluir dataset" onClick={() => remove(dataset)}><Trash2 size={15} /></button>}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
    <div className="bottom-note">
      <div className="note-icon"><Database size={16} /></div>
      <span>CSV/TXT usa fila persistente e worker separado; o arquivo temporário é removido após o processamento.</span>
      <span className="note-version">INGESTION · 003</span>
    </div>
  </div>;
}