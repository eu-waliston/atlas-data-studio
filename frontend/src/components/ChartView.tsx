import { Bar, BarChart, CartesianGrid, Cell, Pie, PieChart, ResponsiveContainer, Tooltip, XAxis, YAxis, LineChart, Line, AreaChart, Area } from 'recharts';

type Props = { data: { label: string; value: number; records?: number }[]; type?: 'bar'|'line'|'area'|'pie'|'kpi'|'table'; compact?: boolean };
const chartTooltip = { background: '#121b2a', border: '1px solid #263449', borderRadius: 10, color: '#e9f1ff', fontSize: 12 };
export function ChartView({ data, type = 'bar', compact = false }: Props) {
  if (type === 'kpi') {
    const total = data.reduce((sum, item) => sum + item.value, 0);
    return <div className="chart-kpi"><strong>{new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 2 }).format(data[0]?.value ?? total)}</strong><span>Resultado agregado</span></div>;
  }
  if (type === 'table') return <div className="chart-table"><table><thead><tr><th>Dimensão</th><th>Valor</th><th>Registros</th></tr></thead><tbody>{data.map((item,i)=><tr key={`${item.label}-${i}`}><td>{item.label}</td><td>{item.value.toLocaleString('pt-BR',{maximumFractionDigits:2})}</td><td>{item.records ?? '—'}</td></tr>)}</tbody></table></div>;
  if (!data.length) return <div className="chart-empty">Sem resultados para os filtros selecionados.</div>;
  const height = compact ? 220 : 300;
  return <div className="chart-wrap" style={{ height }}>
    <ResponsiveContainer width="100%" height="100%">
      {type === 'pie' ? <PieChart><Tooltip contentStyle={chartTooltip}/><Pie data={data} dataKey="value" nameKey="label" innerRadius={compact?42:58} outerRadius={compact?76:100} paddingAngle={3}>{data.map((_,i)=><Cell key={i} fill={['#80a7ff','#71d8bc','#c39aff','#f7bb73','#f187ac','#75c5eb'][i%6]}/>)}</Pie></PieChart>
      : type === 'line' ? <LineChart data={data} margin={{top:10,right:12,left:-16,bottom:4}}><CartesianGrid stroke="#253247" strokeDasharray="3 5" vertical={false}/><XAxis dataKey="label" tick={{fill:'#7f91aa',fontSize:10}} axisLine={false} tickLine={false} interval="preserveStartEnd"/><YAxis tick={{fill:'#7f91aa',fontSize:10}} axisLine={false} tickLine={false}/><Tooltip contentStyle={chartTooltip}/><Line type="monotone" dataKey="value" stroke="#80a7ff" strokeWidth={2.5} dot={{r:3,fill:'#80a7ff'}} activeDot={{r:5}}/></LineChart>
      : type === 'area' ? <AreaChart data={data} margin={{top:10,right:12,left:-16,bottom:4}}><defs><linearGradient id="atlasArea" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor="#80a7ff" stopOpacity={0.35}/><stop offset="100%" stopColor="#80a7ff" stopOpacity={0}/></linearGradient></defs><CartesianGrid stroke="#253247" strokeDasharray="3 5" vertical={false}/><XAxis dataKey="label" tick={{fill:'#7f91aa',fontSize:10}} axisLine={false} tickLine={false} interval="preserveStartEnd"/><YAxis tick={{fill:'#7f91aa',fontSize:10}} axisLine={false} tickLine={false}/><Tooltip contentStyle={chartTooltip}/><Area type="monotone" dataKey="value" stroke="#80a7ff" fill="url(#atlasArea)" strokeWidth={2}/></AreaChart>
      : <BarChart data={data} margin={{top:10,right:12,left:-16,bottom:4}}><CartesianGrid stroke="#253247" strokeDasharray="3 5" vertical={false}/><XAxis dataKey="label" tick={{fill:'#7f91aa',fontSize:10}} axisLine={false} tickLine={false} interval="preserveStartEnd"/><YAxis tick={{fill:'#7f91aa',fontSize:10}} axisLine={false} tickLine={false}/><Tooltip contentStyle={chartTooltip}/><Bar dataKey="value" fill="#80a7ff" radius={[5,5,0,0]} maxBarSize={42}/></BarChart>}
    </ResponsiveContainer>
  </div>;
}
