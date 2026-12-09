'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Loader2, RefreshCw, TrendingUp, TrendingDown, Wallet, Receipt } from 'lucide-react';
import { Bar, BarChart, CartesianGrid, Cell, LabelList, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';

// Acompanhamento de resultado ano a ano: lucro liquido da DRE (em cima) e
// resultado operacional do DFC (embaixo), acumulado no ano, comparando os anos.

const ANOS = [2022, 2023, 2024, 2025, 2026];
const NOMES_MES = ['Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez'];
const COR_ANO: Record<number, string> = { 2022: '#9ca3af', 2023: '#6b7280', 2024: '#374151', 2025: '#1d4ed8', 2026: '#b3838c' };

interface DadosAno {
  ano: number;
  mesesFechados: number;
  dre: { receitaLiquida: number[]; lucroLiquido: number[] };
  dfc: { receita: number[]; resultadoOperacional: number[] };
}

type Periodo = 'mesmo' | 'completo';

const soma = (v: number[], ate: number) => v.slice(0, ate).reduce((a, b) => a + b, 0);

function fmtBRL0(v: number): string {
  const sinal = v < 0 ? '-' : '';
  return `${sinal}R$ ${Math.abs(v).toLocaleString('pt-BR', { maximumFractionDigits: 0 })}`;
}
function fmtMi(v: number): string {
  const sinal = v < 0 ? '-' : '';
  const abs = Math.abs(v);
  if (abs >= 1_000_000) return `${sinal}R$ ${(abs / 1_000_000).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} mi`;
  return `${sinal}R$ ${(abs / 1_000).toLocaleString('pt-BR', { maximumFractionDigits: 0 })} mil`;
}
const fmtPct = (v: number) => `${v.toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%`;

interface LinhaCard {
  ano: number;
  resultado: number;
  receita: number;
  margem: number | null;
  melhor: { mes: number; valor: number } | null;
  pior: { mes: number; valor: number } | null;
  variacaoPct: number | null;
  variacaoAbs: number | null;
}

function calcularCards(dados: Record<number, DadosAno>, chave: 'dre' | 'dfc', ate: (d: DadosAno) => number): LinhaCard[] {
  const out: LinhaCard[] = [];
  let anterior: number | null = null;
  for (const ano of ANOS) {
    const d = dados[ano];
    if (!d) { out.push({ ano, resultado: NaN, receita: NaN, margem: null, melhor: null, pior: null, variacaoPct: null, variacaoAbs: null }); anterior = null; continue; }
    const n = ate(d);
    const serie = chave === 'dre' ? d.dre.lucroLiquido : d.dfc.resultadoOperacional;
    const rec = chave === 'dre' ? d.dre.receitaLiquida : d.dfc.receita;
    const resultado = soma(serie, n);
    const receita = soma(rec, n);
    const meses = serie.slice(0, n).map((valor, mes) => ({ mes, valor }));
    const melhor = meses.length ? meses.reduce((a, b) => (b.valor > a.valor ? b : a)) : null;
    const pior = meses.length ? meses.reduce((a, b) => (b.valor < a.valor ? b : a)) : null;
    out.push({
      ano, resultado, receita,
      margem: receita !== 0 ? (resultado / receita) * 100 : null,
      melhor, pior,
      variacaoPct: anterior !== null && anterior !== 0 ? ((resultado - anterior) / Math.abs(anterior)) * 100 : null,
      variacaoAbs: anterior !== null ? resultado - anterior : null,
    });
    anterior = resultado;
  }
  return out;
}

function CardAno({ c, carregando, erro, rotulo, aberto }: { c: LinhaCard; carregando: boolean; erro: boolean; rotulo: string; aberto: boolean }) {
  const ok = !Number.isNaN(c.resultado);
  const positivo = c.resultado >= 0;
  return (
    <div className="bg-white border border-gray-200 rounded-lg px-4 py-4 flex flex-col gap-2 min-w-0" style={{ borderTop: `3px solid ${COR_ANO[c.ano]}` }}>
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-lg font-bold text-[#1d1d1d]">{c.ano}</span>
        {aberto && <span className="text-xs text-[#4b5563]">mês em aberto incluído</span>}
      </div>
      <p className="text-xs font-semibold text-[#4b5563] uppercase tracking-wide">{rotulo}</p>
      {carregando && !ok ? (
        <div className="flex items-center gap-2 text-sm text-[#4b5563] py-6"><Loader2 className="w-4 h-4 animate-spin" /> Carregando…</div>
      ) : erro || !ok ? (
        <p className="text-sm text-[#b91c1c] py-6">Não foi possível carregar</p>
      ) : (
        <>
          <p className={`text-3xl font-bold tabular-nums leading-tight ${positivo ? 'text-[#15803d]' : 'text-[#b91c1c]'}`} title={fmtBRL0(c.resultado)}>{fmtMi(c.resultado)}</p>
          <p className="text-sm font-semibold text-[#1d1d1d] tabular-nums">
            {c.margem === null ? '-' : fmtPct(c.margem)} <span className="font-normal text-[#4b5563]">de lucro sobre a receita</span>
          </p>
          {c.variacaoPct !== null && c.variacaoAbs !== null ? (
            <p className={`flex items-center gap-1 text-sm font-semibold tabular-nums ${c.variacaoAbs >= 0 ? 'text-[#15803d]' : 'text-[#b91c1c]'}`}>
              {c.variacaoAbs >= 0 ? <TrendingUp className="w-4 h-4" /> : <TrendingDown className="w-4 h-4" />}
              {c.variacaoAbs >= 0 ? '+' : ''}{fmtPct(c.variacaoPct)} <span className="font-normal text-[#4b5563]">vs {c.ano - 1} ({c.variacaoAbs >= 0 ? '+' : '-'}{fmtMi(Math.abs(c.variacaoAbs))})</span>
            </p>
          ) : (
            <p className="text-sm text-[#4b5563]">Primeiro ano da comparação</p>
          )}
          <dl className="mt-1 pt-2 border-t border-gray-200 space-y-1 text-sm">
            <div className="flex justify-between gap-2"><dt className="text-[#4b5563]">Receita</dt><dd className="tabular-nums font-medium text-[#1d1d1d]" title={fmtBRL0(c.receita)}>{fmtMi(c.receita)}</dd></div>
            <div className="flex justify-between gap-2"><dt className="text-[#4b5563]">Melhor mês</dt><dd className="tabular-nums font-medium text-[#1d1d1d]">{c.melhor ? `${NOMES_MES[c.melhor.mes]} · ${fmtMi(c.melhor.valor)}` : '-'}</dd></div>
            <div className="flex justify-between gap-2"><dt className="text-[#4b5563]">Pior mês</dt><dd className="tabular-nums font-medium text-[#1d1d1d]">{c.pior ? `${NOMES_MES[c.pior.mes]} · ${fmtMi(c.pior.valor)}` : '-'}</dd></div>
          </dl>
        </>
      )}
    </div>
  );
}

function GraficoAcumulado({ dados, chave, ate }: { dados: Record<number, DadosAno>; chave: 'dre' | 'dfc'; ate: (d: DadosAno) => number }) {
  const linhas = useMemo(() => {
    return NOMES_MES.map((nome, i) => {
      const linha: Record<string, number | string | null> = { mes: nome };
      for (const ano of ANOS) {
        const d = dados[ano];
        if (!d) { linha[String(ano)] = null; continue; }
        const n = ate(d);
        if (i >= n) { linha[String(ano)] = null; continue; }
        const serie = chave === 'dre' ? d.dre.lucroLiquido : d.dfc.resultadoOperacional;
        linha[String(ano)] = soma(serie, i + 1);
      }
      return linha;
    });
  }, [dados, chave, ate]);
  return (
    <div className="bg-white border border-gray-200 rounded-lg p-4">
      <p className="text-sm font-semibold text-[#1d1d1d] mb-2">Acumulado mês a mês</p>
      <div style={{ width: '100%', height: 280 }}>
        <ResponsiveContainer>
          <LineChart data={linhas} margin={{ top: 8, right: 16, left: 8, bottom: 0 }}>
            <CartesianGrid stroke="#e5e7eb" strokeDasharray="3 3" />
            <XAxis dataKey="mes" tick={{ fill: '#4b5563', fontSize: 12 }} />
            <YAxis tick={{ fill: '#4b5563', fontSize: 12 }} tickFormatter={(v) => `${(Number(v) / 1_000_000).toLocaleString('pt-BR', { maximumFractionDigits: 0 })} mi`} width={60} />
            <Tooltip formatter={(v) => fmtBRL0(Number(v))} />
            <Legend />
            {ANOS.map((ano) => (
              <Line key={ano} type="monotone" dataKey={String(ano)} stroke={COR_ANO[ano]} strokeWidth={ano === 2026 ? 3 : 2} dot={false} connectNulls={false} />
            ))}
          </LineChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}


const corDelta = (v: number) => (v > 0 ? 'text-[#15803d]' : v < 0 ? 'text-[#b91c1c]' : 'text-[#4b5563]');
const sinalMi = (v: number) => `${v > 0 ? '+' : v < 0 ? '-' : ''}${fmtMi(Math.abs(v))}`;

function ComparativoAnos({ cards, dados, chave, ate }: { cards: LinhaCard[]; dados: Record<number, DadosAno>; chave: 'dre' | 'dfc'; ate: (d: DadosAno) => number }) {
  const ok = cards.filter((c) => !Number.isNaN(c.resultado));
  const barras = ok.map((c) => ({ ano: String(c.ano), valor: c.resultado, cor: COR_ANO[c.ano] }));
  const nMeses = Math.max(0, ...ANOS.map((a) => (dados[a] ? ate(dados[a]) : 0)));
  const mensal = (ano: number, i: number): number | null => {
    const d = dados[ano];
    if (!d || i >= ate(d)) return null;
    return (chave === 'dre' ? d.dre.lucroLiquido : d.dfc.resultadoOperacional)[i];
  };
  const ult = ANOS[ANOS.length - 1];
  const th = 'px-3 py-2 text-right text-xs font-bold uppercase tracking-wide text-[#4b5563] bg-gray-50 border-b border-gray-200';
  const td = 'px-3 py-1.5 text-right text-[13px] font-medium tabular-nums';
  return (
    <div className="grid grid-cols-1 xl:grid-cols-[minmax(280px,1fr)_minmax(0,2fr)] gap-3">
      <div className="bg-white border border-gray-200 rounded-lg p-4">
        <p className="text-sm font-semibold text-[#1d1d1d] mb-2">Resultado acumulado por ano</p>
        <div style={{ width: '100%', height: 260 }}>
          <ResponsiveContainer>
            <BarChart data={barras} margin={{ top: 22, right: 8, left: 8, bottom: 0 }}>
              <CartesianGrid stroke="#e5e7eb" strokeDasharray="3 3" vertical={false} />
              <XAxis dataKey="ano" tick={{ fill: '#4b5563', fontSize: 12 }} />
              <YAxis hide />
              <Tooltip formatter={(v) => fmtBRL0(Number(v))} />
              <Bar dataKey="valor" radius={[4, 4, 0, 0]}>
                {barras.map((b) => <Cell key={b.ano} fill={b.cor} />)}
                <LabelList dataKey="valor" position="top" formatter={(v) => fmtMi(Number(v))} style={{ fill: '#1d1d1d', fontSize: 12, fontWeight: 600 }} />
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </div>
      </div>
      <div className="bg-white border border-gray-200 rounded-lg overflow-x-auto">
        <p className="text-sm font-semibold text-[#1d1d1d] px-4 pt-3 pb-2">Mês a mês — {ult} contra {ult - 1}</p>
        <table className="w-full min-w-[640px] border-collapse">
          <thead>
            <tr>
              <th className={`${th} text-left`}>Mês</th>
              {ANOS.map((a) => <th key={a} className={th}>{a}</th>)}
              <th className={th}>{ult} − {ult - 1}</th>
            </tr>
          </thead>
          <tbody>
            {Array.from({ length: nMeses }, (_, i) => {
              const a = mensal(ult, i), b = mensal(ult - 1, i);
              const delta = a !== null && b !== null ? a - b : null;
              return (
                <tr key={i} className="border-b border-gray-100 hover:bg-[#f5ecef]">
                  <td className="px-3 py-1.5 text-left text-[13px] font-semibold text-[#1d1d1d]">{NOMES_MES[i]}</td>
                  {ANOS.map((ano) => {
                    const v = mensal(ano, i);
                    return <td key={ano} className={`${td} ${v === null ? 'text-[#4b5563]' : v < 0 ? 'text-[#b91c1c]' : 'text-[#1d1d1d]'}`}>{v === null ? '-' : fmtBRL0(v)}</td>;
                  })}
                  <td className={`${td} ${delta === null ? 'text-[#4b5563]' : corDelta(delta)}`}>{delta === null ? '-' : `${delta > 0 ? '+' : ''}${fmtBRL0(delta)}`}</td>
                </tr>
              );
            })}
          </tbody>
          <tfoot>
            <tr className="bg-gray-50 border-t-2 border-gray-300 font-bold">
              <td className="px-3 py-2 text-left text-[13px] text-[#1d1d1d]">Acumulado</td>
              {ANOS.map((ano) => {
                const c = cards.find((x) => x.ano === ano);
                return <td key={ano} className={`${td} font-bold ${c && c.resultado < 0 ? 'text-[#b91c1c]' : 'text-[#1d1d1d]'}`}>{c && !Number.isNaN(c.resultado) ? fmtBRL0(c.resultado) : '-'}</td>;
              })}
              {(() => {
                const a = cards.find((x) => x.ano === ult), b = cards.find((x) => x.ano === ult - 1);
                const d = a && b && !Number.isNaN(a.resultado) && !Number.isNaN(b.resultado) ? a.resultado - b.resultado : null;
                return <td className={`${td} font-bold ${d === null ? 'text-[#4b5563]' : corDelta(d)}`}>{d === null ? '-' : `${d > 0 ? '+' : ''}${fmtBRL0(d)}`}</td>;
              })()}
            </tr>
            <tr className="bg-gray-50">
              <td className="px-3 py-1.5 text-left text-[13px] text-[#4b5563]">Receita acumulada</td>
              {ANOS.map((ano) => {
                const c = cards.find((x) => x.ano === ano);
                return <td key={ano} className={`${td} text-[#1d1d1d]`}>{c && !Number.isNaN(c.receita) ? fmtBRL0(c.receita) : '-'}</td>;
              })}
              <td />
            </tr>
            <tr className="bg-gray-50">
              <td className="px-3 py-1.5 text-left text-[13px] font-bold text-[#1d1d1d]">% de lucro acumulado</td>
              {ANOS.map((ano) => {
                const c = cards.find((x) => x.ano === ano);
                return <td key={ano} className={`${td} font-bold ${c && c.margem !== null && c.margem < 0 ? 'text-[#b91c1c]' : 'text-[#1d1d1d]'}`}>{c && c.margem !== null ? fmtPct(c.margem) : '-'}</td>;
              })}
              {(() => {
                const a = cards.find((x) => x.ano === ult), b = cards.find((x) => x.ano === ult - 1);
                const d = a?.margem != null && b?.margem != null ? a.margem - b.margem : null;
                return <td className={`${td} font-bold ${d === null ? 'text-[#4b5563]' : corDelta(d)}`} title={`${ult} menos ${ult - 1}, em pontos percentuais`}>{d === null ? '-' : `${d > 0 ? '+' : ''}${d.toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} p.p.`}</td>;
              })()}
            </tr>
            <tr className="bg-gray-50">
              <td className="px-3 py-1.5 text-left text-[13px] text-[#4b5563]">Variação vs ano anterior</td>
              {ANOS.map((ano) => {
                const c = cards.find((x) => x.ano === ano);
                return <td key={ano} className={`${td} ${c && c.variacaoAbs !== null ? corDelta(c.variacaoAbs) : 'text-[#4b5563]'}`}>{c && c.variacaoAbs !== null ? sinalMi(c.variacaoAbs) : '-'}</td>;
              })}
              <td />
            </tr>
          </tfoot>
        </table>
      </div>
    </div>
  );
}

export default function AcompanhamentoResultadoPage() {
  const [dados, setDados] = useState<Record<number, DadosAno>>({});
  const [carregando, setCarregando] = useState<Record<number, boolean>>({});
  const [erros, setErros] = useState<Record<number, boolean>>({});
  const [periodo, setPeriodo] = useState<Periodo>('mesmo');

  // Lembra a escolha do periodo (conveniencia; falha de storage nao quebra a tela).
  useEffect(() => {
    try {
      const salvo = window.localStorage.getItem('acompanhamento_resultado_periodo');
      if (salvo === 'mesmo' || salvo === 'completo') setPeriodo(salvo);
    } catch { /* segue com o padrao */ }
  }, []);
  const escolherPeriodo = (p: Periodo) => {
    setPeriodo(p);
    try { window.localStorage.setItem('acompanhamento_resultado_periodo', p); } catch { /* ignora */ }
  };

  const buscarAno = useCallback(async (ano: number, forcar: boolean) => {
    setCarregando((c) => ({ ...c, [ano]: true }));
    setErros((e) => ({ ...e, [ano]: false }));
    try {
      const r = await fetch(`/api/acompanhamento-resultado?ano=${ano}${forcar ? '&forcar=true' : ''}`, { cache: 'no-store' });
      const d = await r.json();
      if (!r.ok || !d.dre) throw new Error(d.detail || d.error || 'erro');
      setDados((x) => ({ ...x, [ano]: d }));
    } catch (e) {
      console.error(`Erro ao buscar ${ano}:`, e);
      setErros((x) => ({ ...x, [ano]: true }));
    } finally {
      setCarregando((c) => ({ ...c, [ano]: false }));
    }
  }, []);

  // Um ano por vez (do mais recente ao mais antigo): cada ano dispara um calculo pesado de DRE + DFC,
  // e varios ao mesmo tempo esgotam as conexoes do banco.
  const buscarTodos = useCallback(async (forcar: boolean) => {
    for (const a of [...ANOS].reverse()) await buscarAno(a, forcar);
  }, [buscarAno]);
  useEffect(() => { void buscarTodos(false); }, [buscarTodos]);

  // Mes de corte do "mesmo periodo": ultimo mes fechado do ano corrente, aplicado a todos os anos.
  const corte = dados[ANOS[ANOS.length - 1]]?.mesesFechados || 12;
  const ate = useCallback((d: DadosAno) => (periodo === 'completo' ? 12 : corte), [periodo, corte]);
  const algumCarregando = Object.values(carregando).some(Boolean);

  const cardsDre = useMemo(() => calcularCards(dados, 'dre', ate), [dados, ate]);
  const cardsDfc = useMemo(() => calcularCards(dados, 'dfc', ate), [dados, ate]);
  const anoAtual = ANOS[ANOS.length - 1];
  const incluiAberto = periodo === 'completo' && (dados[anoAtual]?.mesesFechados ?? 12) < 12;

  const cabecalho = (titulo: string, subtitulo: string, icone: React.ReactNode) => (
    <div className="flex items-center gap-2">
      <span className="text-[#8e5e68]">{icone}</span>
      <div>
        <h2 className="text-lg font-bold text-[#1d1d1d]">{titulo}</h2>
        <p className="text-sm text-[#4b5563]">{subtitulo}</p>
      </div>
    </div>
  );
  const detalhe = (cards: LinhaCard[], chave: 'dre' | 'dfc') => (
    <>
      <ComparativoAnos cards={cards} dados={dados} chave={chave} ate={ate} />
      <GraficoAcumulado dados={dados} chave={chave} ate={ate} />
    </>
  );

  return (
    <div className="p-4 md:p-6 space-y-6 max-w-[1800px] mx-auto">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-[#1d1d1d]">Acompanhamento de Resultado</h1>
          <p className="text-sm text-[#4b5563]">Lucro acumulado no ano, comparando {ANOS[0]} a {anoAtual}: DRE e DFC lado a lado em cada ano.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-md border border-gray-300 overflow-hidden text-sm" role="group" aria-label="Período">
            <button onClick={() => escolherPeriodo('mesmo')} aria-pressed={periodo === 'mesmo'}
              className={`px-3 py-1.5 font-medium ${periodo === 'mesmo' ? 'bg-[#b3838c] text-white' : 'bg-white text-[#1d1d1d] hover:bg-[#f5ecef]'}`}
              title="Compara todos os anos até o último mês fechado do ano atual">
              Mesmo período (jan–{NOMES_MES[Math.max(corte, 1) - 1].toLowerCase()})
            </button>
            <button onClick={() => escolherPeriodo('completo')} aria-pressed={periodo === 'completo'}
              className={`px-3 py-1.5 font-medium border-l border-gray-300 ${periodo === 'completo' ? 'bg-[#b3838c] text-white' : 'bg-white text-[#1d1d1d] hover:bg-[#f5ecef]'}`}>
              Ano completo
            </button>
          </div>
          <button onClick={() => { void buscarTodos(true); }} disabled={algumCarregando}
            className="flex items-center gap-1.5 text-sm font-medium border border-gray-300 rounded-md px-3 py-1.5 bg-white text-[#1d1d1d] hover:bg-[#f5ecef] disabled:opacity-50">
            <RefreshCw className={`w-4 h-4 ${algumCarregando ? 'animate-spin' : ''}`} /> Atualizar
          </button>
        </div>
      </div>

      {/* DRE e DFC lado a lado por ano: o card da DRE fica logo acima do card da DFC */}
      <section className="space-y-3">
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-5 gap-x-3 gap-y-2">
          {ANOS.map((a, idx) => {
            const cd = cardsDre[idx], cf = cardsDfc[idx];
            const aberto = incluiAberto && a === anoAtual;
            return (
              <div key={a} className="flex flex-col gap-2 min-w-0">
                <CardAno c={cd} rotulo="DRE · Lucro líquido acumulado" carregando={!dados[a] && !erros[a]} erro={!!erros[a]} aberto={aberto} />
                <CardAno c={cf} rotulo="DFC · Resultado operacional acumulado" carregando={!dados[a] && !erros[a]} erro={!!erros[a]} aberto={false} />
              </div>
            );
          })}
        </div>
        <p className="text-xs text-[#4b5563]">DRE: lucro líquido em regime de competência. DFC: receita − despesas operacionais em regime de caixa (sem investimentos e financiamento).</p>
      </section>

      <section className="space-y-3">
        {cabecalho('DRE', 'Comparativo do lucro líquido acumulado', <Receipt className="w-5 h-5" />)}
        {detalhe(cardsDre, 'dre')}
      </section>
      <section className="space-y-3">
        {cabecalho('DFC', 'Comparativo do resultado operacional acumulado', <Wallet className="w-5 h-5" />)}
        {detalhe(cardsDfc, 'dfc')}
      </section>
    </div>
  );
}
