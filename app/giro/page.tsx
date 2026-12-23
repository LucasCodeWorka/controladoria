'use client';

import React, { useEffect, useRef, useState } from 'react';
import { RotateCw, Loader2, ChevronDown, ChevronRight, Calendar, Info, X, Eye, EyeOff } from 'lucide-react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  LabelList,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { carregarFiltro, salvarFiltro } from '../utils/persistirFiltro';

interface EmpresaOpcao {
  cdEmpresa: number;
  nome: string;
  tipo: 'fabrica' | 'loja';
}

interface ItemGiro {
  cdEmpresa: number;
  nome: string;
  tipo: 'fabrica' | 'loja';
  estoqueAtual: number;
  vendaMedia3m: number;
  giro: number | null;
}

interface Consolidado {
  estoqueAtual: number;
  vendaMedia3m: number;
  giro: number | null;
}

interface EmpresaFaltante {
  cdEmpresa: number;
  nome: string;
}

interface ItemProdutoGiro {
  cdProduto: number;
  referencia: string;
  nome: string;
  estoqueAtual: number;
  vendaMedia3m: number;
  giro: number | null;
}

interface TopProdutos {
  melhorGiro: ItemProdutoGiro[];
  piorGiro: ItemProdutoGiro[];
}

interface DadosGiro {
  itens: ItemGiro[];
  consolidadoFabrica: Consolidado | null;
  consolidadoLojas: Consolidado | null;
  consolidadoGeral: Consolidado | null;
  dtCalculado: string | null;
  mesIni: string | null;
  mesFim: string | null;
  mesReferencia: string;
  empresasFaltantes: EmpresaFaltante[];
  topProdutos: TopProdutos;
}

type DimensaoGiro = 'grupo' | 'linha' | 'familia' | 'status' | 'colecao';

interface ItemDimensaoGiro {
  chave: string;
  estoqueTotal: number;
  vendaTotal: number;
  giro: number | null;
}

interface RespostaDimensaoGiro {
  dimensao: DimensaoGiro;
  itens: ItemDimensaoGiro[];
  mesReferencia: string;
}

const DIMENSOES_GIRO: { chave: DimensaoGiro; label: string }[] = [
  { chave: 'grupo', label: 'Grupo' },
  { chave: 'linha', label: 'Linha' },
  { chave: 'familia', label: 'Família' },
  { chave: 'status', label: 'Status' },
  { chave: 'colecao', label: 'Coleção' },
];

interface GiroLoja {
  estoque: number;
  venda: number;
  giro: number | null;
}

interface ItemMatrizGiro {
  referencia: string;
  nome: string;
  porLoja: Record<string, GiroLoja>;
  estoqueTotal: number;
  vendaTotal: number;
  giroTotal: number | null;
  precoFabrica: number | null;
  precoAtacado: number | null;
  precoVarejo: number | null;
  promocoes?: { tipo: 'Fábrica' | 'Atacado' | 'Varejo'; precoPromo: number; precoAnterior: number | null }[];
  temLeveDefeito?: boolean;
  cores?: string[];
  // Referencias unificadas nesta (de-para, ex: 103606 -> 103605) e, na abertura por cor, o estoque/venda de cada origem.
  referenciasUnificadas?: string[];
  origens?: Record<string, { estoque: number; venda: number }>;
  dtPrimeiraOportunidade?: string | null;
  mesesOportunidade?: number | null;
  cor?: string | null;
  familia?: string | null;
  linha?: string | null;
  temCorSemMesesFL?: boolean;
  // Giro e Meses FL que decidem a regra quando a referencia NAO e mista:
  // giro da referencia inteira e MENOR Meses FL entre as cores.
  giroRegra?: number | null;
  mesesRegra?: number | null;
  temPromoRegra?: boolean;
  descontoAtualRegraAtacado?: number | null;
  descontoAtualRegraVarejo?: number | null;
  // Preco cheio de reserva: maior preco do canal entre as cores da referencia,
  // usado quando a cor nao tem preco cheio proprio (pedido do usuario).
  precoCheioFallbackAtacado?: number | null;
  precoCheioFallbackVarejo?: number | null;
}

interface MatrizGiro {
  itens: ItemMatrizGiro[];
  empresas: EmpresaFaltante[];
  totalProdutos: number;
  pagina: number;
  porPagina: number;
  totalPaginas: number;
  empresasFaltantes: EmpresaFaltante[];
  mesReferencia: string;
}

// Nome da loja sem a palavra "Shopping" (ex.: BARRA SHOPPING - RJ -> BARRA - RJ) na tabela por loja e no modal.
function nomeLojaCurto(nome: string): string {
  return nome.replace(/\s*shopping\s*/gi, ' ').replace(/\s+/g, ' ').trim();
}

function formatarQtd(valor: number): string {
  return valor.toLocaleString('pt-BR', { maximumFractionDigits: 0 });
}

// Data ISO (YYYY-MM-DD) -> DD/MM/AAAA sem passar por Date() - Date() com
// string so-de-data interpreta como UTC meia-noite, o que pode voltar um
// dia no fuso local (mesmo bug ja visto em outras telas deste app).
function formatarDataBR(dataIso: string): string {
  const [ano, mes, dia] = dataIso.split('-');
  return `${dia}/${mes}/${ano}`;
}

function formatarGiro(valor: number | null): string {
  if (valor === null) return '-';
  return valor.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// Cor do numero de giro - "meses de cobertura" de estoque no ritmo medio
// de venda: baixo gira rapido (bom), alto fica parado demais (ruim).
// Limiares aproximados, so pra dar um sinal visual rapido.
function classeGiro(giro: number): string {
  if (giro <= 3) return 'text-emerald-700';
  if (giro <= 8) return 'text-amber-700';
  return 'text-rose-700';
}

// Celula de giro: numero colorido sempre que ha estoque (produto parado
// sem venda nenhuma usa o proprio estoque como giro - pedido explicito do
// usuario, pra nao ficar de fora de sugestao de desconto/filtro/ordenacao;
// ver _giro no backend). So sobra o badge cinza "SE-SV" (sem estoque e sem
// venda) quando nao ha NADA - referencias assim nem aparecem mais na
// tabela, mas uma loja isolada dentro de uma referencia com movimento em
// outras lojas pode cair aqui.
function CelulaGiro({ estoque, giro }: { estoque: number; giro: number | null }) {
  if (giro !== null) {
    return <span className={`font-medium ${classeGiro(giro)}`}>{formatarGiro(giro)}</span>;
  }
  return (
    <span className="inline-block px-1.5 py-0.5 text-[10px] font-semibold rounded bg-gray-100 text-black border border-gray-200">
      SE-SV
    </span>
  );
}

const NOMES_MES_CURTO_GIRO = ['Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez'];

function labelMesCurtoGiro(mesChave: string): string {
  const [ano, mes] = mesChave.split('-').map(Number);
  return `${NOMES_MES_CURTO_GIRO[mes - 1]}/${String(ano).slice(2)}`;
}

// Meses (chave "YYYY-MM", do mais antigo pro mais novo) que entram na janela
// de venda usada pro giro - mesma regra do backend (_janela_venda_fl em
// giro.py): 3 meses cheios antes do mes filtrado por padrao; so o ultimo mes
// fechado quando Mes FL = 0; os meses JA FECHADOS do semestre do mes
// filtrado quando Mes FL > 0 (caindo pro ultimo mes fechado se o mes
// filtrado for o 1o do semestre, sem nenhum mes fechado ainda).
function mesesDaJanelaGiro(mesReferencia: string, mesesOportunidade: number | null | undefined): string[] {
  const [anoRef, mesRefN] = mesReferencia.split('-').map(Number);
  const mesChave = (ano: number, mes: number) => `${ano}-${String(mes).padStart(2, '0')}`;

  let anoFim = anoRef;
  let mesFimN = mesRefN - 1;
  if (mesFimN <= 0) {
    mesFimN += 12;
    anoFim -= 1;
  }

  if (mesesOportunidade === null || mesesOportunidade === undefined) {
    const meses: string[] = [];
    let ano = anoFim;
    let mes = mesFimN;
    for (let i = 0; i < 3; i++) {
      meses.unshift(mesChave(ano, mes));
      mes -= 1;
      if (mes <= 0) {
        mes += 12;
        ano -= 1;
      }
    }
    return meses;
  }

  if (mesesOportunidade === 0) {
    return [mesChave(anoFim, mesFimN)];
  }

  const mesInicioSem = mesRefN <= 6 ? 1 : 7;
  const mesesFechadosSem = mesRefN - mesInicioSem;
  if (mesesFechadosSem <= 0) {
    return [mesChave(anoFim, mesFimN)];
  }
  const meses: string[] = [];
  for (let m = mesInicioSem; m < mesRefN; m++) {
    meses.push(mesChave(anoRef, m));
  }
  return meses;
}

// Descreve qual janela de venda entrou na conta do giro (memoria de
// calculo): regra padrao (3 meses cheios antes do mes filtrado) pra quem
// nao esta em oportunidade, ou a janela especial de Mes FL (so o ultimo mes
// fechado quando Mes FL = 0; soma dos meses JA FECHADOS do semestre do mes
// filtrado, dividida pela quantidade deles, quando Mes FL > 0).
function descricaoJanelaGiro(mesReferencia: string, mesesOportunidade: number | null | undefined): string {
  const meses = mesesDaJanelaGiro(mesReferencia, mesesOportunidade);
  const mesIniLabel = labelMesCurtoGiro(meses[0]);
  const mesFimLabel = labelMesCurtoGiro(meses[meses.length - 1]);

  if (mesesOportunidade === null || mesesOportunidade === undefined) {
    return `Venda média = 3 meses cheios antes do mês filtrado (${mesIniLabel} a ${mesFimLabel}) ÷ 3`;
  }
  if (mesesOportunidade === 0 || meses.length === 1) {
    const motivoUnico = mesesOportunidade > 0 ? ', mas o mês filtrado é o 1º do semestre (nenhum mês fechado ainda)' : '';
    return `Meses FL = ${mesesOportunidade}${motivoUnico}: venda média = só o último mês fechado (${mesFimLabel}) ÷ 1`;
  }
  const plural = meses.length === 1 ? 'mês fechado' : 'meses fechados';
  return `Meses FL = ${mesesOportunidade}: venda média = soma de ${mesIniLabel} a ${mesFimLabel} (${meses.length} ${plural} do semestre) ÷ ${meses.length}`;
}

// Detalhe "venda de cada mes" - so mostra quando a janela tem mais de 1 mes
// (senao seria repetir o mesmo numero da venda media).
function detalheVendaMensalGiro(meses: string[], vendaPorMes: Record<string, number> | undefined): string {
  if (meses.length <= 1) return '';
  const partes = meses.map((m) => `${labelMesCurtoGiro(m)}: ${formatarQtd(vendaPorMes?.[m] ?? 0)}`);
  return `Venda por mês: ${partes.join(' | ')}`;
}

// Tooltip da matriz por referencia: mostra a conta que chegou naquele giro
// (estoque atual / venda media do periodo), a memoria de calculo de qual
// janela de venda foi usada, e a venda de cada mes quando a janela tem mais
// de 1 mes - tanto por loja quanto no total.
function tooltipGiro(
  estoque: number,
  venda: number,
  giro: number | null,
  mesReferencia: string,
  mesesOportunidade: number | null | undefined,
  vendaPorMes?: Record<string, number>
): string {
  const vendaFmt = venda.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const meses = mesesDaJanelaGiro(mesReferencia, mesesOportunidade);
  const janela = descricaoJanelaGiro(mesReferencia, mesesOportunidade);
  const detalheMensal = detalheVendaMensalGiro(meses, vendaPorMes);
  const linhas = [
    giro === null
      ? `Estoque: ${formatarQtd(estoque)} ÷ Venda média: ${vendaFmt} = sem estoque e sem venda no período`
      : `Estoque: ${formatarQtd(estoque)} ÷ Venda média: ${vendaFmt} = ${formatarGiro(giro)}${venda === 0 ? ' (sem venda no período — giro = estoque)' : ''}`,
    janela,
  ];
  if (detalheMensal) linhas.push(detalheMensal);
  return linhas.join('\n');
}

// Soma a venda mes a mes de uma referencia, atraves de varias lojas (usado
// no tooltip da coluna Total) - a partir do mapa page-scoped ja carregado.
function vendaMensalTotalReferencia(
  referencia: string,
  empresas: { cdEmpresa: number }[],
  vendaMensalPorReferencia: Record<string, Record<string, Record<string, number>>>
): Record<string, number> {
  const porEmpresa = vendaMensalPorReferencia[referencia] || {};
  const total: Record<string, number> = {};
  for (const e of empresas) {
    const porMes = porEmpresa[String(e.cdEmpresa)] || {};
    for (const mes of Object.keys(porMes)) {
      total[mes] = (total[mes] || 0) + porMes[mes];
    }
  }
  return total;
}

// Tooltip da coluna Estoque (total): abre o estoque em cada loja do filtro
// aplicado, maior pra menor - so pra dar uma visao rapida de onde esta
// concentrado sem precisar rolar a tabela ate as colunas de loja.
function tooltipEstoquePorLoja(item: ItemMatrizGiro, empresas: EmpresaFaltante[]): string {
  const linhas = empresas
    .map((e) => ({ nome: nomeColunaLoja(e.nome), estoque: item.porLoja[String(e.cdEmpresa)]?.estoque ?? 0 }))
    .sort((a, b) => b.estoque - a.estoque)
    .map((l) => `${l.nome}: ${formatarQtd(l.estoque)}`);
  return `Estoque por loja:\n${linhas.join('\n')}`;
}

function formatarPreco(valor: number | null): string {
  if (valor === null) return '-';
  return valor.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

// Variacao % do preco fabrica pro preco pedido (atacado/varejo) - null
// quando nao da pra calcular (sem um dos dois precos, ou fabrica = 0).
function variacaoPercentual(precoFabrica: number | null, preco: number | null): number | null {
  if (precoFabrica === null || preco === null || precoFabrica === 0) return null;
  return ((preco - precoFabrica) / precoFabrica) * 100;
}

function formatarVariacao(pct: number | null): string {
  if (pct === null) return '';
  const sinal = pct > 0 ? '+' : '';
  return `${sinal}${pct.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}%`;
}

interface Enviada70 {
  id: number; referencia: string; cor: string; canal: 'varejo' | 'atacado'; nome: string | null; lojaOrigem: string | null;
  mesReferencia: string | null; estoqueRede: number; precoCheio: number | null; precoCampanha: number | null; preco70: number | null;
  pctCampanha: number | null; difPeca: number | null; impacto: number | null; criadoEm: string | null;
}

interface DetalheFaixaItem {
  referencia: string; nome: string; cor: string | null; estoque: number; pctCampanha: number; descontoAtual: number;
  giro: number | null; mesesFL: number | null; regra: number; mista: boolean;
  enviada70?: boolean; faixaOriginal?: number;
  estoqueRede?: number; precoCheio?: number | null; precoPromoAtual?: number | null; precoCampanha?: number | null; preco70?: number | null;
}

// Regra de desconto pra sugestao de campanha, com base no Giro Total (do
// filtro de loja atual) e em ha quantos meses a referencia esta em FL
// (oportunidade). So se aplica a quem tem Meses FL preenchido (>= 0, ou
// seja, esta em oportunidade agora) - quem nao esta em FL nao entra na
// campanha, mesmo com giro baixo (pedido explicito do usuario). A faixa de
// "meses como FL" manda mais que a faixa de giro simples quando as duas
// batem.
//
// Excecao que manda mais que a escada de Meses FL (mas exige giro >= 6):
// Meses FL > 0 (ja passou pelo menos 1 mes como oportunidade) E giro >= 6 E
// nunca teve desconto (sem promo Atacado/Varejo ATIVA agora - mesmo sinal
// ja usado em temPromoAtiva) -> sempre 30%, em vez da escada
// normal (que daria 50/60/70% dependendo dos meses). Giro < 6 NAO entra
// nessa excecao - cai na escada normal (giro >= 4 ja da 30% do mesmo jeito;
// giro < 4 da 0%). "Nunca teve" aqui e so sem promo ativa no momento, nao o
// historico completo de promocoes do produto (pedido explicito do usuario,
// pra nao precisar de uma consulta nova de historico).
// Familia OU linha com regra PROPRIA de campanha (pedido explicito do
// usuario) - substitui inteira a escada normal, nao se combina com ela.
// Mesmos conjuntos usados no backend (_usa_regra_propria_campanha em
// giro.py) - qualquer uma das duas classificacoes bate, ja entra na regra.
const FAMILIAS_REGRA_PROPRIA_CAMPANHA = new Set(['KISS ME', 'KISS ME PLUS']);
const LINHAS_REGRA_PROPRIA_CAMPANHA = new Set(['CONFORT', 'FREE', 'IDEAL', 'BASIC UP', 'BASICOS']);

function usaRegraPropriaCampanha(familia?: string | null, linha?: string | null): boolean {
  if (familia && FAMILIAS_REGRA_PROPRIA_CAMPANHA.has(familia.trim().toUpperCase())) return true;
  if (linha && LINHAS_REGRA_PROPRIA_CAMPANHA.has(linha.trim().toUpperCase())) return true;
  return false;
}

// Numeracao das regras (mesma ordem mostrada no modal "Regras", secao
// "Percentual de desconto") - cada ref+cor cai em exatamente uma, usada
// tanto pro percentual quanto pra mostrar na tabela qual regra decidiu
// aquela sugestao (pedido explicito do usuario). identificarRegraCampanha
// e a fonte da verdade - calcularPercentualCampanha so traduz o numero da
// regra pro percentual correspondente, pra nunca divergir uma da outra.
const REGRA_GIRO_MENOR_4 = 1;
const REGRA_GIRO_4_A_6 = 2;
const REGRA_GIRO_MAIOR_6 = 3;
const REGRA_APOS_12_MESES = 4;
const REGRA_APOS_24_MESES = 5;
const REGRA_EXCECAO_30_FIXO = 6;
const REGRA_KISS_ME_30 = 7;
const REGRA_KISS_ME_0 = 8;
const REGRA_SEM_MESES_FL = 9;
const REGRA_SEM_GIRO = 10;
const REGRA_MINIMO_50_APOS_12M = 11;

const PERCENTUAL_POR_REGRA: Record<number, number> = {
  [REGRA_GIRO_MENOR_4]: 0,
  [REGRA_GIRO_4_A_6]: 30,
  [REGRA_GIRO_MAIOR_6]: 50,
  [REGRA_APOS_12_MESES]: 60,
  [REGRA_APOS_24_MESES]: 70,
  [REGRA_EXCECAO_30_FIXO]: 30,
  [REGRA_KISS_ME_30]: 30,
  [REGRA_KISS_ME_0]: 0,
  [REGRA_SEM_MESES_FL]: 0,
  [REGRA_SEM_GIRO]: 0,
  [REGRA_MINIMO_50_APOS_12M]: 50,
};

// Simulacao "Meses FL 9 a 12 = 13": setada a cada render pelo componente (checkbox nos filtros).
// Antecipa a regra de 12 meses (4/5/11) pra quem esta perto de cruzar. A coluna Meses FL continua mostrando o valor real.
let simularMesesFL13Ativo = false;

function identificarRegraCampanha(
  giroTotal: number | null,
  mesesOportunidade: number | null | undefined,
  temPromoAtiva: boolean,
  familia?: string | null,
  temCorSemMesesFL?: boolean,
  linha?: string | null
): number {
  if (simularMesesFL13Ativo && mesesOportunidade !== null && mesesOportunidade !== undefined && mesesOportunidade >= 9 && mesesOportunidade <= 12) {
    mesesOportunidade = 13;
  }
  // Regra exclusiva das familias KISS ME / KISS ME PLUS e das linhas
  // Confort/Free/Ideal/Basic Up/Basicos, e so quando a referencia e MISTA
  // (temCorSemMesesFL=true, tem pelo menos uma cor ainda em linha
  // convivendo com cor em oportunidade): 30% so quando Meses FL > 18 E
  // giro > 6 - fora isso, 0% (nao cai na escada normal abaixo, nem na
  // excecao do giro>=6 com Meses FL>0). Se a referencia INTEIRA ja virou
  // oportunidade (toda cor com Meses FL), usa a escada normal mesmo
  // batendo a familia/linha.
  if (temCorSemMesesFL) {
    if (giroTotal !== null && giroTotal > 6 && mesesOportunidade !== null && mesesOportunidade !== undefined && mesesOportunidade > 18) {
      return REGRA_KISS_ME_30;
    }
    return REGRA_KISS_ME_0;
  }

  // Referencia NAO mista com mais de 12 meses como FL: minimo de 50% de
  // desconto, independente do giro (pedido explicito do usuario). Giro > 6
  // com promocao ativa segue as regras 4/5 (60/70%, e a escadinha nunca
  // devolve menos de 50% nelas); todo o resto vira 50% fixo.
  if (mesesOportunidade !== null && mesesOportunidade !== undefined && mesesOportunidade >= 12) {
    if (giroTotal === null || giroTotal <= 6 || !temPromoAtiva) return REGRA_MINIMO_50_APOS_12M;
  }

  if (giroTotal === null) return REGRA_SEM_GIRO;
  if (mesesOportunidade === null || mesesOportunidade === undefined || mesesOportunidade < 0) return REGRA_SEM_MESES_FL;
  if (giroTotal >= 6 && mesesOportunidade > 0 && !temPromoAtiva) return REGRA_EXCECAO_30_FIXO;
  if (giroTotal > 6 && mesesOportunidade >= 24) return REGRA_APOS_24_MESES;
  if (giroTotal > 6 && mesesOportunidade >= 12) return REGRA_APOS_12_MESES;
  if (giroTotal > 6) return REGRA_GIRO_MAIOR_6;
  if (giroTotal >= 4) return REGRA_GIRO_4_A_6;
  return REGRA_GIRO_MENOR_4;
}

// Regra do item (referencia ou cor): referencia mista usa o giro/Meses FL da
// propria linha (regras 7/8); NAO mista usa o giro da referencia inteira e o
// menor Meses FL entre as cores - todas as cores caem na mesma regra.
function regraDoItem(item: ItemMatrizGiro): number {
  const mista = !!item.temCorSemMesesFL;
  const giro = !mista && item.giroRegra !== undefined ? item.giroRegra : item.giroTotal;
  const meses = !mista && item.mesesRegra !== undefined ? item.mesesRegra : item.mesesOportunidade;
  const temPromo = !mista && item.temPromoRegra !== undefined ? item.temPromoRegra : temPromoAtiva(item);
  return identificarRegraCampanha(giro, meses, temPromo, item.familia, item.temCorSemMesesFL, item.linha);
}

// Desconto atual do canal usado nas regras 3/4/5: referencia NAO mista usa um
// so valor pra referencia inteira (o maior entre as cores), pra todas as cores
// terem o mesmo percentual; mista usa o da propria cor.
function descontoAtualRegraCanal(
  item: ItemMatrizGiro, canal: 'Atacado' | 'Varejo', promo?: { precoPromo: number; precoAnterior: number | null } | null
): number {
  const ref = canal === 'Atacado' ? item.descontoAtualRegraAtacado : item.descontoAtualRegraVarejo;
  if (!item.temCorSemMesesFL && ref !== undefined && ref !== null) return ref;
  return canal === 'Atacado'
    ? descontoAtualCanal(item.precoAtacado, promo, item.precoCheioFallbackAtacado)
    : descontoAtualCanal(item.precoVarejo, promo, item.precoCheioFallbackVarejo);
}

function calcularPercentualCampanha(
  giroTotal: number | null,
  mesesOportunidade: number | null | undefined,
  temPromoAtiva: boolean,
  familia?: string | null,
  temCorSemMesesFL?: boolean,
  linha?: string | null
): number {
  return PERCENTUAL_POR_REGRA[identificarRegraCampanha(giroTotal, mesesOportunidade, temPromoAtiva, familia, temCorSemMesesFL, linha)];
}

// Regras 3, 4 e 5 (giro > 6, escadinha por Meses FL): em vez de 50/60/70%
// fixo, o percentual depende do desconto que o CANAL ja tem (colunas Promo
// Atac / Promo Var; sem promo = 0%) - pedido explicito do usuario:
//   0% a 10,99% -> 30%  |  11% a 30% -> 50%  |  fora dessas faixas (acima de
//   30%) -> segue a escadinha normal (50/60/70% da propria regra 3/4/5).
// Mesma conta do backend (_percentual_campanha_canal em giro.py).
const REGRAS_ESCADA_GIRO_ALTO = new Set([REGRA_GIRO_MAIOR_6, REGRA_APOS_12_MESES, REGRA_APOS_24_MESES]);

function descontoAtualCanal(precoCadastro: number | null, promo?: { precoPromo: number; precoAnterior: number | null } | null, fallback?: number | null): number {
  if (!promo) return 0;
  const cheio = precoCheioCanal(precoCadastro, promo, fallback);
  if (cheio === null) return 0;
  return Math.max(0, ((cheio - promo.precoPromo) / cheio) * 100);
}

function percentualCampanhaCanal(
  regra: number, precoCadastro: number | null, promo?: { precoPromo: number; precoAnterior: number | null } | null, fallback?: number | null,
  descontoReferencia?: number | null
): number {
  if (REGRAS_ESCADA_GIRO_ALTO.has(regra)) {
    const atual = Math.round((descontoReferencia ?? descontoAtualCanal(precoCadastro, promo, fallback)) * 100) / 100;
    // Regras 4/5 (mais de 12 meses como FL): minimo de 50%, nunca 30%.
    if (atual <= 10.99 && regra === REGRA_GIRO_MAIOR_6) return 30;
    if (atual <= 30) return 50;
  }
  return PERCENTUAL_POR_REGRA[regra];
}

// Varejo com o checkbox "manter desconto alto": referencia NAO mista (desconto de referencia
// informado), apos 12 meses como FL (regras 4/5/11) e desconto atual >= 50% mantem o desconto
// que ja tem em vez de cair na escadinha. Mesma conta do backend (_percentual_campanha_varejo).
function percentualCampanhaVarejo(
  regra: number, precoCadastro: number | null, promo: { precoPromo: number; precoAnterior: number | null } | null | undefined,
  fallback: number | null | undefined, descontoReferencia: number | null | undefined, manterDescontoAlto: boolean
): number {
  const pct = percentualCampanhaCanal(regra, precoCadastro, promo, fallback, descontoReferencia);
  if (manterDescontoAlto && descontoReferencia !== null && descontoReferencia !== undefined
      && (regra === 4 || regra === 5 || regra === 11) && descontoReferencia >= 50 && pct < descontoReferencia) {
    return Math.round(descontoReferencia * 100) / 100;
  }
  return pct;
}

// Atacado com o checkbox "manter desconto alto": mesma regra do varejo (ver acima).
const percentualCampanhaAtacado = percentualCampanhaVarejo;

// Texto curto de cada regra, pro tooltip da celula Camp Atac/Camp Var -
// mesma numeracao/descricao mostrada no modal "Regras".
const DESCRICAO_REGRA_CAMPANHA: Record<number, string> = {
  [REGRA_GIRO_MENOR_4]: 'Regra 1: Giro < 4 → 0%',
  [REGRA_GIRO_4_A_6]: 'Regra 2: Giro ≥ 4 e ≤ 6 → 30%',
  [REGRA_GIRO_MAIOR_6]: 'Regra 3: Giro > 6 → 50%',
  [REGRA_APOS_12_MESES]: 'Regra 4: Após 12 meses como FL e giro > 6 → 60%',
  [REGRA_APOS_24_MESES]: 'Regra 5: Após 24 meses como FL e giro > 6 → 70%',
  [REGRA_EXCECAO_30_FIXO]: 'Regra 6 (exceção): Giro ≥ 6, Meses FL > 0, sem promoção ativa → 30% fixo',
  [REGRA_KISS_ME_30]: 'Regra 7 (exceção referência mista): Giro > 6 e Meses FL > 18 → 30%',
  [REGRA_KISS_ME_0]: 'Regra 8 (exceção referência mista): fora da condição da regra 7 → 0%',
  [REGRA_SEM_MESES_FL]: 'Regra 9: sem Meses FL (nunca virou oportunidade) → sem sugestão',
  [REGRA_SEM_GIRO]: 'Regra 10: sem giro (sem estoque e sem venda) → sem sugestão',
  [REGRA_MINIMO_50_APOS_12M]: 'Regra 11: referência não mista com mais de 12 meses como FL, independente do giro → mínimo 50%',
};

// Cor do badge de cada regra - bem distintas entre si de proposito, pra
// bater o olho na tabela qual regra decidiu a sugestao daquela ref+cor
// (pedido explicito do usuario).
const COR_BADGE_REGRA: Record<number, string> = {
  [REGRA_GIRO_MENOR_4]: 'bg-slate-200 text-slate-700',
  [REGRA_GIRO_4_A_6]: 'bg-blue-200 text-blue-800',
  [REGRA_GIRO_MAIOR_6]: 'bg-green-200 text-green-800',
  [REGRA_APOS_12_MESES]: 'bg-yellow-200 text-yellow-800',
  [REGRA_APOS_24_MESES]: 'bg-orange-200 text-orange-800',
  [REGRA_EXCECAO_30_FIXO]: 'bg-purple-200 text-purple-800',
  [REGRA_KISS_ME_30]: 'bg-pink-200 text-pink-800',
  [REGRA_KISS_ME_0]: 'bg-red-200 text-red-800',
  [REGRA_SEM_MESES_FL]: 'bg-cyan-200 text-cyan-800',
  [REGRA_SEM_GIRO]: 'bg-indigo-200 text-indigo-800',
  [REGRA_MINIMO_50_APOS_12M]: 'bg-teal-200 text-teal-800',
};

// Se a referencia tem alguma promocao Atacado/Varejo ativa agora - usado na
// excecao de 30% fixo (Meses FL > 0 sem desconto ainda, ver
// calcularPercentualCampanha). O filtro "oportunidade de desconto" (mesma
// regra, comparando com o desconto ja ativo) agora roda no backend em cima
// do filtro inteiro - ver /api/giro/totais-desconto e o parametro
// oportunidadeDesconto de /api/giro/matriz-produtos.
function temPromoAtiva(item: ItemMatrizGiro): boolean {
  return (item.promocoes?.length ?? 0) > 0;
}

// Totais pros 2 cards acima da tabela - vem prontos do backend
// (/api/giro/totais-desconto), calculados em cima do FILTRO INTEIRO (todas
// as paginas), nao so da pagina carregada na tela.
interface TotaisDescontoGiro {
  totalEstoque: number;
  totalEstoqueAtacado: number;
  totalEstoqueVarejo: number;
  totalDescontoAtacado: number;
  totalDescontoVarejo: number;
  totalAcrescimoAtacado: number;
  totalAcrescimoVarejo: number;
  totalEstoqueAtacadoComCampanha?: number;
  totalEstoqueVarejoComCampanha?: number;
  totalDescontoAplicadoAtacado?: number;
  totalDescontoAplicadoVarejo?: number;
  baseCheioCampanhaAtacado?: number;
  baseCheioCampanhaVarejo?: number;
  faixasPromoAtacado?: { atual: Record<string, number>; novo: Record<string, number> };
  faixasPromoVarejo?: { atual: Record<string, number>; novo: Record<string, number> };
  // Estoque por loja em cada faixa de campanha (novo): { cdEmpresa: { faixa: qtd } }
  faixasPromoPorLoja?: Record<string, Record<string, number>>;
  // Estoque por loja em cada faixa de PRECO da promocao atual ('0' = sem promocao): { cdEmpresa: { '19.90': qtd } }
  faixasPrecoPorLoja?: Record<string, Record<string, number>>;
  // Mesmo por grupo (classificação 'grupo'): { grupo: { cdEmpresa: { '19.90': qtd } } }
  faixasPrecoPorGrupo?: Record<string, Record<string, Record<string, number>>>;
  // Pecas de cada loja que mudaram de faixa para 70% por terem sido marcadas como enviadas para 70%
  enviadas70PorLoja?: Record<string, number>;
  totalReferencias: number;
  totalReferenciasMistas?: number;
  totalDescontoAtacadoMistas?: number;
  totalDescontoVarejoMistas?: number;
  totalDescontoAtacadoNaoMistas?: number;
  totalDescontoVarejoNaoMistas?: number;
  totalEstoqueAtacadoMistas?: number;
  totalEstoqueVarejoMistas?: number;
  totalEstoqueAtacadoNaoMistas?: number;
  totalEstoqueVarejoNaoMistas?: number;
  totalReferenciasNaoMistas?: number;
  mesReferencia: string;
}

// Arredondamento psicologico da sugestao de campanha (regra do usuario):
// dentro de cada faixa de R$10 (3.01-13, 13.01-23, 23.01-33, ...), o preco
// vira o teto da faixa terminado em ,90 (9.90, 19.90, 29.90, ...). Faixa n
// (comecando em 0) vai de 10n+3.01 ate 10n+13, arredondando pra 10n+9.9 -
// formula generaliza o padrao indefinidamente (a tabela que o usuario deu
// so ia ate 293, mas a regra repete a cada R$10 pra cima).
function arredondarPrecoCampanha(preco: number): number {
  if (preco < 3.01) return preco;
  const faixa = Math.floor((preco - 3.01) / 10);
  return faixa * 10 + 9.9;
}

// Dados pro modal "Regras" - mesma tabela de percentual por giro/Meses FL
// usada em calcularPercentualCampanha, e as primeiras faixas de
// arredondamento (a regra repete a cada R$10 pra sempre, ver
// arredondarPrecoCampanha).
const REGRAS_PERCENTUAL_CAMPANHA: { numero: number; giro: string; percentual: string }[] = [
  { numero: REGRA_GIRO_MENOR_4, giro: 'Giro < 4', percentual: '0%' },
  { numero: REGRA_GIRO_4_A_6, giro: 'Giro ≥ 4 e ≤ 6', percentual: '30%' },
  { numero: REGRA_GIRO_MAIOR_6, giro: 'Giro > 6', percentual: '50%' },
  { numero: REGRA_APOS_12_MESES, giro: 'Após 12 meses como FL e giro > 6', percentual: '60%' },
  { numero: REGRA_APOS_24_MESES, giro: 'Após 24 meses como FL e giro > 6', percentual: '70%' },
];

const REGRAS_ARREDONDAMENTO: { de: string; ate: string; venda: string }[] = Array.from({ length: 29 }, (_, i) => {
  const de = i * 10 + 3.01;
  const ate = i * 10 + 13;
  const venda = i * 10 + 9.9;
  return {
    de: de.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
    ate: ate.toLocaleString('pt-BR', { minimumFractionDigits: 0, maximumFractionDigits: 0 }),
    venda: venda.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
  };
});

// Preco com desconto SEM o arredondamento psicologico - so pro tooltip
// (mostrar o valor "real" por baixo do preco redondo exibido na celula).
function calcularPrecoCampanhaReal(precoBase: number | null, percentual: number): number | null {
  if (precoBase === null || percentual <= 0) return null;
  return precoBase * (1 - percentual / 100);
}

// Mesma regra do backend (_preco_cheio_canal): base da campanha e o preco de
// cadastro se > 0; senao o "preco anterior" da promocao ativa do canal, se
// > 0; senao nenhum (canal fica "sem preço cheio" - nao gera campanha). Preco
// zerado no cadastro gerava "Camp R$ 0,00" e um ganho falso no filtro.
function precoCheioCanal(precoCadastro: number | null, promo?: { precoAnterior: number | null } | null, fallback?: number | null): number | null {
  if (precoCadastro !== null && precoCadastro > 0) return precoCadastro;
  if (promo?.precoAnterior != null && promo.precoAnterior > 0) return promo.precoAnterior;
  // Sem preco cheio proprio: maior preco do canal entre as outras cores da referencia.
  if (fallback != null && fallback > 0) return fallback;
  return null;
}

function calcularPrecoCampanha(precoBase: number | null, percentual: number): number | null {
  const precoComDesconto = calcularPrecoCampanhaReal(precoBase, percentual);
  if (precoComDesconto === null) return null;
  return arredondarPrecoCampanha(precoComDesconto);
}

function labelMes(anoMes: string): string {
  const [ano, mes] = anoMes.split('-');
  const nomes = ['Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez'];
  return `${nomes[Number(mes) - 1]}/${ano.slice(2)}`;
}

function nomeCurto(nome: string): string {
  return nome.length > 14 ? `${nome.slice(0, 13)}…` : nome;
}

// Corte maior que nomeCurto, pra categorias de dimensao (status/familia/...)
// - com 14 caracteres, valores como "OPORTUNIDADE ATE 1 ANO" e "OPORTUNIDADE
// ACIMA DE 2 ANOS" ficavam identicos, parecendo repetidos.
function nomeCurtoDimensao(nome: string): string {
  return nome.length > 22 ? `${nome.slice(0, 21)}…` : nome;
}

// Apelidos especificos pro cabecalho da matriz - nao seguem um padrao
// generico pra derivar automaticamente, entao e uma lista fixa.
const APELIDOS_COLUNA_LOJA: Record<string, string> = {
  'RIO MAR RECIFE': 'RECIFE',
  'NORTH JOQUEI': 'JOQUEI',
  'RIOMAR KENNEDY': 'KENNEDY',
  ECOMMERCE: 'ECOM',
  'DOM LUIS': 'D.LUIS',
  'PORTO ALEGRE': 'P. ALEGRE',
};

// So pro cabecalho da matriz por referencia: usa o apelido especifico
// quando tem um, senao tira "SHOPPING" e o sufixo de cidade que sobra
// depois (ex: "BARRA SHOPPING - RJ" -> "BARRA", "SALVADOR SHOPPING - BA"
// -> "SALVADOR", "MORUMBI SHOPPING" -> "MORUMBI") - nao mexe no nome em
// nenhum outro lugar da tela (filtro de lojas, tabela principal), so no
// cabecalho de coluna, onde o espaco e curto.
function nomeColunaLoja(nome: string): string {
  const base = APELIDOS_COLUNA_LOJA[nome] || nome
    .replace(/\s*SHOPPING\s*/gi, ' ')
    .replace(/\s*-\s*[A-Z]{2}\s*$/i, '')
    .trim() || nome;
  // Maximo 5 caracteres no cabecalho da coluna (espaco curto demais pra
  // nome completo com muitas lojas lado a lado) - o nome completo continua
  // no title do botao (tooltip ao passar o mouse).
  return base.length > 5 ? base.slice(0, 5) : base;
}

function mesAtual(): string {
  const hoje = new Date();
  return `${hoje.getFullYear()}-${String(hoje.getMonth() + 1).padStart(2, '0')}`;
}

function labelMesCompleto(anoMes: string): string {
  const [ano, mes] = anoMes.split('-');
  const nomes = [
    'Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho',
    'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro',
  ];
  return `${nomes[Number(mes) - 1]} ${ano}`;
}

// Opcoes de mes pra escolher num <select> em vez do <input type="month">
// nativo - no Safari ele exige digitar o mes manualmente em vez de dar uma
// lista pra escolher, confuso. Ultimos 24 meses, mais recente primeiro.
function opcoesMesReferencia(): string[] {
  const hoje = new Date();
  const opcoes: string[] = [];
  for (let i = 0; i < 24; i++) {
    const d = new Date(hoje.getFullYear(), hoje.getMonth() - i, 1);
    opcoes.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`);
  }
  return opcoes;
}

interface BarraDado {
  chave: string | number;
  label: string;
  // Valor usado pra ALTURA da barra - precisa ser > 0 (escala log nao
  // aceita zero: log(0) e indefinido e quebra o grafico inteiro, nao so
  // essa barra - ja aconteceu com "familia", que tem categoria com estoque
  // zerado mas venda no periodo, ex: giro = 0). Quem monta o BarraDado deve
  // usar Math.max(giroReal, EPSILON_GIRO), nunca o giro cru.
  valor: number;
  // Texto de verdade pra mostrar em cima da barra (ex: "0,00") - separado
  // de `valor` porque `valor` pode estar "inflado" pro epsilon acima.
  labelTexto: string;
  tooltip?: string;
}

// Piso pra escala log (Y axis usa domain [EPSILON_GIRO, 'auto']) - qualquer
// giro real <= 0 vira essa altura minima na barra, mas o rotulo em cima
// continua mostrando o valor real (labelTexto), nao o piso.
const EPSILON_GIRO = 0.05;

interface PayloadTooltipBarra {
  active?: boolean;
  payload?: { payload: BarraDado }[];
}

function TooltipBarra({ active, payload }: PayloadTooltipBarra) {
  if (!active || !payload || payload.length === 0) return null;
  const dado = payload[0].payload;
  return (
    <div className="bg-gray-900 text-white text-xs rounded px-2.5 py-1.5 shadow-lg max-w-xs">
      {dado.tooltip || `${dado.label}: ${formatarGiro(dado.valor)}`}
    </div>
  );
}

// Cor da barra clicada/filtrada - bem mais escura, pra ficar obvio qual
// esta ativa sem sumir com as outras (o usuario quer ver todas as barras
// sempre, so a selecionada muda de cor) - tem prioridade sobre a cor de
// meta abaixo.
const COR_BARRA_ATIVA = '#8b1739';
// Meta de giro (meses de cobertura) - combinada com o usuario: ate 3 esta
// dentro da meta (verde), acima de 3 esta fora (vermelho). Vale pros dois
// graficos (loja e dimensao), que usam o mesmo componente.
const META_GIRO = 3;
const COR_DENTRO_META = '#16a34a';
const COR_ACIMA_META = '#dc2626';

// Barras do giro (razao estoque/venda media, "meses de cobertura") - mesmo
// estilo dos graficos de % do CMV Detalhado, so que o eixo/rotulo mostra um
// numero com 2 casas em vez de %. onBarClick e opcional - so o grafico "por
// dimensao" e o "por loja e fabrica" usam, pra filtrar a tabela de
// referencia/loja ao clicar numa barra. chaveAtiva pinta a barra clicada
// com COR_BARRA_ATIVA, mantendo as demais coloridas por meta (verde/
// vermelho) - nenhuma barra desaparece do grafico so por causa do filtro.
// Linha tracejada em META_GIRO deixa visualmente claro quem esta dentro/
// fora, alem da cor.
function GraficoGiro({ dados, onBarClick, chaveAtiva }: { dados: BarraDado[]; onBarClick?: (chave: string | number) => void; chaveAtiva?: string | number | null }) {
  if (dados.length === 0) {
    return <p className="text-sm text-black py-8 text-center">Sem giro calculado ainda.</p>;
  }
  const muitasCategorias = dados.length > 8;

  return (
    <div role="img" aria-label="Giro por loja e fábrica">
      <ResponsiveContainer width="100%" height={muitasCategorias ? 320 : 260}>
        <BarChart data={dados} margin={{ top: 24, right: 8, left: 0, bottom: muitasCategorias ? 64 : 4 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="#e1e0d9" vertical={false} />
          <XAxis
            dataKey="label"
            tick={{ fontSize: 11, fill: '#000000' }}
            interval={0}
            angle={muitasCategorias ? -35 : 0}
            textAnchor={muitasCategorias ? 'end' : 'middle'}
            axisLine={{ stroke: '#c3c2b7' }}
            tickLine={false}
          />
          <YAxis
            tick={{ fontSize: 11, fill: '#000000' }}
            axisLine={false}
            tickLine={false}
            width={36}
            scale="log"
            domain={[EPSILON_GIRO, 'auto']}
            allowDataOverflow={false}
          />
          <Tooltip content={<TooltipBarra />} cursor={{ fill: 'rgba(11,11,11,0.04)' }} />
          <ReferenceLine
            y={META_GIRO}
            stroke="#57534e"
            strokeDasharray="5 4"
            strokeWidth={1.5}
            label={{ value: `Meta: ${META_GIRO}`, position: 'insideTopRight', fontSize: 11, fill: '#000000', fontWeight: 600 }}
          />
          <Bar
            dataKey="valor"
            radius={[4, 4, 0, 0]}
            maxBarSize={56}
            cursor={onBarClick ? 'pointer' : undefined}
            onClick={onBarClick ? (data: any) => data?.payload?.chave !== undefined && onBarClick(data.payload.chave) : undefined}
          >
            {dados.map((d) => {
              const ativa = chaveAtiva !== null && chaveAtiva !== undefined && String(d.chave) === String(chaveAtiva);
              const cor = ativa ? COR_BARRA_ATIVA : d.valor <= META_GIRO ? COR_DENTRO_META : COR_ACIMA_META;
              return <Cell key={d.chave} fill={cor} />;
            })}
            <LabelList
              dataKey="labelTexto"
              position="top"
              style={{ fontSize: 11, fontWeight: 700, fill: '#000000' }}
            />
          </Bar>
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

function CardConsolidado({ titulo, dado }: { titulo: string; dado: Consolidado | null }) {
  return (
    <div className="bg-white rounded-lg shadow-lg p-5">
      <p className="text-xs font-medium text-black uppercase tracking-wide">{titulo}</p>
      <p className="text-3xl font-bold text-black mt-1">{dado ? formatarGiro(dado.giro) : '-'}</p>
      <p className="text-xs text-black mt-0.5">meses de cobertura</p>
      {dado && (
        <div className="flex justify-between text-xs text-black mt-3 pt-3 border-t border-gray-100">
          <span>Estoque: {formatarQtd(dado.estoqueAtual)} un.</span>
          <span>Venda média/mês: {formatarQtd(dado.vendaMedia3m)} un.</span>
        </div>
      )}
    </div>
  );
}

// Barra de rolagem horizontal sempre visivel e mais facil de pegar com o
// mouse (no Mac a barra padrao e "overlay" e some ate o usuario rolar).
const CLASSE_BARRA_ROLAGEM =
  '[&::-webkit-scrollbar]:h-3 [&::-webkit-scrollbar-track]:bg-gray-100 [&::-webkit-scrollbar-thumb]:bg-gray-400 [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb:hover]:bg-gray-500';

export default function GiroPage() {
  const [mesReferencia, setMesReferencia] = useState(mesAtual());
  const [empresasDisponiveis, setEmpresasDisponiveis] = useState<EmpresaOpcao[]>([]);
  const [empresasSelecionadas, setEmpresasSelecionadas] = useState<Set<number>>(new Set());
  const [filtroLojasAberto, setFiltroLojasAberto] = useState(false);

  // Status de produto (EM LINHA, OPORTUNIDADE, LEVE DEFEITO...) - vazio =
  // todos (sem filtro, mais rapido, le direto do agregado por empresa).
  const [statusDisponiveis, setStatusDisponiveis] = useState<string[]>([]);
  const [statusSelecionados, setStatusSelecionados] = useState<Set<string>>(new Set());
  const [filtroStatusAberto, setFiltroStatusAberto] = useState(false);

  // Filtros adicionais por classificacao do produto (Linha/Familia/Grupo/
  // Colecao - multi-select, cada um independente e combinavel com os
  // outros) + busca livre por referencia - complementam o filtro de clique
  // no grafico "Giro por dimensao" (que so filtra UMA categoria por vez).
  const [linhasDisponiveis, setLinhasDisponiveis] = useState<string[]>([]);
  const [linhasSelecionadas, setLinhasSelecionadas] = useState<Set<string>>(new Set());
  const [filtroLinhaAberto, setFiltroLinhaAberto] = useState(false);
  const [familiasDisponiveis, setFamiliasDisponiveis] = useState<string[]>([]);
  const [familiasSelecionadas, setFamiliasSelecionadas] = useState<Set<string>>(new Set());
  const [filtroFamiliaAberto, setFiltroFamiliaAberto] = useState(false);
  const [gruposDisponiveis, setGruposDisponiveis] = useState<string[]>([]);
  const [gruposSelecionados, setGruposSelecionados] = useState<Set<string>>(new Set());
  const [filtroGrupoAberto, setFiltroGrupoAberto] = useState(false);
  const [colecoesDisponiveis, setColecoesDisponiveis] = useState<string[]>([]);
  const [colecoesSelecionadas, setColecoesSelecionadas] = useState<Set<string>>(new Set());
  const [filtroColecaoAberto, setFiltroColecaoAberto] = useState(false);
  const [referenciaBuscaFiltro, setReferenciaBuscaFiltro] = useState('');

  const [dados, setDados] = useState<DadosGiro | null>(null);
  const [carregandoInicial, setCarregandoInicial] = useState(false);
  const [consultaExecutada, setConsultaExecutada] = useState(false);
  const [recalculando, setRecalculando] = useState(false);
  const [progressoCalculo, setProgressoCalculo] = useState<{ atual: number; total: number } | null>(null);
  const [erro, setErro] = useState<string | null>(null);

  // Matriz referencia x loja - le do mesmo cache por produto, paginada
  // (um mes cheio pode ter 20+ mil produtos distintos).
  const [matriz, setMatriz] = useState<MatrizGiro | null>(null);
  const [matrizPagina, setMatrizPagina] = useState(1);
  const [matrizCarregando, setMatrizCarregando] = useState(false);
  // Venda mes a mes por referencia (so das referencias da pagina atual, ja
  // carregada) - alimenta o detalhe "venda de cada mes" no tooltip do giro.
  // referencia -> cdEmpresa (string) -> "YYYY-MM" -> qtd vendida.
  const [vendaMensalPorReferencia, setVendaMensalPorReferencia] = useState<Record<string, Record<string, Record<string, number>>>>({});
  // Padrao: Total (giro), do pior (maior = mais meses de estoque parado)
  // pro melhor - pedido do usuario. Continua ordenavel por qualquer coluna
  // clicando no cabecalho, isso e so o estado inicial.
  const [matrizOrdenarPor, setMatrizOrdenarPor] = useState('total');
  const [matrizOrdem, setMatrizOrdem] = useState<'asc' | 'desc'>('desc');
  const MATRIZ_POR_PAGINA = 200;
  // Filtro da tabela "Giro por referencia e loja" ao clicar numa barra do
  // grafico "Giro por dimensao" (grupo/linha/familia/colecao/status).
  const [filtroDimensaoMatriz, setFiltroDimensaoMatriz] = useState<{ dimensao: DimensaoGiro; categoria: string } | null>(null);
  // Filtro da mesma tabela ao clicar numa barra do grafico "Giro por loja e
  // fabrica" - SEPARADO de empresasSelecionadas (o filtro la de cima) de
  // proposito: clicar numa barra so filtra a tabela, sem re-buscar/encolher
  // os graficos pra 1 loja so (o usuario quer ver todas as barras sempre,
  // so a clicada muda de cor).
  const [filtroLojaMatriz, setFiltroLojaMatriz] = useState<number | null>(null);

  function empresasParaMatriz(): string {
    return filtroLojaMatriz !== null ? String(filtroLojaMatriz) : Array.from(empresasSelecionadas).join(',');
  }

  // Tooltip com foto do produto ao passar o mouse na referencia - mesmo
  // padrao/endpoint ja usado no CMV Detalhado (API publica da VTEX via
  // /api/foto, cacheada). Guarda a referencia em hover tambem em ref, pra
  // descartar resposta atrasada se o mouse ja passou pra outra linha antes
  // da foto chegar.
  const [fotoTooltip, setFotoTooltip] = useState<{ referencia: string; url: string | null; carregando: boolean; erro: boolean; x: number; y: number } | null>(null);
  const cacheFotoRef = useRef<Map<string, string | null>>(new Map());
  const hoverFotoRef = useRef<string | null>(null);

  function mostrarFotoRef(referencia: string, x: number, y: number) {
    hoverFotoRef.current = referencia;
    const emCache = cacheFotoRef.current.get(referencia);
    if (emCache !== undefined) {
      setFotoTooltip({ referencia, url: emCache, carregando: false, erro: false, x, y });
      return;
    }
    setFotoTooltip({ referencia, url: null, carregando: true, erro: false, x, y });
    fetch(`/api/foto?ref=${encodeURIComponent(referencia)}`, { cache: 'no-store' })
      .then((r) => r.json())
      .then((data) => {
        const url = data?.url ?? null;
        cacheFotoRef.current.set(referencia, url);
        if (hoverFotoRef.current === referencia) {
          setFotoTooltip((atual) => (atual && atual.referencia === referencia ? { ...atual, url, carregando: false } : atual));
        }
      })
      .catch(() => {
        cacheFotoRef.current.set(referencia, null);
        if (hoverFotoRef.current === referencia) {
          setFotoTooltip((atual) => (atual && atual.referencia === referencia ? { ...atual, url: null, carregando: false } : atual));
        }
      });
  }

  function moverFotoRef(referencia: string, x: number, y: number) {
    setFotoTooltip((atual) => (atual && atual.referencia === referencia ? { ...atual, x, y } : atual));
  }

  function imagemFalhou(referencia: string) {
    setFotoTooltip((atual) => (atual && atual.referencia === referencia ? { ...atual, erro: true } : atual));
  }

  function esconderFotoRef() {
    hoverFotoRef.current = null;
    setFotoTooltip(null);
  }

  // Giro por dimensao do produto (grupo/linha/familia/status/colecao) - as
  // 5 vem juntas na consulta, trocar de aba so troca qual ja veio (sem
  // refazer a busca).
  const [dimensaoSelecionada, setDimensaoSelecionada] = useState<DimensaoGiro>('grupo');
  const [dadosPorDimensao, setDadosPorDimensao] = useState<Record<DimensaoGiro, RespostaDimensaoGiro | null>>({
    grupo: null, linha: null, familia: null, status: null, colecao: null,
  });

  // Filtro "giro maior que X" - texto cru do input (permite vazio = sem
  // filtro) ate clicar em Aplicar/Enter, pra nao refazer a busca a cada
  // digito.
  const [matrizGiroMinimo, setMatrizGiroMinimo] = useState('');
  // Mesmo padrao do giro minimo, mas pro "Meses FL" (ha quanto tempo a
  // referencia esta em oportunidade) - filtra a base INTEIRA antes de
  // paginar, igual giroMinimo.
  const [matrizMesesFLMinimo, setMatrizMesesFLMinimo] = useState('');

  // Filtro "oportunidade de desconto" - so dentro da pagina atual (o promo
  // de cada referencia so e buscado pra pagina carregada, mesmo padrao ja
  // usado pra preco/Meses FL): mostra so quem bate na regra da Sugestao
  // Campanha (percentualCampanha > 0) E ainda nao tem promo ativo nesse
  // nivel de desconto - ou seja, quem nao tem desconto nenhum mas poderia
  // ter, ou quem ja tem um desconto menor do que a regra sugere.
  // Dois flags separados (Atacado / Varejo): guarda os canais marcados -
  // '' (nenhum), 'atacado', 'varejo' ou 'atacado,varejo'. A cor entra se
  // tiver ganho em pelo menos um dos canais marcados.
  const [canaisOportunidade, setCanaisOportunidade] = useState('');
  const [manterDescontoAlto, setManterDescontoAlto] = useState(false);
  // Ref pra buscas disparadas no mesmo clique do checkbox (o state ainda nao atualizou).
  const manterDescontoAltoRef = useRef(false);
  // Mesmos parametros da ultima consulta de totais (filtros da tela) - o modal da tabela por loja os reaproveita.
  const paramsTotaisRef = useRef('');
  // Referencias "enviadas para 70%" (marcadas no modal, loja a loja; guardadas no banco)
  const [enviadas70, setEnviadas70] = useState<Enviada70[]>([]);
  const [modalEnviadas70Aberto, setModalEnviadas70Aberto] = useState(false);
  const [detalheFaixaLoja, setDetalheFaixaLoja] = useState<{
    cdLoja: number; nomeLoja: string; faixa: number; carregando: boolean; erro?: string; itens: DetalheFaixaItem[];
  } | null>(null);
  const [manterDescontoAltoAtacado, setManterDescontoAltoAtacado] = useState(false);
  const manterDescontoAltoAtacadoRef = useRef(false);
  const [simularMesesFL13, setSimularMesesFL13] = useState(false);
  const simularMesesFL13Ref = useRef(false);
  simularMesesFL13Ativo = simularMesesFL13;
  // Filtro "Mistas" / "Não mistas" ('' = todas, 'mistas' ou 'naoMistas') - o ref
  // espelha o estado pra buscarMatriz ler o valor novo no mesmo clique.
  const [tipoReferencia, setTipoReferencia] = useState('');
  const tipoReferenciaRef = useRef('');

  // Totais pros 2 cards acima da tabela (Estoque total e Valor do desconto
  // sugerido) - diferente do filtro acima (que so enxerga a pagina atual da
  // tabela), estes vem do backend ja somados em cima do FILTRO INTEIRO
  // (todas as paginas).
  const [totaisDescontoGiro, setTotaisDescontoGiro] = useState<TotaisDescontoGiro | null>(null);
  const [totaisDescontoCarregando, setTotaisDescontoCarregando] = useState(false);

  // Esconde/mostra as colunas de preco cheio (Fabrica/Atacado/Varejo) da
  // tabela - so visual, pra economizar espaco horizontal quando o usuario
  // ja sabe os valores e quer ver so Promo/Camp.
  const [mostrarPrecosCheios, setMostrarPrecosCheios] = useState(true);
  // Progresso da exportacao CSV (todas as paginas, uma linha por referencia+cor).
  const [exportandoCsv, setExportandoCsv] = useState<{ feito: number; total: number } | null>(null);

  // Detalhe por cor (expandir uma referencia pra ver o giro/preco/promo/
  // Meses FL de cada cor dela em vez de so a soma). Busca sob demanda, uma
  // referencia de cada vez, e fica em cache (nao busca de novo so por
  // recolher/expandir de novo).
  // Barra de rolagem horizontal extra ACIMA da tabela de giro, sincronizada
  // com a da tabela: a barra normal so aparece no fim da tabela (50 linhas
  // depois) e no Mac ainda fica escondida ate rolar.
  const tabelaGiroScrollRef = useRef<HTMLDivElement | null>(null);
  const barraTopoGiroRef = useRef<HTMLDivElement | null>(null);
  const [larguraTabelaGiro, setLarguraTabelaGiro] = useState(0);


  const [coresExpandidas, setCoresExpandidas] = useState<Set<string>>(new Set());
  const [coresPorReferencia, setCoresPorReferencia] = useState<Record<string, ItemMatrizGiro[]>>({});
  const [coresCarregando, setCoresCarregando] = useState<Set<string>>(new Set());

  useEffect(() => {
    const alvo = tabelaGiroScrollRef.current;
    if (!alvo) return;
    const medir = () => setLarguraTabelaGiro(alvo.scrollWidth);
    medir();
    const observador = new ResizeObserver(medir);
    observador.observe(alvo);
    const tabela = alvo.querySelector('table');
    if (tabela) observador.observe(tabela);
    return () => observador.disconnect();
  }, [matriz, matrizCarregando, coresExpandidas, coresPorReferencia, mostrarPrecosCheios]);

  // Tooltip da matriz com o calculo do giro (estoque / venda = giro) - o
  // atributo title nativo do navegador demora pra aparecer e alguns
  // usuarios nem percebem que existe, entao usa um balao proprio que segue
  // o mouse, igual ao dos graficos.
  const [tooltipCelula, setTooltipCelula] = useState<{ texto: string; x: number; y: number } | null>(null);
  const [regrasAbertas, setRegrasAbertas] = useState(false);

  useEffect(() => {
    fetch('/api/cmv-detalhado/empresas', { cache: 'no-store' })
      .then((r) => r.json())
      .then((data) => {
        const lista: EmpresaOpcao[] = data.empresas || [];
        setEmpresasDisponiveis(lista);
        // Restaura o filtro salvo da ultima visita, se houver - senao,
        // seleciona todas por padrao (mesmo padrao do DRE/DFC).
        const salvo = carregarFiltro<{
          mesReferencia: string; empresas: number[]; status: string[];
          linhas?: string[]; familias?: string[]; grupos?: string[]; colecoes?: string[]; referenciaBusca?: string;
        }>('giro_filtros');
        const validas = new Set(lista.map((e) => e.cdEmpresa));
        if (salvo) {
          if (salvo.mesReferencia) setMesReferencia(salvo.mesReferencia);
          // So aceita empresas que ainda existem na lista atual - uma
          // selecao salva antes (ex: um codigo que deixou de ser listado)
          // nao pode virar um pedido invalido pro backend.
          const empresasValidas = (salvo.empresas || []).filter((cd) => validas.has(cd));
          setEmpresasSelecionadas(new Set(empresasValidas.length > 0 ? empresasValidas : lista.map((e) => e.cdEmpresa)));
          if (salvo.status) setStatusSelecionados(new Set(salvo.status));
          if (salvo.linhas) setLinhasSelecionadas(new Set(salvo.linhas));
          if (salvo.familias) setFamiliasSelecionadas(new Set(salvo.familias));
          if (salvo.grupos) setGruposSelecionados(new Set(salvo.grupos));
          if (salvo.colecoes) setColecoesSelecionadas(new Set(salvo.colecoes));
          if (salvo.referenciaBusca) setReferenciaBuscaFiltro(salvo.referenciaBusca);
        } else {
          setEmpresasSelecionadas(new Set(lista.map((e) => e.cdEmpresa)));
        }
      })
      .catch((e) => console.error('Erro ao buscar empresas do giro:', e));

    fetch('/api/giro/status-produtos', { cache: 'no-store' })
      .then((r) => r.json())
      .then((data) => setStatusDisponiveis(data.status || []))
      .catch((e) => console.error('Erro ao buscar status de produto:', e));

    fetch('/api/giro/opcoes-filtro', { cache: 'no-store' })
      .then((r) => r.json())
      .then((data) => {
        setLinhasDisponiveis(data.linhas || []);
        setFamiliasDisponiveis(data.familias || []);
        setGruposDisponiveis(data.grupos || []);
        setColecoesDisponiveis(data.colecoes || []);
      })
      .catch((e) => console.error('Erro ao buscar opcoes de filtro do giro:', e));
  }, []);

  // Salva o filtro atual sempre que o usuario alterar mes, lojas, status ou
  // os filtros adicionais, pulando a primeira renderizacao pra nao
  // sobrescrever o que acabou de ser restaurado acima com os valores padrao.
  const primeiraRenderizacaoFiltroRef = useRef(true);
  useEffect(() => {
    if (primeiraRenderizacaoFiltroRef.current) {
      primeiraRenderizacaoFiltroRef.current = false;
      return;
    }
    salvarFiltro('giro_filtros', {
      mesReferencia,
      empresas: Array.from(empresasSelecionadas),
      status: Array.from(statusSelecionados),
      linhas: Array.from(linhasSelecionadas),
      familias: Array.from(familiasSelecionadas),
      grupos: Array.from(gruposSelecionados),
      colecoes: Array.from(colecoesSelecionadas),
      referenciaBusca: referenciaBuscaFiltro,
    });
  }, [mesReferencia, empresasSelecionadas, statusSelecionados, linhasSelecionadas, familiasSelecionadas, gruposSelecionados, colecoesSelecionadas, referenciaBuscaFiltro]);

  async function buscarSnapshot(mesRef: string, empresasParam: string, statusParam: string) {
    try {
      const params = new URLSearchParams({ mesReferencia: mesRef, empresas: empresasParam });
      if (statusParam) params.set('status', statusParam);
      const response = await fetch(`/api/giro/dados?${params.toString()}`, { cache: 'no-store' });
      const data = await response.json();
      // !response.ok cobre qualquer erro do backend, nao so o formato
      // {error: ...} - o FastAPI usa {detail: ...} - sem isso, um erro
      // (ex: empresa invalida) virava "dados" com formato errado e
      // quebrava a tela ao tentar renderizar.
      if (!response.ok || data.error) {
        setErro(`Erro do backend: ${data.detail || data.error || 'Erro desconhecido'}`);
        return;
      }
      setDados(data);
    } catch (error) {
      console.error('Erro ao buscar giro:', error);
      setErro('Erro ao buscar os dados de giro.');
    }
  }

  // Nao consulta sozinho ao abrir a tela - so no clique em "Consultar".
  // Filtros adicionais por classificacao (Linha/Familia/Grupo/Colecao +
  // busca por referencia) - sempre os mesmos pra matriz e totais-desconto,
  // lidos direto do estado (nao precisam ser passados pelos ~9 pontos que
  // chamam buscarMatriz, so entram quando o usuario clica "Consultar" de
  // novo com os dropdowns mudados).
  function aplicarFiltrosCategoriaParams(params: URLSearchParams) {
    if (linhasSelecionadas.size > 0) params.set('linha', Array.from(linhasSelecionadas).join(','));
    if (familiasSelecionadas.size > 0) params.set('familia', Array.from(familiasSelecionadas).join(','));
    if (gruposSelecionados.size > 0) params.set('grupo', Array.from(gruposSelecionados).join(','));
    if (colecoesSelecionadas.size > 0) params.set('colecao', Array.from(colecoesSelecionadas).join(','));
    if (referenciaBuscaFiltro.trim()) params.set('referenciaBusca', referenciaBuscaFiltro.trim());
    if (tipoReferenciaRef.current) params.set('tipoReferencia', tipoReferenciaRef.current);
  }

  async function buscarMatriz(
    mesRef: string,
    empresasParam: string,
    pagina: number,
    ordenarPor: string,
    ordem: 'asc' | 'desc',
    giroMinimo: string,
    statusParam: string,
    filtroDimensao: { dimensao: DimensaoGiro; categoria: string } | null = null,
    oportunidadeDesconto: string = canaisOportunidade,
    mesesFLMinimo: string = matrizMesesFLMinimo
  ) {
    setMatrizCarregando(true);
    try {
      const params = new URLSearchParams({
        mesReferencia: mesRef,
        empresas: empresasParam,
        pagina: String(pagina),
        porPagina: String(MATRIZ_POR_PAGINA),
        ordenarPor,
        ordem,
      });
      const giroMinimoNum = Number(giroMinimo.trim().replace(',', '.'));
      if (giroMinimo.trim() !== '' && !Number.isNaN(giroMinimoNum)) {
        params.set('giroMinimo', String(giroMinimoNum));
      }
      if (filtroDimensao) {
        params.set('dimensaoFiltro', filtroDimensao.dimensao);
        params.set('categoriaFiltro', filtroDimensao.categoria);
      }
      if (statusParam) {
        params.set('status', statusParam);
      }
      if (oportunidadeDesconto) {
        params.set('oportunidadeDesconto', 'true');
        params.set('canaisDesconto', oportunidadeDesconto);
      }
      const mesesFLMinimoNum = Number(mesesFLMinimo.trim());
      if (mesesFLMinimo.trim() !== '' && !Number.isNaN(mesesFLMinimoNum)) {
        params.set('mesesFLMinimo', String(mesesFLMinimoNum));
      }
      aplicarFiltrosCategoriaParams(params);
      if (manterDescontoAltoRef.current) params.set('manterDescontoAlto', 'true');
      if (manterDescontoAltoAtacadoRef.current) params.set('manterDescontoAltoAtacado', 'true');
      if (simularMesesFL13Ref.current) params.set('simularMesesFL13', 'true');
      const response = await fetch(`/api/giro/matriz-produtos?${params.toString()}`, { cache: 'no-store' });
      const data = await response.json();
      if (!response.ok || data.error) {
        setErro(`Erro do backend: ${data.detail || data.error || 'Erro desconhecido'}`);
        return;
      }
      setMatriz(data);
      setMatrizPagina(pagina);
      buscarVendaMensalReferencias(mesRef, empresasParam, (data.itens || []).map((i: ItemMatrizGiro) => i.referencia), statusParam);
      buscarTotaisDescontoGiro(mesRef, empresasParam, giroMinimo, statusParam, filtroDimensao, oportunidadeDesconto, mesesFLMinimo);
      // Filtro mudou - o detalhe por cor que ja estava em cache nao vale
      // mais (empresa/mes/status podem ter mudado o giro/preco de cada cor).
      setCoresExpandidas(new Set());
      setCoresPorReferencia({});
    } catch (error) {
      console.error('Erro ao buscar matriz de giro:', error);
      setErro('Erro ao buscar a matriz por loja.');
    } finally {
      setMatrizCarregando(false);
    }
  }

  // Totais pros 2 cards acima da tabela (Estoque total e Valor do desconto
  // sugerido) - em cima do FILTRO INTEIRO (todas as paginas). Busca preco/
  // promo de todas as referencias do filtro no backend - mais pesado, por
  // isso e uma consulta separada, disparada so quando o filtro muda (mesmos
  // momentos que buscarMatriz), nao em todo render.
  async function buscarTotaisDescontoGiro(
    mesRef: string,
    empresasParam: string,
    giroMinimo: string,
    statusParam: string,
    filtroDimensao: { dimensao: DimensaoGiro; categoria: string } | null,
    oportunidadeDesconto: string,
    mesesFLMinimo: string = matrizMesesFLMinimo
  ) {
    setTotaisDescontoCarregando(true);
    try {
      const params = new URLSearchParams({ mesReferencia: mesRef, empresas: empresasParam });
      const giroMinimoNum = Number(giroMinimo.trim().replace(',', '.'));
      if (giroMinimo.trim() !== '' && !Number.isNaN(giroMinimoNum)) {
        params.set('giroMinimo', String(giroMinimoNum));
      }
      if (filtroDimensao) {
        params.set('dimensaoFiltro', filtroDimensao.dimensao);
        params.set('categoriaFiltro', filtroDimensao.categoria);
      }
      if (statusParam) {
        params.set('status', statusParam);
      }
      if (oportunidadeDesconto) {
        params.set('oportunidadeDesconto', 'true');
        params.set('canaisDesconto', oportunidadeDesconto);
      }
      const mesesFLMinimoNum = Number(mesesFLMinimo.trim());
      if (mesesFLMinimo.trim() !== '' && !Number.isNaN(mesesFLMinimoNum)) {
        params.set('mesesFLMinimo', String(mesesFLMinimoNum));
      }
      aplicarFiltrosCategoriaParams(params);
      if (manterDescontoAltoRef.current) params.set('manterDescontoAlto', 'true');
      if (manterDescontoAltoAtacadoRef.current) params.set('manterDescontoAltoAtacado', 'true');
      if (simularMesesFL13Ref.current) params.set('simularMesesFL13', 'true');
      paramsTotaisRef.current = params.toString();
      const response = await fetch(`/api/giro/totais-desconto?${params.toString()}`, { cache: 'no-store' });
      const data = await response.json();
      if (response.ok && !data.error) {
        setTotaisDescontoGiro(data);
      }
    } catch (error) {
      console.error('Erro ao buscar totais de desconto do giro:', error);
    } finally {
      setTotaisDescontoCarregando(false);
    }
  }

  // Refaz so a consulta de totais (mesmos filtros da ultima consulta) pra tabela por loja refletir as marcacoes para 70%.
  const recarregarTotaisPorMarcacao = async () => {
    if (!paramsTotaisRef.current) return;
    setTotaisDescontoCarregando(true);
    try {
      const response = await fetch(`/api/giro/totais-desconto?${paramsTotaisRef.current}`, { cache: 'no-store' });
      const data = await response.json();
      if (response.ok && !data.error) setTotaisDescontoGiro(data);
    } catch (e) {
      console.error('Erro ao atualizar a tabela por loja:', e);
    } finally {
      setTotaisDescontoCarregando(false);
    }
  };

  const carregarEnviadas70 = async () => {
    try {
      const r = await fetch('/api/giro/enviadas-70', { cache: 'no-store' });
      const j = await r.json();
      if (r.ok && Array.isArray(j.itens)) setEnviadas70(j.itens);
    } catch (e) {
      console.error('Erro ao buscar as referências enviadas para 70%:', e);
    }
  };
  useEffect(() => { carregarEnviadas70(); }, []);

  const canalDaLoja = (cdLoja: number) => (cdLoja === 2 ? 'atacado' : 'varejo');
  const chaveEnviada = (referencia: string, cor: string | null | undefined, canal: string) => `${referencia}|${cor ?? ''}|${canal}`;
  const chavesEnviadas = new Set(enviadas70.map((e) => chaveEnviada(e.referencia, e.cor, e.canal)));

  function itemParaEnvio(i: DetalheFaixaItem, cdLoja: number, nomeLoja: string) {
    return {
      referencia: i.referencia, cor: i.cor ?? '', canal: canalDaLoja(cdLoja), nome: i.nome, loja_origem: nomeLoja, mes_referencia: mesReferencia,
      estoque_rede: i.estoqueRede ?? i.estoque, preco_cheio: i.precoCheio ?? null, preco_campanha: i.precoCampanha ?? null,
      preco_70: i.preco70 ?? null, pct_campanha: i.pctCampanha,
    };
  }

  // Marca/desmarca no modal da loja e guarda (ou tira) da lista de enviadas para 70%.
  async function alternarEnviada70(itens: DetalheFaixaItem[], marcar: boolean) {
    if (!detalheFaixaLoja || itens.length === 0) return;
    const { cdLoja, nomeLoja } = detalheFaixaLoja;
    try {
      if (marcar) {
        await fetch('/api/giro/enviadas-70', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ itens: itens.map((i) => itemParaEnvio(i, cdLoja, nomeLoja)) }),
        });
      } else {
        await fetch('/api/giro/enviadas-70/remover', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ itens: itens.map((i) => ({ referencia: i.referencia, cor: i.cor ?? '', canal: canalDaLoja(cdLoja) })) }),
        });
      }
    } catch (e) {
      console.error('Erro ao guardar a seleção para 70%:', e);
    }
    await carregarEnviadas70();
    recarregarTotaisPorMarcacao();
  }

  async function removerEnviada70(e: Enviada70) {
    await fetch(`/api/giro/enviadas-70?referencia=${encodeURIComponent(e.referencia)}&cor=${encodeURIComponent(e.cor)}&canal=${e.canal}`, { method: 'DELETE' });
    await carregarEnviadas70();
    recarregarTotaisPorMarcacao();
  }

  async function limparEnviadas70() {
    if (!window.confirm('Limpar toda a lista de referências enviadas para 70%?')) return;
    await fetch('/api/giro/enviadas-70?todas=true', { method: 'DELETE' });
    await carregarEnviadas70();
    recarregarTotaisPorMarcacao();
  }

  function baixarCsvEnviadas70() {
    const linhas = [['Referência', 'Descrição', 'Cor', 'Canal', 'Marcada na loja', 'Estoque rede', 'Preço cheio', 'Preço campanha', 'Preço a 70%', 'Dif. por peça', 'Impacto R$']];
    const n2 = (v: number | null) => (v == null ? '' : v.toFixed(2).replace('.', ','));
    for (const e of enviadas70) linhas.push([e.referencia, e.nome ?? '', e.cor, e.canal, e.lojaOrigem ?? '', String(e.estoqueRede).replace('.', ','), n2(e.precoCheio), n2(e.precoCampanha), n2(e.preco70), n2(e.difPeca), n2(e.impacto)]);
    const csv = '\uFEFF' + linhas.map((l) => l.map((c) => `"${c.replace(/"/g, '""')}"`).join(';')).join('\n');
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url; a.download = 'giro-enviadas-para-70.csv'; a.click();
    URL.revokeObjectURL(url);
  }

  // Clique numa quantidade da tabela "Qtd novo por loja": mostra as referencias/cores que a formam.
  async function abrirDetalheFaixaLoja(cdLoja: number, nomeLoja: string, faixa: number) {
    setDetalheFaixaLoja({ cdLoja, nomeLoja, faixa, carregando: true, itens: [] });
    try {
      const params = new URLSearchParams(paramsTotaisRef.current);
      params.set('detalheLoja', String(cdLoja));
      params.set('detalheFaixa', String(faixa));
      const response = await fetch(`/api/giro/totais-desconto?${params.toString()}`, { cache: 'no-store' });
      const data = await response.json();
      if (!response.ok || data.error) throw new Error(data.detail || data.error || 'Erro ao buscar o detalhe');
      setDetalheFaixaLoja((prev) => (prev ? { ...prev, carregando: false, itens: data.detalheCelula ?? [] } : prev));
    } catch (e) {
      setDetalheFaixaLoja((prev) => (prev ? { ...prev, carregando: false, erro: e instanceof Error ? e.message : 'Erro ao buscar o detalhe' } : prev));
    }
  }

  function baixarCsvDetalheFaixa() {
    if (!detalheFaixaLoja) return;
    const linhas = [['Referência', 'Descrição', 'Cor', 'Estoque loja', 'Estoque rede', 'Desconto atual %', 'Campanha %', 'Preço campanha', 'Preço a 70%', 'Impacto R$', 'Giro', 'Meses FL', 'Regra', 'Mista']];
    for (const i of detalheFaixaLoja.itens) {
      linhas.push([i.referencia, i.nome, i.cor ?? '', String(i.estoque).replace('.', ','), String(i.estoqueRede ?? i.estoque).replace('.', ','), String(i.descontoAtual).replace('.', ','), String(i.pctCampanha), i.precoCampanha == null ? '' : i.precoCampanha.toFixed(2).replace('.', ','), i.preco70 == null ? '' : i.preco70.toFixed(2).replace('.', ','), i.precoCampanha == null || i.preco70 == null ? '' : ((i.precoCampanha - i.preco70) * (i.estoqueRede ?? i.estoque)).toFixed(2).replace('.', ','), i.giro === null ? '' : i.giro.toFixed(2).replace('.', ','), i.mesesFL === null ? '' : String(i.mesesFL), String(i.regra), i.mista ? 'sim' : 'não']);
    }
    const csv = '\uFEFF' + linhas.map((l) => l.map((c) => `"${c.replace(/"/g, '""')}"`).join(';')).join('\n');
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `giro-${detalheFaixaLoja.nomeLoja}-${detalheFaixaLoja.faixa === 0 ? 'sem-promocao' : `${detalheFaixaLoja.faixa}pct`}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  // Busca a venda mes a mes so das referencias que estao na pagina atual
  // (mesmo padrao "so o que esta na tela" ja usado pra preco/promo/Meses
  // FL) - so enriquece o tooltip do giro, nao bloqueia o carregamento da
  // matriz nem trava a tela se falhar.
  async function buscarVendaMensalReferencias(mesRef: string, empresasParam: string, referencias: string[], statusParam: string) {
    if (referencias.length === 0) {
      setVendaMensalPorReferencia({});
      return;
    }
    try {
      const params = new URLSearchParams({
        referencias: referencias.join(','),
        empresas: empresasParam,
        mesReferencia: mesRef,
      });
      if (statusParam) {
        params.set('status', statusParam);
      }
      const response = await fetch(`/api/giro/venda-mensal-referencias?${params.toString()}`, { cache: 'no-store' });
      const data = await response.json();
      if (response.ok && !data.error) {
        setVendaMensalPorReferencia(data);
      }
    } catch (error) {
      console.error('Erro ao buscar venda mensal por referência:', error);
    }
  }

  // Expande/recolhe o detalhe por cor de uma referencia. So busca na API na
  // primeira vez que abre (fica em cache em coresPorReferencia) - abrir e
  // fechar de novo so usa o que ja foi buscado.
  async function toggleExpandirCores(referencia: string) {
    setCoresExpandidas((prev) => {
      const novo = new Set(prev);
      if (novo.has(referencia)) novo.delete(referencia);
      else novo.add(referencia);
      return novo;
    });

    if (coresPorReferencia[referencia]) return;

    setCoresCarregando((prev) => new Set(prev).add(referencia));
    try {
      const params = new URLSearchParams({
        referencia,
        mesReferencia,
        empresas: empresasParaMatriz(),
      });
      const statusParam = Array.from(statusSelecionados).join(',');
      if (statusParam) {
        params.set('status', statusParam);
      }
      // Os mesmos filtros da tabela valem no detalhe por cor - a linha-pai
      // entra no filtro quando ALGUMA cor dela bate na regra, entao
      // expandir tem que mostrar justamente quais cores sao essas, nao a
      // referencia inteira (pedido explicito do usuario).
      const giroMinimoNum = Number(matrizGiroMinimo.trim().replace(',', '.'));
      if (matrizGiroMinimo.trim() !== '' && !Number.isNaN(giroMinimoNum)) {
        params.set('giroMinimo', String(giroMinimoNum));
      }
      const mesesFLMinimoNum = Number(matrizMesesFLMinimo.trim());
      if (matrizMesesFLMinimo.trim() !== '' && !Number.isNaN(mesesFLMinimoNum)) {
        params.set('mesesFLMinimo', String(mesesFLMinimoNum));
      }
      if (canaisOportunidade) {
        params.set('oportunidadeDesconto', 'true');
        params.set('canaisDesconto', canaisOportunidade);
      }
      if (manterDescontoAltoRef.current) params.set('manterDescontoAlto', 'true');
      if (manterDescontoAltoAtacadoRef.current) params.set('manterDescontoAltoAtacado', 'true');
      if (simularMesesFL13Ref.current) params.set('simularMesesFL13', 'true');
      if (colecoesSelecionadas.size > 0) params.set('colecao', Array.from(colecoesSelecionadas).join(','));
      const response = await fetch(`/api/giro/matriz-produtos/cores?${params.toString()}`, { cache: 'no-store' });
      const data = await response.json();
      if (response.ok && !data.error) {
        setCoresPorReferencia((prev) => ({ ...prev, [referencia]: data.itens || [] }));
      }
    } catch (error) {
      console.error('Erro ao buscar detalhe por cor:', error);
    } finally {
      setCoresCarregando((prev) => {
        const novo = new Set(prev);
        novo.delete(referencia);
        return novo;
      });
    }
  }

  // Busca as 5 dimensoes juntas (paralelo) - trocar de aba depois so troca
  // qual delas ja veio, sem refazer a busca a cada clique.
  // Giro por loja recalculado pra uma categoria especifica (filtro cruzado:
  // clicou numa barra do grafico "por dimensao") - separado de `dados`
  // (que alimenta os cards consolidados/recalculo e NAO deve mudar so
  // porque o usuario clicou numa categoria). null = sem filtro de
  // dimensao ativo, o grafico de loja usa itensPorEstoqueDesc normal.
  const [giroPorLojaFiltrado, setGiroPorLojaFiltrado] = useState<ItemGiro[] | null>(null);

  async function buscarGiroPorLoja(mesRef: string, empresasParam: string, filtroDimensao: { dimensao: DimensaoGiro; categoria: string } | null) {
    if (!filtroDimensao) {
      setGiroPorLojaFiltrado(null);
      return;
    }
    try {
      const params = new URLSearchParams({
        mesReferencia: mesRef,
        empresas: empresasParam,
        dimensaoFiltro: filtroDimensao.dimensao,
        categoriaFiltro: filtroDimensao.categoria,
      });
      const response = await fetch(`/api/giro/por-loja?${params.toString()}`, { cache: 'no-store' });
      const data = await response.json();
      if (!response.ok || data.error) return;
      setGiroPorLojaFiltrado(data.itens || []);
    } catch (error) {
      console.error('Erro ao buscar giro por loja (filtro cruzado):', error);
    }
  }

  async function buscarDimensoes(mesRef: string, empresasParam: string) {
    try {
      const respostas = await Promise.all(
        DIMENSOES_GIRO.map((d) => {
          const params = new URLSearchParams({ dimensao: d.chave, mesReferencia: mesRef, empresas: empresasParam });
          return fetch(`/api/giro/por-dimensao?${params.toString()}`, { cache: 'no-store' }).then((r) => r.json());
        })
      );
      const novosDados: Record<DimensaoGiro, RespostaDimensaoGiro | null> = {
        grupo: null, linha: null, familia: null, status: null, colecao: null,
      };
      DIMENSOES_GIRO.forEach((d, i) => {
        if (!respostas[i].error && !respostas[i].detail) {
          novosDados[d.chave] = respostas[i];
        }
      });
      setDadosPorDimensao(novosDados);
    } catch (error) {
      console.error('Erro ao buscar giro por dimensão:', error);
    }
  }

  function consultar() {
    if (empresasSelecionadas.size === 0) {
      setErro('Selecione pelo menos uma loja/fábrica.');
      return;
    }
    setErro(null);
    setCarregandoInicial(true);
    const empresasParam = Array.from(empresasSelecionadas).join(',');
    buscarSnapshot(mesReferencia, empresasParam, Array.from(statusSelecionados).join(','))
      .then(() => setConsultaExecutada(true))
      .finally(() => setCarregandoInicial(false));
    setMatrizOrdenarPor('total');
    setMatrizOrdem('desc');
    setFiltroDimensaoMatriz(null);
    setFiltroLojaMatriz(null);
    setGiroPorLojaFiltrado(null);
    buscarMatriz(mesReferencia, empresasParam, 1, 'total', 'desc', matrizGiroMinimo, Array.from(statusSelecionados).join(','), null);
    buscarDimensoes(mesReferencia, empresasParam);
  }

  // Clique numa barra do grafico "Giro por loja e fabrica" - filtra a
  // tabela "Giro por referencia e loja" pra essa loja E recalcula o
  // grafico "por dimensao" so com os dados dela (filtro cruzado) - sem
  // nenhum dos dois graficos perder barras, so a clicada muda de cor.
  // Clicar de novo na mesma barra remove o filtro. Combina com o filtro de
  // dimensao se ja tiver um ativo (mostra "sutia da Iguatemi", por
  // exemplo, quando os dois estao selecionados).
  function filtrarPorLojaGrafico(cdEmpresa: string | number) {
    const cd = Number(cdEmpresa);
    if (Number.isNaN(cd)) return;
    const novoFiltro = filtroLojaMatriz === cd ? null : cd;
    setFiltroLojaMatriz(novoFiltro);
    const empresasParam = novoFiltro !== null ? String(novoFiltro) : Array.from(empresasSelecionadas).join(',');
    buscarMatriz(mesReferencia, empresasParam, 1, matrizOrdenarPor, matrizOrdem, matrizGiroMinimo, Array.from(statusSelecionados).join(','), filtroDimensaoMatriz);
    buscarDimensoes(mesReferencia, empresasParam);
  }

  function trocarPaginaMatriz(novaPagina: number) {
    buscarMatriz(mesReferencia, empresasParaMatriz(), novaPagina, matrizOrdenarPor, matrizOrdem, matrizGiroMinimo, Array.from(statusSelecionados).join(','), filtroDimensaoMatriz);
  }

  // Exporta CSV da matriz INTEIRA (todas as paginas do filtro atual), uma
  // linha por referencia + cor, com a regra de campanha aplicada em cada uma
  // (pedido explicito do usuario). Reusa os mesmos filtros/ordenacao da tela
  // e as mesmas funcoes de regra/preco (identificarRegraCampanha,
  // calcularPrecoCampanha...), entao o CSV nunca diverge do que a tabela
  // mostra ao expandir a referencia.
  async function exportarMatrizCsv() {
    if (!matriz || exportandoCsv) return;
    const mesRef = mesReferencia;
    const empresasParam = empresasParaMatriz();
    const statusParam = Array.from(statusSelecionados).join(',');
    setExportandoCsv({ feito: 0, total: 0 });
    try {
      // 1) Todas as referencias do filtro (paginas de MATRIZ_POR_PAGINA).
      const referencias: ItemMatrizGiro[] = [];
      let totalPaginas = 1;
      for (let pagina = 1; pagina <= totalPaginas; pagina++) {
        const params = new URLSearchParams({
          mesReferencia: mesRef, empresas: empresasParam, pagina: String(pagina), porPagina: String(MATRIZ_POR_PAGINA),
          ordenarPor: matrizOrdenarPor, ordem: matrizOrdem,
        });
        const giroMinimoNum = Number(matrizGiroMinimo.trim().replace(',', '.'));
        if (matrizGiroMinimo.trim() !== '' && !Number.isNaN(giroMinimoNum)) params.set('giroMinimo', String(giroMinimoNum));
        if (filtroDimensaoMatriz) {
          params.set('dimensaoFiltro', filtroDimensaoMatriz.dimensao);
          params.set('categoriaFiltro', filtroDimensaoMatriz.categoria);
        }
        if (statusParam) params.set('status', statusParam);
        if (canaisOportunidade) {
          params.set('oportunidadeDesconto', 'true');
          params.set('canaisDesconto', canaisOportunidade);
        }
        const mesesFLNum = Number(matrizMesesFLMinimo.trim());
        if (matrizMesesFLMinimo.trim() !== '' && !Number.isNaN(mesesFLNum)) params.set('mesesFLMinimo', String(mesesFLNum));
        aplicarFiltrosCategoriaParams(params);
        if (manterDescontoAltoRef.current) params.set('manterDescontoAlto', 'true');
        if (manterDescontoAltoAtacadoRef.current) params.set('manterDescontoAltoAtacado', 'true');
        if (simularMesesFL13Ref.current) params.set('simularMesesFL13', 'true');
        const resp = await fetch(`/api/giro/matriz-produtos?${params.toString()}`, { cache: 'no-store' });
        const data = await resp.json();
        if (!resp.ok || data.error) throw new Error(data.detail || data.error || 'Erro ao buscar a matriz');
        referencias.push(...(data.itens || []));
        totalPaginas = data.totalPaginas || 1;
      }
      setExportandoCsv({ feito: 0, total: referencias.length });

      // 2) Cores de cada referencia (mesmo endpoint/filtros do expandir), em
      // paralelo limitado pra nao derrubar o backend.
      const coresPorRef: Record<string, ItemMatrizGiro[]> = {};
      let proximo = 0;
      let feitos = 0;
      const trabalhador = async () => {
        while (proximo < referencias.length) {
          const ref = referencias[proximo++];
          const params = new URLSearchParams({ referencia: ref.referencia, mesReferencia: mesRef, empresas: empresasParam });
          if (statusParam) params.set('status', statusParam);
          const giroMinimoNum = Number(matrizGiroMinimo.trim().replace(',', '.'));
          if (matrizGiroMinimo.trim() !== '' && !Number.isNaN(giroMinimoNum)) params.set('giroMinimo', String(giroMinimoNum));
          const mesesFLNum = Number(matrizMesesFLMinimo.trim());
          if (matrizMesesFLMinimo.trim() !== '' && !Number.isNaN(mesesFLNum)) params.set('mesesFLMinimo', String(mesesFLNum));
          if (canaisOportunidade) {
            params.set('oportunidadeDesconto', 'true');
            params.set('canaisDesconto', canaisOportunidade);
          }
          if (manterDescontoAltoRef.current) params.set('manterDescontoAlto', 'true');
          if (manterDescontoAltoAtacadoRef.current) params.set('manterDescontoAltoAtacado', 'true');
          if (simularMesesFL13Ref.current) params.set('simularMesesFL13', 'true');
          if (colecoesSelecionadas.size > 0) params.set('colecao', Array.from(colecoesSelecionadas).join(','));
          const resp = await fetch(`/api/giro/matriz-produtos/cores?${params.toString()}`, { cache: 'no-store' });
          const data = await resp.json();
          if (!resp.ok || data.error) throw new Error(data.detail || data.error || `Erro ao buscar as cores de ${ref.referencia}`);
          coresPorRef[ref.referencia] = data.itens || [];
          feitos++;
          setExportandoCsv({ feito: feitos, total: referencias.length });
        }
      };
      await Promise.all(Array.from({ length: 5 }, () => trabalhador()));

      // 3) Monta o CSV (separador ; e BOM, pra abrir direto no Excel pt-BR).
      const num = (v: number | null | undefined) => (v === null || v === undefined ? '' : String(v).replace('.', ','));
      const preco = (v: number | null | undefined) => (v === null || v === undefined ? '' : v.toFixed(2).replace('.', ','));
      const esc = (v: string) => (/[;"\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
      const cab = [
        'Referência', 'Produto', 'Cor', 'Meses FL', 'Giro', 'Fábrica', 'Atacado', 'Varejo', 'Promo Atac', 'Promo Var',
        'Camp Atac (%)', 'Camp Atac', 'Camp Var (%)', 'Camp Var', 'Regra aplicada', 'Descrição da regra',
        'Desc. atual Atac (regras 3/4/5)', 'Desc. atual Var (regras 3/4/5)',
      ];
      const linhas: string[][] = [];
      for (const ref of referencias) {
        for (const item of coresPorRef[ref.referencia] ?? []) {
          const regra = regraDoItem(item);
          const promoAtac = item.promocoes?.find((p) => p.tipo === 'Atacado');
          const promoVar = item.promocoes?.find((p) => p.tipo === 'Varejo');
          const pctAtac = percentualCampanhaAtacado(regra, item.precoAtacado, promoAtac, item.precoCheioFallbackAtacado, item.temCorSemMesesFL ? null : item.descontoAtualRegraAtacado, manterDescontoAltoAtacado);
          const pctVar = percentualCampanhaVarejo(regra, item.precoVarejo, promoVar, item.precoCheioFallbackVarejo, item.temCorSemMesesFL ? null : item.descontoAtualRegraVarejo, manterDescontoAlto);
          const cheioAtac = precoCheioCanal(item.precoAtacado, promoAtac, item.precoCheioFallbackAtacado);
          const cheioVar = precoCheioCanal(item.precoVarejo, promoVar, item.precoCheioFallbackVarejo);
          const campAtac = calcularPrecoCampanha(cheioAtac, pctAtac);
          const campVar = calcularPrecoCampanha(cheioVar, pctVar);
          linhas.push([
            ref.referencia, ref.nome, item.cor ?? item.nome ?? '', num(item.mesesOportunidade), item.giroTotal === null ? '' : item.giroTotal.toFixed(2).replace('.', ','),
            preco(item.precoFabrica), preco(item.precoAtacado), preco(item.precoVarejo), preco(promoAtac?.precoPromo), preco(promoVar?.precoPromo),
            String(pctAtac), campAtac !== null ? preco(campAtac) : (pctAtac > 0 && cheioAtac === null ? 'sem preço cheio' : ''),
            String(pctVar), campVar !== null ? preco(campVar) : (pctVar > 0 && cheioVar === null ? 'sem preço cheio' : ''),
            String(regra), DESCRICAO_REGRA_CAMPANHA[regra],
            REGRAS_ESCADA_GIRO_ALTO.has(regra) ? `${descontoAtualRegraCanal(item, 'Atacado', promoAtac).toFixed(2).replace('.', ',')}%` : '',
            REGRAS_ESCADA_GIRO_ALTO.has(regra) ? `${descontoAtualRegraCanal(item, 'Varejo', promoVar).toFixed(2).replace('.', ',')}%` : '',
          ]);
        }
      }
      const csv = '\uFEFF' + [cab, ...linhas].map((l) => l.map(esc).join(';')).join('\r\n');
      const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8;' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `giro-referencia-cor-${mesRef}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      console.error('Erro ao exportar CSV do giro:', e);
      setErro(`Erro ao exportar o CSV: ${e instanceof Error ? e.message : 'erro desconhecido'}`);
    } finally {
      setExportandoCsv(null);
    }
  }

  // Clicar numa coluna ja ordenada inverte o sentido; numa coluna nova,
  // comeca ascendente. Sempre volta pra pagina 1 (a ordenacao e da base
  // inteira, nao so da pagina atual).
  function ordenarMatrizPor(coluna: string) {
    const novoOrdem: 'asc' | 'desc' = matrizOrdenarPor === coluna && matrizOrdem === 'asc' ? 'desc' : 'asc';
    setMatrizOrdenarPor(coluna);
    setMatrizOrdem(novoOrdem);
    buscarMatriz(mesReferencia, empresasParaMatriz(), 1, coluna, novoOrdem, matrizGiroMinimo, Array.from(statusSelecionados).join(','), filtroDimensaoMatriz);
  }

  // Aplica o filtro "giro maior que X" digitado - volta pra pagina 1
  // mantendo a ordenacao atual.
  function aplicarFiltroGiroMinimo() {
    buscarMatriz(mesReferencia, empresasParaMatriz(), 1, matrizOrdenarPor, matrizOrdem, matrizGiroMinimo, Array.from(statusSelecionados).join(','), filtroDimensaoMatriz);
  }

  function limparFiltroGiroMinimo() {
    setMatrizGiroMinimo('');
    buscarMatriz(mesReferencia, empresasParaMatriz(), 1, matrizOrdenarPor, matrizOrdem, '', Array.from(statusSelecionados).join(','), filtroDimensaoMatriz);
  }

  function aplicarFiltroMesesFLMinimo() {
    buscarMatriz(mesReferencia, empresasParaMatriz(), 1, matrizOrdenarPor, matrizOrdem, matrizGiroMinimo, Array.from(statusSelecionados).join(','), filtroDimensaoMatriz, canaisOportunidade, matrizMesesFLMinimo);
  }

  function limparFiltroMesesFLMinimo() {
    setMatrizMesesFLMinimo('');
    buscarMatriz(mesReferencia, empresasParaMatriz(), 1, matrizOrdenarPor, matrizOrdem, matrizGiroMinimo, Array.from(statusSelecionados).join(','), filtroDimensaoMatriz, canaisOportunidade, '');
  }

  // Clique numa barra do grafico "Giro por dimensao" - filtra a tabela de
  // referencia/loja por essa categoria E recalcula o grafico "por loja e
  // fabrica" so com produtos dessa categoria (filtro cruzado), usando
  // TODAS as lojas selecionadas no topo (nao so a que estiver com filtro
  // de loja ativo - esse so destaca a cor, o grafico de loja sempre mostra
  // todas as lojas). Clicar de novo na mesma categoria (ou no botao
  // "Limpar filtro") remove o filtro.
  function filtrarMatrizPorDimensao(dimensao: DimensaoGiro, categoria: string | number) {
    const categoriaStr = String(categoria);
    const novoFiltro = filtroDimensaoMatriz?.dimensao === dimensao && filtroDimensaoMatriz?.categoria === categoriaStr
      ? null
      : { dimensao, categoria: categoriaStr };
    setFiltroDimensaoMatriz(novoFiltro);
    buscarMatriz(mesReferencia, empresasParaMatriz(), 1, matrizOrdenarPor, matrizOrdem, matrizGiroMinimo, Array.from(statusSelecionados).join(','), novoFiltro);
    buscarGiroPorLoja(mesReferencia, Array.from(empresasSelecionadas).join(','), novoFiltro);
  }

  function limparFiltroDimensaoMatriz() {
    setFiltroDimensaoMatriz(null);
    buscarMatriz(mesReferencia, empresasParaMatriz(), 1, matrizOrdenarPor, matrizOrdem, matrizGiroMinimo, Array.from(statusSelecionados).join(','), null);
    setGiroPorLojaFiltrado(null);
  }

  function limparFiltroLojaMatriz() {
    setFiltroLojaMatriz(null);
    buscarMatriz(mesReferencia, Array.from(empresasSelecionadas).join(','), 1, matrizOrdenarPor, matrizOrdem, matrizGiroMinimo, Array.from(statusSelecionados).join(','), filtroDimensaoMatriz);
    buscarDimensoes(mesReferencia, Array.from(empresasSelecionadas).join(','));
  }

  function indicadorOrdenacao(coluna: string): string {
    if (matrizOrdenarPor !== coluna) return '';
    return matrizOrdem === 'asc' ? ' ↑' : ' ↓';
  }

  async function calcularFaltantes() {
    if (!dados || dados.empresasFaltantes.length === 0) return;
    setRecalculando(true);
    setErro(null);
    const faltantes = dados.empresasFaltantes.map((e) => e.cdEmpresa);
    setProgressoCalculo({ atual: 0, total: faltantes.length });
    try {
      // Calcula uma empresa de cada vez, com progresso - cada uma leva uns
      // segundos a ~40s (fabrica e a mais pesada), dependendo do quanto a
      // parte de venda (view lenta) pesa pra ela.
      for (let i = 0; i < faltantes.length; i++) {
        const params = new URLSearchParams({ mesReferencia, empresas: String(faltantes[i]) });
        const response = await fetch(`/api/giro/recalcular?${params.toString()}`, { method: 'POST', cache: 'no-store' });
        const data = await response.json();
        if (!response.ok || data.error) {
          setErro(`Erro ao calcular: ${data.detail || data.error || 'Erro desconhecido'}`);
          return;
        }
        setProgressoCalculo({ atual: i + 1, total: faltantes.length });
      }
      const empresasParam = Array.from(empresasSelecionadas).join(',');
      await buscarSnapshot(mesReferencia, empresasParam, Array.from(statusSelecionados).join(','));
      await buscarMatriz(mesReferencia, empresasParaMatriz(), matrizPagina, matrizOrdenarPor, matrizOrdem, matrizGiroMinimo, Array.from(statusSelecionados).join(','), filtroDimensaoMatriz);
      await buscarDimensoes(mesReferencia, empresasParam);
    } catch (error) {
      console.error('Erro ao calcular giro:', error);
      setErro('Erro ao calcular o giro. Tente novamente.');
    } finally {
      setRecalculando(false);
      setProgressoCalculo(null);
    }
  }

  function toggleEmpresaFiltro(cd: number) {
    setEmpresasSelecionadas((atual) => {
      const novo = new Set(atual);
      if (novo.has(cd)) novo.delete(cd);
      else novo.add(cd);
      return novo;
    });
  }

  function toggleStatusFiltro(status: string) {
    setStatusSelecionados((atual) => {
      const novo = new Set(atual);
      if (novo.has(status)) novo.delete(status);
      else novo.add(status);
      return novo;
    });
  }

  function toggleValorEmSet(valor: string, setter: React.Dispatch<React.SetStateAction<Set<string>>>) {
    setter((atual) => {
      const novo = new Set(atual);
      if (novo.has(valor)) novo.delete(valor);
      else novo.add(valor);
      return novo;
    });
  }

  const temDados = !!dados && dados.itens.length > 0;
  // Grafico "Giro por loja e fabrica" ordenado por estoque decrescente
  // (pedido do usuario) - o grafico de dimensao ja vem assim do backend.
  // Usa giroPorLojaFiltrado (recalculado pra categoria clicada) quando o
  // filtro cruzado de dimensao esta ativo, senao os dados normais.
  const itensPorEstoqueDesc = (giroPorLojaFiltrado ?? dados?.itens ?? [])
    .slice()
    .sort((a, b) => b.estoqueAtual - a.estoqueAtual);

  // Com o flag "oportunidade de desconto" ligado, o FILTRO JA VEM PRONTO do
  // backend (oportunidadeDesconto=true em /api/giro/matriz-produtos filtra
  // a base inteira, todas as paginas, antes de paginar) - matriz.itens ja
  // e so quem bate na regra, nao precisa filtrar de novo aqui.
  const itensMatrizExibidos = matriz?.itens ?? [];

  // Total de colunas da tabela (pra colSpan da linha "Carregando cores...").
  const totalColunasMatriz = 11 + (mostrarPrecosCheios ? 3 : 0) + (matriz?.empresas.length ?? 0);

  // Renderiza uma linha da matriz - tanto a linha "pai" de uma referencia
  // (nivel 0) quanto, quando expandida, uma linha por cor dela (nivel 1,
  // onde item.referencia vem igual ao pai mas item.cor/item.nome trazem o
  // detalhe daquela cor). O resto das colunas (Meses FL, precos, promo,
  // campanha, lojas, totais) e igual nos dois niveis.
  function linhaMatriz(item: ItemMatrizGiro, key: string, idx: number, nivel: number): React.ReactNode {
    const regraCampanha = regraDoItem(item);
    // Referencia mista: o desconto e por cor - a linha da referencia mistura giro
    // de uma cor com Meses FL de outra e nao representa nenhuma cor, entao nao mostra.
    const ocultarCampanha = nivel === 0 && !!item.temCorSemMesesFL;
    return (
      <tr key={key} className={`${nivel === 1 ? 'bg-gray-50/70' : idx % 2 === 0 ? 'bg-white' : 'bg-gray-50'} hover:bg-rose-50 transition-colors`}>
        <td
          className={`px-4 py-2 text-black sticky left-0 z-10 ${nivel === 0 ? 'bg-inherit cursor-help' : 'bg-gray-50/70'}`}
          onMouseEnter={nivel === 0 ? (ev) => mostrarFotoRef(item.referencia, ev.clientX, ev.clientY) : undefined}
          onMouseMove={nivel === 0 ? (ev) => moverFotoRef(item.referencia, ev.clientX, ev.clientY) : undefined}
          onMouseLeave={nivel === 0 ? esconderFotoRef : undefined}
        >
          {nivel === 0 ? (
            <div>
              <span
                className={`inline-block mb-0.5 px-1 py-0.5 text-[9px] font-medium rounded cursor-help ${item.temCorSemMesesFL ? 'bg-amber-100 text-amber-800' : 'bg-gray-100 text-gray-600'}`}
                title={item.temCorSemMesesFL
                  ? 'Referência MISTA: tem produto em linha/nova coleção junto com oportunidade (regras 7/8)'
                  : 'Referência NÃO mista: decidida pelo giro da referência inteira e pelo menor Meses FL entre as cores'}
              >
                {item.temCorSemMesesFL ? 'Mista' : 'Não mista'}
              </span>
            <div className="flex items-center gap-1.5">
              <button onClick={() => toggleExpandirCores(item.referencia)} className="text-black/50 hover:text-rose-700" title="Ver detalhe por cor">
                {coresExpandidas.has(item.referencia) ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
              </button>
              {item.referencia}
              {item.temLeveDefeito && (
                <span
                  className="px-1 py-0.5 text-[9px] font-medium bg-orange-100 text-orange-700 rounded"
                  title="Alguma cor/tamanho dessa referência está classificado como Leve Defeito"
                >
                  LD
                </span>
              )}
              {item.referenciasUnificadas && item.referenciasUnificadas.length > 0 && (
                <span
                  className="px-1 py-0.5 text-[9px] font-medium bg-sky-100 text-sky-800 rounded cursor-help"
                  title={`Referência unificada: estoque e venda de ${item.referenciasUnificadas.join(', ')} estão somados aqui (mesmo produto, código diferente no ERP). Onde a cor é a mesma, valem as classificações desta referência.`}
                >
                  +{item.referenciasUnificadas.join(', ')}
                </span>
              )}
            </div>
            </div>
          ) : (
            <span className="text-black/40 pl-4">↳</span>
          )}
        </td>
        <td className={`px-4 py-2 text-black sticky left-[100px] z-10 ${nivel === 0 ? 'bg-inherit' : 'bg-gray-50/70'}`}>
          <div className={nivel === 1 ? 'pl-4 text-xs font-medium text-black/70' : ''}>
            {item.nome}
            {!ocultarCampanha && <span
              className={`ml-1.5 inline-flex items-center justify-center w-4 h-4 rounded-full text-[9px] font-bold cursor-help ${COR_BADGE_REGRA[regraCampanha]}`}
              onMouseEnter={(ev) => setTooltipCelula({ texto: DESCRICAO_REGRA_CAMPANHA[regraCampanha], x: ev.clientX, y: ev.clientY })}
              onMouseMove={(ev) => setTooltipCelula({ texto: DESCRICAO_REGRA_CAMPANHA[regraCampanha], x: ev.clientX, y: ev.clientY })}
              onMouseLeave={() => setTooltipCelula(null)}
            >
              {regraCampanha}
            </span>}
            {nivel === 1 && item.temLeveDefeito && (
              <span className="ml-1.5 px-1 py-0.5 text-[9px] font-medium bg-orange-100 text-orange-700 rounded" title="Classificado como Leve Defeito">
                LD
              </span>
            )}
            {nivel === 1 && item.origens && Object.keys(item.origens).length > 1 && (
              <div className="text-[10px] font-normal text-sky-800">
                {Object.entries(item.origens).map(([ref, o]) => `${ref}: ${formatarQtd(o.estoque)} un.`).join(' · ')}
              </div>
            )}
          </div>
          {item.cores && item.cores.length > 0 && (
            <div className="flex flex-wrap gap-1 max-w-[220px] mt-1">
              {item.cores.slice(0, 3).map((cor) => (
                <span key={cor} className="px-1.5 py-0.5 text-[10px] font-medium bg-gray-100 text-black border border-gray-200 rounded" title={cor}>
                  {cor}
                </span>
              ))}
              {item.cores.length > 3 && (
                <span
                  className="px-1.5 py-0.5 text-[10px] font-medium bg-gray-200 text-black border border-gray-300 rounded cursor-help"
                  onMouseEnter={(ev) => setTooltipCelula({ texto: item.cores!.slice(3).join(', '), x: ev.clientX, y: ev.clientY })}
                  onMouseMove={(ev) => setTooltipCelula({ texto: item.cores!.slice(3).join(', '), x: ev.clientX, y: ev.clientY })}
                  onMouseLeave={() => setTooltipCelula(null)}
                >
                  +{item.cores.length - 3}
                </span>
              )}
            </div>
          )}
        </td>
        <td
          className="px-3 py-2 text-right text-orange-900 bg-orange-50/30 whitespace-nowrap cursor-help"
          onMouseEnter={(ev) => item.dtPrimeiraOportunidade && setTooltipCelula({ texto: `Virou oportunidade em ${formatarDataBR(item.dtPrimeiraOportunidade)} (SKU mais antigo ainda em oportunidade hoje)`, x: ev.clientX, y: ev.clientY })}
          onMouseMove={(ev) => item.dtPrimeiraOportunidade && setTooltipCelula({ texto: `Virou oportunidade em ${formatarDataBR(item.dtPrimeiraOportunidade)} (SKU mais antigo ainda em oportunidade hoje)`, x: ev.clientX, y: ev.clientY })}
          onMouseLeave={() => setTooltipCelula(null)}
        >
          {item.mesesOportunidade !== null && item.mesesOportunidade !== undefined ? item.mesesOportunidade : <span className="text-black">-</span>}
        </td>
        {mostrarPrecosCheios && (
          <>
            <td className="px-3 py-2 text-right text-blue-900 bg-blue-50/30 whitespace-nowrap">{formatarPreco(item.precoFabrica)}</td>
            <td className="px-3 py-2 text-right text-blue-900 bg-blue-50/30 whitespace-nowrap">
              <div className="text-[10px] text-blue-400 leading-tight">{formatarVariacao(variacaoPercentual(item.precoFabrica, item.precoAtacado))}</div>
              {formatarPreco(item.precoAtacado)}
            </td>
            <td className="px-3 py-2 text-right text-blue-900 bg-blue-50/30 whitespace-nowrap">
              <div className="text-[10px] text-blue-400 leading-tight">{formatarVariacao(variacaoPercentual(item.precoFabrica, item.precoVarejo))}</div>
              {formatarPreco(item.precoVarejo)}
            </td>
          </>
        )}
        {(() => {
          const promoAtacado = item.promocoes?.find((p) => p.tipo === 'Atacado');
          const promoVarejo = item.promocoes?.find((p) => p.tipo === 'Varejo');
          const cheioAtacado = precoCheioCanal(item.precoAtacado, promoAtacado, item.precoCheioFallbackAtacado);
          const cheioVarejo = precoCheioCanal(item.precoVarejo, promoVarejo, item.precoCheioFallbackVarejo);
          const pctPromoAtacado = promoAtacado ? variacaoPercentual(cheioAtacado, promoAtacado.precoPromo) : null;
          const pctPromoVarejo = promoVarejo ? variacaoPercentual(cheioVarejo, promoVarejo.precoPromo) : null;
          const pctCampanhaAtacado = percentualCampanhaAtacado(regraCampanha, item.precoAtacado, promoAtacado, item.precoCheioFallbackAtacado, item.temCorSemMesesFL ? null : item.descontoAtualRegraAtacado, manterDescontoAltoAtacado);
          const pctCampanhaVarejo = percentualCampanhaVarejo(regraCampanha, item.precoVarejo, promoVarejo, item.precoCheioFallbackVarejo, item.temCorSemMesesFL ? null : item.descontoAtualRegraVarejo, manterDescontoAlto);
          const escadaPorDesconto = REGRAS_ESCADA_GIRO_ALTO.has(regraCampanha);
          // Preco cheio vindo de outra cor (a cor nao tem preco proprio): avisa no tooltip.
          const usaFallbackAtacado = !(item.precoAtacado !== null && item.precoAtacado > 0) && !((promoAtacado?.precoAnterior ?? 0) > 0) && cheioAtacado !== null;
          const usaFallbackVarejo = !(item.precoVarejo !== null && item.precoVarejo > 0) && !((promoVarejo?.precoAnterior ?? 0) > 0) && cheioVarejo !== null;
          const avisoFallbackAtacado = usaFallbackAtacado ? `\nSem preço próprio: usando o maior preço de atacado da referência (${formatarPreco(cheioAtacado)})` : '';
          const avisoFallbackVarejo = usaFallbackVarejo ? `\nSem preço próprio: usando o maior preço de varejo da referência (${formatarPreco(cheioVarejo)})` : '';
          const descricaoRegraAtacado = escadaPorDesconto
            ? `${DESCRICAO_REGRA_CAMPANHA[regraCampanha]}\nDesconto atual no atacado${item.temCorSemMesesFL ? '' : ' (maior entre as cores)'}: ${descontoAtualRegraCanal(item, 'Atacado', promoAtacado).toFixed(2).replace('.', ',')}% → campanha ${pctCampanhaAtacado}%${avisoFallbackAtacado}`
            : `${DESCRICAO_REGRA_CAMPANHA[regraCampanha]}${avisoFallbackAtacado}`;
          const descricaoRegraVarejo = escadaPorDesconto
            ? `${DESCRICAO_REGRA_CAMPANHA[regraCampanha]}\nDesconto atual no varejo${item.temCorSemMesesFL ? '' : ' (maior entre as cores)'}: ${descontoAtualRegraCanal(item, 'Varejo', promoVarejo).toFixed(2).replace('.', ',')}% → campanha ${pctCampanhaVarejo}%${avisoFallbackVarejo}`
            : `${DESCRICAO_REGRA_CAMPANHA[regraCampanha]}${avisoFallbackVarejo}`;
          const precoAtacadoCampanha = ocultarCampanha ? null : calcularPrecoCampanha(cheioAtacado, pctCampanhaAtacado);
          const precoVarejoCampanha = ocultarCampanha ? null : calcularPrecoCampanha(cheioVarejo, pctCampanhaVarejo);
          const precoAtacadoCampanhaReal = calcularPrecoCampanhaReal(cheioAtacado, pctCampanhaAtacado);
          const precoVarejoCampanhaReal = calcularPrecoCampanhaReal(cheioVarejo, pctCampanhaVarejo);
          const semCheioAtacado = !ocultarCampanha && pctCampanhaAtacado > 0 && cheioAtacado === null;
          const semCheioVarejo = !ocultarCampanha && pctCampanhaVarejo > 0 && cheioVarejo === null;
          const tooltipAtacado = ocultarCampanha ? 'Referência mista: o desconto é definido por cor (abra a referência)' : precoAtacadoCampanhaReal !== null
            ? `${descricaoRegraAtacado}\nPreço real (sem arredondamento): ${formatarPreco(precoAtacadoCampanhaReal)}`
            : descricaoRegraAtacado;
          const tooltipVarejo = ocultarCampanha ? 'Referência mista: o desconto é definido por cor (abra a referência)' : precoVarejoCampanhaReal !== null
            ? `${descricaoRegraVarejo}\nPreço real (sem arredondamento): ${formatarPreco(precoVarejoCampanhaReal)}`
            : descricaoRegraVarejo;
          return (
            <>
              <td className="px-3 py-2 text-right text-amber-900 bg-amber-50/30 whitespace-nowrap">
                {promoAtacado ? (
                  <>
                    <div className="text-[10px] text-amber-500 leading-tight">{formatarVariacao(pctPromoAtacado)}</div>
                    {formatarPreco(promoAtacado.precoPromo)}
                  </>
                ) : (
                  <span className="text-black">-</span>
                )}
              </td>
              <td className="px-3 py-2 text-right text-amber-900 bg-amber-50/30 whitespace-nowrap">
                {promoVarejo ? (
                  <>
                    <div className="text-[10px] text-amber-500 leading-tight">{formatarVariacao(pctPromoVarejo)}</div>
                    {formatarPreco(promoVarejo.precoPromo)}
                  </>
                ) : (
                  <span className="text-black">-</span>
                )}
              </td>
              <td
                className="px-3 py-2 text-right text-rose-900 bg-rose-50/30 whitespace-nowrap cursor-help"
                onMouseEnter={(ev) => setTooltipCelula({ texto: tooltipAtacado, x: ev.clientX, y: ev.clientY })}
                onMouseMove={(ev) => setTooltipCelula({ texto: tooltipAtacado, x: ev.clientX, y: ev.clientY })}
                onMouseLeave={() => setTooltipCelula(null)}
              >
                {precoAtacadoCampanha !== null ? (
                  <>
                    <div className="text-[10px] text-rose-500 leading-tight">-{pctCampanhaAtacado}%</div>
                    {formatarPreco(precoAtacadoCampanha)}
                  </>
                ) : semCheioAtacado ? (
                  <span className="text-[11px] text-gray-500 italic" title="Preço de atacado zerado no cadastro e na promoção - sem base para calcular a campanha">sem preço cheio</span>
                ) : (
                  <span className="text-black">-</span>
                )}
              </td>
              <td
                className="px-3 py-2 text-right text-rose-900 bg-rose-50/30 whitespace-nowrap cursor-help"
                onMouseEnter={(ev) => setTooltipCelula({ texto: tooltipVarejo, x: ev.clientX, y: ev.clientY })}
                onMouseMove={(ev) => setTooltipCelula({ texto: tooltipVarejo, x: ev.clientX, y: ev.clientY })}
                onMouseLeave={() => setTooltipCelula(null)}
              >
                {precoVarejoCampanha !== null ? (
                  <>
                    <div className="text-[10px] text-rose-500 leading-tight">-{pctCampanhaVarejo}%</div>
                    {formatarPreco(precoVarejoCampanha)}
                  </>
                ) : semCheioVarejo ? (
                  <span className="text-[11px] text-gray-500 italic" title="Preço de varejo zerado no cadastro e na promoção - sem base para calcular a campanha">sem preço cheio</span>
                ) : (
                  <span className="text-black">-</span>
                )}
              </td>
            </>
          );
        })()}
        {matriz!.empresas.map((e) => {
          const dados = item.porLoja[String(e.cdEmpresa)];
          return (
            <td
              key={e.cdEmpresa}
              className="px-3 py-2 text-right cursor-default"
              onMouseEnter={(ev) => dados && setTooltipCelula({ texto: tooltipGiro(dados.estoque, dados.venda, dados.giro, mesReferencia, item.mesesOportunidade, vendaMensalPorReferencia[item.referencia]?.[String(e.cdEmpresa)]), x: ev.clientX, y: ev.clientY })}
              onMouseMove={(ev) => dados && setTooltipCelula({ texto: tooltipGiro(dados.estoque, dados.venda, dados.giro, mesReferencia, item.mesesOportunidade, vendaMensalPorReferencia[item.referencia]?.[String(e.cdEmpresa)]), x: ev.clientX, y: ev.clientY })}
              onMouseLeave={() => setTooltipCelula(null)}
            >
              <CelulaGiro estoque={dados?.estoque ?? 0} giro={dados?.giro ?? null} />
            </td>
          );
        })}
        <td
          className="px-3 py-2 text-right text-slate-700 bg-slate-50/50 whitespace-nowrap cursor-default"
          onMouseEnter={(ev) => setTooltipCelula({ texto: tooltipEstoquePorLoja(item, matriz!.empresas), x: ev.clientX, y: ev.clientY })}
          onMouseMove={(ev) => setTooltipCelula({ texto: tooltipEstoquePorLoja(item, matriz!.empresas), x: ev.clientX, y: ev.clientY })}
          onMouseLeave={() => setTooltipCelula(null)}
        >
          {formatarQtd(item.estoqueTotal)}
        </td>
        <td className="px-3 py-2 text-right text-slate-700 bg-slate-50/50 whitespace-nowrap">{formatarGiro(item.vendaTotal)}</td>
        <td
          className="px-4 py-2 text-right font-semibold bg-gray-100/70 border-l-2 border-gray-200 cursor-default"
          onMouseEnter={(ev) => setTooltipCelula({ texto: tooltipGiro(item.estoqueTotal, item.vendaTotal, item.giroTotal, mesReferencia, item.mesesOportunidade, vendaMensalTotalReferencia(item.referencia, matriz!.empresas, vendaMensalPorReferencia)), x: ev.clientX, y: ev.clientY })}
          onMouseMove={(ev) => setTooltipCelula({ texto: tooltipGiro(item.estoqueTotal, item.vendaTotal, item.giroTotal, mesReferencia, item.mesesOportunidade, vendaMensalTotalReferencia(item.referencia, matriz!.empresas, vendaMensalPorReferencia)), x: ev.clientX, y: ev.clientY })}
          onMouseLeave={() => setTooltipCelula(null)}
        >
          <CelulaGiro estoque={item.estoqueTotal} giro={item.giroTotal} />
        </td>
      </tr>
    );
  }

  return (
    <div className="max-w-[98%] mx-auto py-6 px-4 space-y-6">
      <div className="flex items-center justify-between flex-wrap gap-4">
        <div className="flex items-center gap-3">
          <div className="p-3 bg-rose-100 rounded-lg">
            <RotateCw className="w-6 h-6 text-rose-600" />
          </div>
          <div>
            <h1 className="text-2xl font-bold text-brand-dark">Giro</h1>
            <p className="text-sm text-black">Estoque no mês x venda média dos 3 meses cheios anteriores, por loja, fábrica e consolidado.</p>
          </div>
        </div>
      </div>

      <div className="bg-white rounded-lg shadow-md p-4">
        <div className="flex items-center gap-2 mb-3">
          <Calendar className="w-5 h-5 text-brand-primary" />
          <h2 className="text-base font-semibold text-brand-dark">Período</h2>
        </div>
        <div className="flex items-center gap-3 flex-wrap">
          <label className="text-sm text-black">Mês de referência</label>
          <select
            value={mesReferencia}
            onChange={(e) => setMesReferencia(e.target.value)}
            className="px-3 py-2 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-brand-primary bg-white"
          >
            {opcoesMesReferencia().map((m) => (
              <option key={m} value={m}>
                {labelMesCompleto(m)}
              </option>
            ))}
          </select>

          <div className="relative">
            <button
              onClick={() => setFiltroLojasAberto((v) => !v)}
              className="min-w-[160px] flex items-center justify-between gap-2 px-3 py-2 border border-gray-300 rounded-md text-sm bg-white hover:bg-gray-50"
            >
              Lojas ({empresasSelecionadas.size}/{empresasDisponiveis.length})
              <ChevronDown className="w-4 h-4 text-black" />
            </button>
            {filtroLojasAberto && (
              <div className="absolute z-30 mt-1 w-64 max-h-80 overflow-auto bg-white border border-gray-200 rounded-lg shadow-xl p-2">
                <div className="flex justify-between px-1 pb-1 mb-1 border-b border-gray-100">
                  <button
                    className="text-xs font-medium text-purple-700 hover:text-purple-900"
                    onClick={() => setEmpresasSelecionadas(new Set(empresasDisponiveis.map((e) => e.cdEmpresa)))}
                  >
                    Todas
                  </button>
                  <button className="text-xs font-medium text-black hover:text-black" onClick={() => setEmpresasSelecionadas(new Set())}>
                    Nenhuma
                  </button>
                </div>
                {empresasDisponiveis.map((e) => (
                  <label key={e.cdEmpresa} className="flex items-center gap-2 px-1 py-1 text-sm hover:bg-gray-50 rounded cursor-pointer">
                    <input
                      type="checkbox"
                      checked={empresasSelecionadas.has(e.cdEmpresa)}
                      onChange={() => toggleEmpresaFiltro(e.cdEmpresa)}
                    />
                    {e.nome}
                  </label>
                ))}
              </div>
            )}
          </div>

          <div className="relative">
            <button
              onClick={() => setFiltroStatusAberto((v) => !v)}
              className="min-w-[160px] flex items-center justify-between gap-2 px-3 py-2 border border-gray-300 rounded-md text-sm bg-white hover:bg-gray-50"
            >
              Status ({statusSelecionados.size === 0 ? 'todos' : statusSelecionados.size})
              <ChevronDown className="w-4 h-4 text-black" />
            </button>
            {filtroStatusAberto && (
              <div className="absolute z-30 mt-1 w-72 max-h-80 overflow-auto bg-white border border-gray-200 rounded-lg shadow-xl p-2">
                <div className="flex justify-between px-1 pb-1 mb-1 border-b border-gray-100">
                  <button
                    className="text-xs font-medium text-purple-700 hover:text-purple-900"
                    onClick={() => setStatusSelecionados(new Set(statusDisponiveis))}
                  >
                    Todos
                  </button>
                  <button className="text-xs font-medium text-black hover:text-black" onClick={() => setStatusSelecionados(new Set())}>
                    Limpar
                  </button>
                </div>
                {statusDisponiveis.map((s) => (
                  <label key={s} className="flex items-center gap-2 px-1 py-1 text-sm hover:bg-gray-50 rounded cursor-pointer">
                    <input
                      type="checkbox"
                      checked={statusSelecionados.has(s)}
                      onChange={() => toggleStatusFiltro(s)}
                    />
                    {s.replace(/\s+/g, ' ')}
                  </label>
                ))}
              </div>
            )}
          </div>

          <div className="relative">
            <button
              onClick={() => setFiltroGrupoAberto((v) => !v)}
              className="min-w-[140px] flex items-center justify-between gap-2 px-3 py-2 border border-gray-300 rounded-md text-sm bg-white hover:bg-gray-50"
            >
              Grupo ({gruposSelecionados.size === 0 ? 'todos' : gruposSelecionados.size})
              <ChevronDown className="w-4 h-4 text-black" />
            </button>
            {filtroGrupoAberto && (
              <div className="absolute z-30 mt-1 w-72 max-h-80 overflow-auto bg-white border border-gray-200 rounded-lg shadow-xl p-2">
                <div className="flex justify-between px-1 pb-1 mb-1 border-b border-gray-100">
                  <button className="text-xs font-medium text-purple-700 hover:text-purple-900" onClick={() => setGruposSelecionados(new Set(gruposDisponiveis))}>
                    Todos
                  </button>
                  <button className="text-xs font-medium text-black hover:text-black" onClick={() => setGruposSelecionados(new Set())}>
                    Limpar
                  </button>
                </div>
                {gruposDisponiveis.map((g) => (
                  <label key={g} className="flex items-center gap-2 px-1 py-1 text-sm hover:bg-gray-50 rounded cursor-pointer">
                    <input type="checkbox" checked={gruposSelecionados.has(g)} onChange={() => toggleValorEmSet(g, setGruposSelecionados)} />
                    {g}
                  </label>
                ))}
              </div>
            )}
          </div>

          <div className="relative">
            <button
              onClick={() => setFiltroLinhaAberto((v) => !v)}
              className="min-w-[140px] flex items-center justify-between gap-2 px-3 py-2 border border-gray-300 rounded-md text-sm bg-white hover:bg-gray-50"
            >
              Linha ({linhasSelecionadas.size === 0 ? 'todas' : linhasSelecionadas.size})
              <ChevronDown className="w-4 h-4 text-black" />
            </button>
            {filtroLinhaAberto && (
              <div className="absolute z-30 mt-1 w-72 max-h-80 overflow-auto bg-white border border-gray-200 rounded-lg shadow-xl p-2">
                <div className="flex justify-between px-1 pb-1 mb-1 border-b border-gray-100">
                  <button className="text-xs font-medium text-purple-700 hover:text-purple-900" onClick={() => setLinhasSelecionadas(new Set(linhasDisponiveis))}>
                    Todas
                  </button>
                  <button className="text-xs font-medium text-black hover:text-black" onClick={() => setLinhasSelecionadas(new Set())}>
                    Limpar
                  </button>
                </div>
                {linhasDisponiveis.map((l) => (
                  <label key={l} className="flex items-center gap-2 px-1 py-1 text-sm hover:bg-gray-50 rounded cursor-pointer">
                    <input type="checkbox" checked={linhasSelecionadas.has(l)} onChange={() => toggleValorEmSet(l, setLinhasSelecionadas)} />
                    {l}
                  </label>
                ))}
              </div>
            )}
          </div>

          <div className="relative">
            <button
              onClick={() => setFiltroFamiliaAberto((v) => !v)}
              className="min-w-[150px] flex items-center justify-between gap-2 px-3 py-2 border border-gray-300 rounded-md text-sm bg-white hover:bg-gray-50"
            >
              Família ({familiasSelecionadas.size === 0 ? 'todas' : familiasSelecionadas.size})
              <ChevronDown className="w-4 h-4 text-black" />
            </button>
            {filtroFamiliaAberto && (
              <div className="absolute z-30 mt-1 w-72 max-h-80 overflow-auto bg-white border border-gray-200 rounded-lg shadow-xl p-2">
                <div className="flex justify-between px-1 pb-1 mb-1 border-b border-gray-100">
                  <button className="text-xs font-medium text-purple-700 hover:text-purple-900" onClick={() => setFamiliasSelecionadas(new Set(familiasDisponiveis))}>
                    Todas
                  </button>
                  <button className="text-xs font-medium text-black hover:text-black" onClick={() => setFamiliasSelecionadas(new Set())}>
                    Limpar
                  </button>
                </div>
                {familiasDisponiveis.map((f) => (
                  <label key={f} className="flex items-center gap-2 px-1 py-1 text-sm hover:bg-gray-50 rounded cursor-pointer">
                    <input type="checkbox" checked={familiasSelecionadas.has(f)} onChange={() => toggleValorEmSet(f, setFamiliasSelecionadas)} />
                    {f}
                  </label>
                ))}
              </div>
            )}
          </div>

          <div className="relative">
            <button
              onClick={() => setFiltroColecaoAberto((v) => !v)}
              className="min-w-[150px] flex items-center justify-between gap-2 px-3 py-2 border border-gray-300 rounded-md text-sm bg-white hover:bg-gray-50"
            >
              Coleção ({colecoesSelecionadas.size === 0 ? 'todas' : colecoesSelecionadas.size})
              <ChevronDown className="w-4 h-4 text-black" />
            </button>
            {filtroColecaoAberto && (
              <div className="absolute z-30 mt-1 w-72 max-h-80 overflow-auto bg-white border border-gray-200 rounded-lg shadow-xl p-2">
                <div className="flex justify-between px-1 pb-1 mb-1 border-b border-gray-100">
                  <button className="text-xs font-medium text-purple-700 hover:text-purple-900" onClick={() => setColecoesSelecionadas(new Set(colecoesDisponiveis))}>
                    Todas
                  </button>
                  <button className="text-xs font-medium text-black hover:text-black" onClick={() => setColecoesSelecionadas(new Set())}>
                    Limpar
                  </button>
                </div>
                {colecoesDisponiveis.map((c) => (
                  <label key={c} className="flex items-center gap-2 px-1 py-1 text-sm hover:bg-gray-50 rounded cursor-pointer">
                    <input type="checkbox" checked={colecoesSelecionadas.has(c)} onChange={() => toggleValorEmSet(c, setColecoesSelecionadas)} />
                    {c}
                  </label>
                ))}
              </div>
            )}
          </div>

          <input
            type="text"
            value={referenciaBuscaFiltro}
            onChange={(e) => setReferenciaBuscaFiltro(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && consultar()}
            placeholder="Referência..."
            className="w-36 px-3 py-2 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-brand-primary bg-white"
          />

          <button
            onClick={consultar}
            className="flex items-center gap-2 px-4 py-2 bg-green-600 hover:bg-green-700 text-white rounded-md transition-colors"
          >
            Consultar
          </button>
        </div>

        {dados?.dtCalculado && (
          <p className="text-xs text-black mt-3">
            Último cálculo em {new Date(dados.dtCalculado).toLocaleString('pt-BR')}
            {dados.mesIni && dados.mesFim && <> — venda média referente a {labelMes(dados.mesIni)} a {labelMes(dados.mesFim)}</>}
          </p>
        )}
      </div>

      {erro && <p className="text-sm text-red-600">{erro}</p>}

      {carregandoInicial && (
        <div className="flex items-center justify-center py-16">
          <Loader2 className="w-6 h-6 animate-spin text-rose-600" />
          <span className="ml-3 text-black">Carregando...</span>
        </div>
      )}

      {!carregandoInicial && !consultaExecutada && (
        <div className="bg-white rounded-lg shadow border border-gray-200 p-8 text-center text-black">
          Escolha o mês de referência e as lojas e clique em Consultar.
        </div>
      )}

      {!carregandoInicial && consultaExecutada && dados && dados.empresasFaltantes.length > 0 && (
        <div className="flex items-center justify-between gap-3 flex-wrap bg-amber-50 border border-amber-200 rounded-md px-3 py-2">
          <p className="text-xs text-amber-700">
            {recalculando && progressoCalculo
              ? `Calculando... empresa ${progressoCalculo.atual} de ${progressoCalculo.total}.`
              : `${dados.empresasFaltantes.length} empresa(s) sem giro calculado pra ${labelMes(mesReferencia)} (${dados.empresasFaltantes.map((e) => e.nome).join(', ')}) — cada uma leva alguns segundos a ~40s.`}
          </p>
          <button
            onClick={calcularFaltantes}
            disabled={recalculando}
            className="px-3 py-1.5 text-xs bg-amber-600 text-white rounded-md hover:bg-amber-700 transition-colors disabled:opacity-60 flex items-center gap-1.5 shrink-0"
          >
            {recalculando && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            Calcular faltantes
          </button>
        </div>
      )}

      {!carregandoInicial && consultaExecutada && !temDados && !recalculando && dados?.empresasFaltantes.length === 0 && (
        <div className="bg-white rounded-lg shadow border border-gray-200 p-8 text-center text-black">
          Nenhuma empresa selecionada.
        </div>
      )}

      {consultaExecutada && temDados && (
        <>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <CardConsolidado titulo="Giro Fábrica" dado={dados!.consolidadoFabrica} />
            <CardConsolidado titulo="Giro Lojas (consolidado)" dado={dados!.consolidadoLojas} />
            <CardConsolidado titulo="Giro Geral" dado={dados!.consolidadoGeral} />
          </div>

          <div className="bg-white rounded-lg shadow-lg p-5">
            <h2 className="text-base font-semibold text-black mb-1">Giro por loja e fábrica</h2>
            <p className="text-xs text-black mb-3">
              Giro = estoque no mês ÷ venda média mensal dos 3 meses cheios anteriores — meses de cobertura do estoque no ritmo de venda (quanto menor, mais rápido o giro). Escala logarítmica no eixo, pra uma barra bem mais alta que as outras não achatar o gráfico.
            </p>
            <GraficoGiro
              dados={itensPorEstoqueDesc
                .filter((i) => i.giro !== null)
                .map((i) => ({
                  chave: i.cdEmpresa,
                  label: nomeCurto(i.nome),
                  valor: Math.max(i.giro as number, EPSILON_GIRO),
                  labelTexto: formatarGiro(i.giro),
                  tooltip: `${i.nome}: ${formatarGiro(i.giro)} meses de cobertura (estoque ${formatarQtd(i.estoqueAtual)} un. / venda média ${formatarQtd(i.vendaMedia3m)} un./mês) — clique pra ver só essa loja`,
                }))}
              onBarClick={filtrarPorLojaGrafico}
              chaveAtiva={filtroLojaMatriz}
            />
          </div>

          <div className="bg-white rounded-lg shadow-lg p-5">
            <div className="flex items-center justify-between flex-wrap gap-3 mb-1">
              <h2 className="text-base font-semibold text-black">Giro por {DIMENSOES_GIRO.find((d) => d.chave === dimensaoSelecionada)?.label.toLowerCase()}</h2>
              <div className="flex items-center gap-1.5 flex-wrap">
                {DIMENSOES_GIRO.map((d) => (
                  <button
                    key={d.chave}
                    onClick={() => setDimensaoSelecionada(d.chave)}
                    className={`px-2.5 py-1 text-xs rounded-md transition-colors ${
                      dimensaoSelecionada === d.chave
                        ? 'bg-rose-600 text-white'
                        : 'bg-gray-100 text-black hover:bg-gray-200'
                    }`}
                  >
                    {d.label}
                  </button>
                ))}
              </div>
            </div>
            <p className="text-xs text-black mb-3">
              Giro (estoque somado ÷ venda média somada) por {DIMENSOES_GIRO.find((d) => d.chave === dimensaoSelecionada)?.label.toLowerCase()} do produto, somando todas as empresas do filtro — clique numa barra pra filtrar a tabela abaixo. Escala logarítmica no eixo, pra uma barra bem mais alta que as outras não achatar o gráfico.
            </p>
            <GraficoGiro
              dados={(dadosPorDimensao[dimensaoSelecionada]?.itens || [])
                .filter((item) => item.giro !== null)
                .map((item) => ({
                  chave: item.chave,
                  label: nomeCurtoDimensao(item.chave),
                  valor: Math.max(item.giro as number, EPSILON_GIRO),
                  labelTexto: formatarGiro(item.giro),
                  tooltip: `${item.chave}: ${formatarGiro(item.giro)} meses de cobertura (estoque ${formatarQtd(item.estoqueTotal)} un. / venda média ${formatarQtd(item.vendaTotal)} un./mês) — clique pra filtrar a tabela abaixo`,
                }))}
              onBarClick={(chave) => filtrarMatrizPorDimensao(dimensaoSelecionada, chave)}
              chaveAtiva={filtroDimensaoMatriz?.dimensao === dimensaoSelecionada ? filtroDimensaoMatriz.categoria : null}
            />
          </div>

          {matriz && (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div className="bg-white rounded-lg shadow-lg p-4">
                <p className="text-xs font-medium text-black uppercase tracking-wide">Estoque total (filtro inteiro, todas as páginas)</p>
                <div className="flex items-center gap-6 mt-1">
                  <div>
                    <p className="text-[10px] text-black uppercase tracking-wide">Atacado</p>
                    <p className="text-xl font-bold text-black">
                      {totaisDescontoCarregando ? '...' : `${formatarQtd(totaisDescontoGiro?.totalEstoqueAtacado ?? 0)} un.`}
                    </p>
                  </div>
                  <div>
                    <p className="text-[10px] text-black uppercase tracking-wide">Varejo</p>
                    <p className="text-xl font-bold text-black">
                      {totaisDescontoCarregando ? '...' : `${formatarQtd(totaisDescontoGiro?.totalEstoqueVarejo ?? 0)} un.`}
                    </p>
                  </div>
                </div>
                <p className="text-xs text-black mt-1">
                  {totaisDescontoGiro?.totalReferencias ?? 0} referência(s) no filtro
                  {canaisOportunidade ? ` — com o filtro "pode ganhar desconto" (${canaisOportunidade === 'atacado,varejo' ? 'Atacado ou Varejo' : canaisOportunidade === 'atacado' ? 'Atacado' : 'Varejo'}) ligado` : ''}
                </p>
              </div>
              <div className="bg-white rounded-lg shadow-lg p-4">
                <p className="text-xs font-medium text-black uppercase tracking-wide">
                  Valor do desconto sugerido (filtro inteiro, preço já arredondado)
                </p>
                <div className="flex items-center gap-6 mt-1">
                  <div>
                    <p className="text-[10px] text-black uppercase tracking-wide">Atacado</p>
                    <p className="text-xl font-bold text-rose-700">
                      {totaisDescontoCarregando ? '...' : formatarPreco(totaisDescontoGiro?.totalDescontoAtacado ?? 0)}
                    </p>
                  </div>
                  <div>
                    <p className="text-[10px] text-black uppercase tracking-wide">Varejo</p>
                    <p className="text-xl font-bold text-rose-700">
                      {totaisDescontoCarregando ? '...' : formatarPreco(totaisDescontoGiro?.totalDescontoVarejo ?? 0)}
                    </p>
                  </div>
                </div>
              </div>
              <div className="bg-white rounded-lg shadow-lg p-4">
                <p className="text-xs font-medium text-black uppercase tracking-wide">
                  Desconto médio por peça (valor do desconto ÷ estoque)
                </p>
                <div className="flex items-center gap-6 mt-1">
                  <div>
                    <p className="text-[10px] text-black uppercase tracking-wide">Atacado</p>
                    <p className="text-xl font-bold text-rose-700">
                      {totaisDescontoCarregando
                        ? '...'
                        : formatarPreco(
                            totaisDescontoGiro && totaisDescontoGiro.totalEstoqueAtacado > 0
                              ? totaisDescontoGiro.totalDescontoAtacado / totaisDescontoGiro.totalEstoqueAtacado
                              : 0
                          )}
                    </p>
                  </div>
                  <div>
                    <p className="text-[10px] text-black uppercase tracking-wide">Varejo</p>
                    <p className="text-xl font-bold text-rose-700">
                      {totaisDescontoCarregando
                        ? '...'
                        : formatarPreco(
                            totaisDescontoGiro && totaisDescontoGiro.totalEstoqueVarejo > 0
                              ? totaisDescontoGiro.totalDescontoVarejo / totaisDescontoGiro.totalEstoqueVarejo
                              : 0
                          )}
                    </p>
                  </div>
                </div>
              </div>
              <div className="bg-white rounded-lg shadow-lg p-4">
                <p className="text-xs font-medium text-black uppercase tracking-wide" title="Cor já está em promoção mais agressiva que a sugestão da campanha — aplicar a campanha ali SUBIRIA o preço (diminuiria o desconto)">
                  Valor de acréscimo (cor já com desconto maior que a sugestão)
                </p>
                <div className="flex items-center gap-6 mt-1">
                  <div>
                    <p className="text-[10px] text-black uppercase tracking-wide">Atacado</p>
                    <p className="text-xl font-bold text-amber-700">
                      {totaisDescontoCarregando ? '...' : formatarPreco(totaisDescontoGiro?.totalAcrescimoAtacado ?? 0)}
                    </p>
                  </div>
                  <div>
                    <p className="text-[10px] text-black uppercase tracking-wide">Varejo</p>
                    <p className="text-xl font-bold text-amber-700">
                      {totaisDescontoCarregando ? '...' : formatarPreco(totaisDescontoGiro?.totalAcrescimoVarejo ?? 0)}
                    </p>
                  </div>
                </div>
              </div>
              <div className="bg-white rounded-lg shadow-lg p-4">
                <p className="text-xs font-medium text-black uppercase tracking-wide">
                  Acréscimo médio por peça (valor de acréscimo ÷ estoque)
                </p>
                <div className="flex items-center gap-6 mt-1">
                  <div>
                    <p className="text-[10px] text-black uppercase tracking-wide">Atacado</p>
                    <p className="text-xl font-bold text-amber-700">
                      {totaisDescontoCarregando
                        ? '...'
                        : formatarPreco(
                            totaisDescontoGiro && totaisDescontoGiro.totalEstoqueAtacado > 0
                              ? totaisDescontoGiro.totalAcrescimoAtacado / totaisDescontoGiro.totalEstoqueAtacado
                              : 0
                          )}
                    </p>
                  </div>
                  <div>
                    <p className="text-[10px] text-black uppercase tracking-wide">Varejo</p>
                    <p className="text-xl font-bold text-amber-700">
                      {totaisDescontoCarregando
                        ? '...'
                        : formatarPreco(
                            totaisDescontoGiro && totaisDescontoGiro.totalEstoqueVarejo > 0
                              ? totaisDescontoGiro.totalAcrescimoVarejo / totaisDescontoGiro.totalEstoqueVarejo
                              : 0
                          )}
                    </p>
                  </div>
                </div>
              </div>
              <div className="bg-white rounded-lg shadow-lg p-4">
                <p className="text-xs font-medium text-black uppercase tracking-wide" title="Peças em estoque cujo percentual nas colunas Camp Atac / Camp Var é maior que 0%. Atacado = estoque da Maraponga; Varejo = estoque das demais lojas.">
                  Estoque com campanha aplicada (filtro inteiro)
                </p>
                <div className="flex items-center gap-6 mt-1">
                  {([
                    ['Atacado (Maraponga)', totaisDescontoGiro?.totalEstoqueAtacadoComCampanha, totaisDescontoGiro?.totalEstoqueAtacado],
                    ['Varejo (demais lojas)', totaisDescontoGiro?.totalEstoqueVarejoComCampanha, totaisDescontoGiro?.totalEstoqueVarejo],
                  ] as [string, number | undefined, number | undefined][]).map(([rotulo, comCamp, total]) => (
                    <div key={rotulo}>
                      <p className="text-[10px] text-black uppercase tracking-wide">{rotulo}</p>
                      <p className="text-xl font-bold text-black">
                        {totaisDescontoCarregando ? '...' : `${formatarQtd(comCamp ?? 0)} un.`}
                      </p>
                      <p className="text-xs text-black">
                        {totaisDescontoCarregando ? '' : `${total ? (((comCamp ?? 0) / total) * 100).toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 }) : '0,0'}% do estoque do canal`}
                      </p>
                    </div>
                  ))}
                </div>
                <p className="text-xs text-black mt-1">Camp Atac / Camp Var maior que 0%</p>
              </div>
              <div className="flex flex-col gap-4">
                <div className="bg-white rounded-lg shadow-lg p-4">
                  <p className="text-xs font-medium text-black uppercase tracking-wide" title="Desconto total que a campanha aplica contra o preço cheio, nas peças com Camp Atac / Camp Var maior que 0%: estoque × (preço cheio − preço de campanha já arredondado). Diferente do 'Valor do desconto sugerido', que mostra só o ganho sobre a promoção que a cor já tem. Atacado = Maraponga; Varejo = demais lojas.">
                    Desconto aplicado pela campanha (filtro inteiro)
                  </p>
                  <div className="flex items-center gap-6 mt-1">
                    {([
                      ['Atacado (Maraponga)', totaisDescontoGiro?.totalDescontoAplicadoAtacado, totaisDescontoGiro?.baseCheioCampanhaAtacado],
                      ['Varejo (demais lojas)', totaisDescontoGiro?.totalDescontoAplicadoVarejo, totaisDescontoGiro?.baseCheioCampanhaVarejo],
                    ] as [string, number | undefined, number | undefined][]).map(([rotulo, valor, base]) => (
                      <div key={rotulo}>
                        <p className="text-[10px] text-black uppercase tracking-wide">{rotulo}</p>
                        <p className="text-xl font-bold text-rose-700">
                          {totaisDescontoCarregando ? '...' : formatarPreco(valor ?? 0)}
                        </p>
                        <p className="text-xs text-black">
                          {totaisDescontoCarregando ? '' : `${base ? (((valor ?? 0) / base) * 100).toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 }) : '0,0'}% do valor a preço cheio`}
                        </p>
                      </div>
                    ))}
                  </div>
                  <p className="text-xs text-black mt-1">Camp Atac / Camp Var maior que 0%</p>
                </div>
                <div className="bg-white rounded-lg shadow-lg p-4">
                  <p className="text-xs font-medium text-black uppercase tracking-wide" title="Mista: tem produto em linha/nova coleção junto com oportunidade (regras 7/8). Não mista: decidida pelo giro da referência inteira e pelo menor Meses FL.">
                    Referências mistas x não mistas (filtro inteiro)
                  </p>
                  <div className="mt-1 space-y-1.5">
                    {([
                      ['Mistas', totaisDescontoGiro?.totalReferenciasMistas, totaisDescontoGiro?.totalDescontoAtacadoMistas, totaisDescontoGiro?.totalDescontoVarejoMistas, totaisDescontoGiro?.totalEstoqueAtacadoMistas, totaisDescontoGiro?.totalEstoqueVarejoMistas, 'text-amber-700'],
                      ['Não mistas', totaisDescontoGiro?.totalReferenciasNaoMistas, totaisDescontoGiro?.totalDescontoAtacadoNaoMistas, totaisDescontoGiro?.totalDescontoVarejoNaoMistas, totaisDescontoGiro?.totalEstoqueAtacadoNaoMistas, totaisDescontoGiro?.totalEstoqueVarejoNaoMistas, 'text-black'],
                    ] as [string, number | undefined, number | undefined, number | undefined, number | undefined, number | undefined, string][]).map(([rotulo, qtd, descAtac, descVar, estAtac, estVar, cor]) => (
                      <div key={rotulo} className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
                        <div className="w-24">
                          <p className="text-[10px] text-black uppercase tracking-wide">{rotulo}</p>
                          <p className={`text-xl font-bold ${cor}`}>{totaisDescontoCarregando ? '...' : formatarQtd(qtd ?? 0)}</p>
                        </div>
                        <div>
                          <p className="text-[10px] text-black uppercase tracking-wide">Desconto Atacado</p>
                          <p className="text-sm font-bold text-rose-700">{totaisDescontoCarregando ? '...' : formatarPreco(descAtac ?? 0)}</p>
                        </div>
                        <div>
                          <p className="text-[10px] text-black uppercase tracking-wide">Desconto Varejo</p>
                          <p className="text-sm font-bold text-rose-700">{totaisDescontoCarregando ? '...' : formatarPreco(descVar ?? 0)}</p>
                        </div>
                        <div>
                          <p className="text-[10px] text-black uppercase tracking-wide">Estoque c/ desconto Atacado</p>
                          <p className="text-sm font-bold text-black">{totaisDescontoCarregando ? '...' : `${formatarQtd(estAtac ?? 0)} un.`}</p>
                        </div>
                        <div>
                          <p className="text-[10px] text-black uppercase tracking-wide">Estoque c/ desconto Varejo</p>
                          <p className="text-sm font-bold text-black">{totaisDescontoCarregando ? '...' : `${formatarQtd(estVar ?? 0)} un.`}</p>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
              <div className="bg-white rounded-lg shadow-lg p-4">
                <p className="text-xs font-medium text-black uppercase tracking-wide" title="Estoque do Varejo (demais lojas) por faixa de promoção. Atual = desconto que a cor já tem ativo; Novo = percentual sugerido pela campanha (Camp Var). Arredondado pra dezena. Segue os filtros da tela.">
                  Análise por % — Varejo (filtro inteiro)
                </p>
                {(() => {
                  const fx = totaisDescontoGiro?.faixasPromoVarejo;
                  const faixas = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100].filter((f) => f <= 70 || (fx?.atual[String(f)] ?? 0) > 0 || (fx?.novo[String(f)] ?? 0) > 0);
                  const novo = (f: number) => fx?.novo[String(f)] ?? 0;
                  const atual = (f: number) => fx?.atual[String(f)] ?? 0;
                  const totNovo = faixas.reduce((a, f) => a + novo(f), 0);
                  const totAtual = faixas.reduce((a, f) => a + atual(f), 0);
                  const corDif = (d: number) => (d > 0 ? 'bg-green-100 text-green-800' : d < 0 ? 'bg-red-100 text-red-800' : '');
                  const dif = (d: number) => `${d > 0 ? '+' : ''}${formatarQtd(d)}`;
                  return (
                    <table className="mt-2 w-full text-sm border-collapse">
                      <thead>
                        <tr className="text-[11px] uppercase text-black">
                          <th className="border border-slate-300 bg-green-100 px-2 py-1 text-left">Promoção %</th>
                          <th className="border border-slate-300 bg-green-100 px-2 py-1 text-right">Qtd novo</th>
                          <th className="border border-slate-300 bg-sky-100 px-2 py-1 text-right">Qtd atual</th>
                          <th className="border border-slate-300 bg-sky-100 px-2 py-1 text-right">Diferença</th>
                        </tr>
                      </thead>
                      <tbody>
                        {faixas.map((f) => (
                          <tr key={f}>
                            <td className="border border-slate-300 px-2 py-1 text-center text-black">{f}%</td>
                            <td className="border border-slate-300 px-2 py-1 text-right text-black">{totaisDescontoCarregando ? '...' : formatarQtd(novo(f))}</td>
                            <td className="border border-slate-300 px-2 py-1 text-right text-black">{totaisDescontoCarregando ? '...' : formatarQtd(atual(f))}</td>
                            <td className={`border border-slate-300 px-2 py-1 text-right ${corDif(novo(f) - atual(f))}`}>{totaisDescontoCarregando ? '...' : dif(novo(f) - atual(f))}</td>
                          </tr>
                        ))}
                        <tr className="font-bold bg-yellow-200 text-black">
                          <td className="border border-slate-300 px-2 py-1 text-center">Total</td>
                          <td className="border border-slate-300 px-2 py-1 text-right">{formatarQtd(totNovo)}</td>
                          <td className="border border-slate-300 px-2 py-1 text-right">{formatarQtd(totAtual)}</td>
                          <td className={`border border-slate-300 px-2 py-1 text-right ${corDif(totNovo - totAtual)}`}>{dif(totNovo - totAtual)}</td>
                        </tr>
                        <tr className="text-black">
                          <td className="border border-slate-300 px-2 py-1 text-center">Sem promoção</td>
                          <td className="border border-slate-300 px-2 py-1 text-right">{formatarQtd(novo(0))}</td>
                          <td className="border border-slate-300 px-2 py-1 text-right">{formatarQtd(atual(0))}</td>
                          <td className={`border border-slate-300 px-2 py-1 text-right ${corDif(novo(0) - atual(0))}`}>{dif(novo(0) - atual(0))}</td>
                        </tr>
                      </tbody>
                    </table>
                  );
                })()}
              </div>
              <div className="bg-white rounded-lg shadow-lg p-4">
                <p className="text-xs font-medium text-black uppercase tracking-wide" title="Estoque do Atacado (Maraponga) por faixa de promoção. Atual = desconto que a cor já tem ativo; Novo = percentual sugerido pela campanha (Camp Atac). Arredondado pra dezena. Segue os filtros da tela.">
                  Análise por % — Atacado (filtro inteiro)
                </p>
                {(() => {
                  const fx = totaisDescontoGiro?.faixasPromoAtacado;
                  const faixas = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100].filter((f) => f <= 70 || (fx?.atual[String(f)] ?? 0) > 0 || (fx?.novo[String(f)] ?? 0) > 0);
                  const novo = (f: number) => fx?.novo[String(f)] ?? 0;
                  const atual = (f: number) => fx?.atual[String(f)] ?? 0;
                  const totNovo = faixas.reduce((a, f) => a + novo(f), 0);
                  const totAtual = faixas.reduce((a, f) => a + atual(f), 0);
                  const corDif = (d: number) => (d > 0 ? 'bg-green-100 text-green-800' : d < 0 ? 'bg-red-100 text-red-800' : '');
                  const dif = (d: number) => `${d > 0 ? '+' : ''}${formatarQtd(d)}`;
                  return (
                    <table className="mt-2 w-full text-sm border-collapse">
                      <thead>
                        <tr className="text-[11px] uppercase text-black">
                          <th className="border border-slate-300 bg-green-100 px-2 py-1 text-left">Promoção %</th>
                          <th className="border border-slate-300 bg-green-100 px-2 py-1 text-right">Qtd novo</th>
                          <th className="border border-slate-300 bg-sky-100 px-2 py-1 text-right">Qtd atual</th>
                          <th className="border border-slate-300 bg-sky-100 px-2 py-1 text-right">Diferença</th>
                        </tr>
                      </thead>
                      <tbody>
                        {faixas.map((f) => (
                          <tr key={f}>
                            <td className="border border-slate-300 px-2 py-1 text-center text-black">{f}%</td>
                            <td className="border border-slate-300 px-2 py-1 text-right text-black">{totaisDescontoCarregando ? '...' : formatarQtd(novo(f))}</td>
                            <td className="border border-slate-300 px-2 py-1 text-right text-black">{totaisDescontoCarregando ? '...' : formatarQtd(atual(f))}</td>
                            <td className={`border border-slate-300 px-2 py-1 text-right ${corDif(novo(f) - atual(f))}`}>{totaisDescontoCarregando ? '...' : dif(novo(f) - atual(f))}</td>
                          </tr>
                        ))}
                        <tr className="font-bold bg-yellow-200 text-black">
                          <td className="border border-slate-300 px-2 py-1 text-center">Total</td>
                          <td className="border border-slate-300 px-2 py-1 text-right">{formatarQtd(totNovo)}</td>
                          <td className="border border-slate-300 px-2 py-1 text-right">{formatarQtd(totAtual)}</td>
                          <td className={`border border-slate-300 px-2 py-1 text-right ${corDif(totNovo - totAtual)}`}>{dif(totNovo - totAtual)}</td>
                        </tr>
                        <tr className="text-black">
                          <td className="border border-slate-300 px-2 py-1 text-center">Sem promoção</td>
                          <td className="border border-slate-300 px-2 py-1 text-right">{formatarQtd(novo(0))}</td>
                          <td className="border border-slate-300 px-2 py-1 text-right">{formatarQtd(atual(0))}</td>
                          <td className={`border border-slate-300 px-2 py-1 text-right ${corDif(novo(0) - atual(0))}`}>{dif(novo(0) - atual(0))}</td>
                        </tr>
                      </tbody>
                    </table>
                  );
                })()}
              </div>
            </div>
          )}

          {matriz && (
            <div className="bg-white rounded-lg shadow-lg p-4">
              <p className="text-xs font-medium text-black uppercase tracking-wide" title="Estoque de cada loja por faixa de promoção NOVA (percentual sugerido pela campanha, arredondado pra dezena). Maraponga usa a campanha do Atacado; as demais, a do Varejo. Fábrica fora. Segue os filtros da tela.">
                Análise por % — Qtd novo por loja (filtro inteiro)
              </p>
              {(() => {
                const porLoja = totaisDescontoGiro?.faixasPromoPorLoja ?? {};
                const lojas = matriz.empresas.filter((e) => e.cdEmpresa !== 1);
                const qtd = (cd: number, f: number) => porLoja[String(cd)]?.[String(f)] ?? 0;
                const totalFaixa = (f: number) => lojas.reduce((a, e) => a + qtd(e.cdEmpresa, f), 0);
                const faixas = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100].filter((f) => f <= 70 || totalFaixa(f) > 0);
                const totalLoja = (cd: number) => faixas.reduce((a, f) => a + qtd(cd, f), 0);
                const celula = 'border border-slate-300 px-2 py-1 text-right text-black';
                return (
                  <div className="mt-2 overflow-x-auto">
                    <table className="w-full text-sm border-collapse">
                      <thead>
                        <tr className="text-[11px] uppercase text-black">
                          <th className="border border-slate-300 bg-green-100 px-2 py-1 text-left">Promoção %</th>
                          {lojas.map((e) => (
                            <th key={e.cdEmpresa} className="border border-slate-300 bg-green-100 px-2 py-1 text-right whitespace-nowrap">{nomeLojaCurto(e.nome)}</th>
                          ))}
                          <th className="border border-slate-300 bg-sky-100 px-2 py-1 text-right">Total</th>
                        </tr>
                      </thead>
                      <tbody>
                        {faixas.map((f) => (
                          <React.Fragment key={f}>
                          <tr>
                            <td className="border border-slate-300 px-2 py-1 text-center text-black">{f}%</td>
                            {lojas.map((e) => (
                              <td key={e.cdEmpresa} className={celula}>
                                {totaisDescontoCarregando ? '...' : qtd(e.cdEmpresa, f) > 0 ? (
                                  <button onClick={() => abrirDetalheFaixaLoja(e.cdEmpresa, nomeLojaCurto(e.nome), f)} className="underline hover:text-blue-700" title={`Ver as referências de ${nomeLojaCurto(e.nome)} na faixa de ${f}%`}>{formatarQtd(qtd(e.cdEmpresa, f))}</button>
                                ) : formatarQtd(0)}
                              </td>
                            ))}
                            <td className={`${celula} font-semibold`}>{totaisDescontoCarregando ? '...' : formatarQtd(totalFaixa(f))}</td>
                          </tr>
                          {f === 70 && (totaisDescontoGiro?.enviadas70PorLoja && Object.keys(totaisDescontoGiro.enviadas70PorLoja).length > 0) && (
                            <tr className="text-[11px] italic text-black bg-yellow-50">
                              <td className="border border-slate-300 px-2 py-1 text-center" title="Peças que já estão contadas na linha de 70% acima por terem sido marcadas como enviadas para 70%">↳ enviadas p/ 70%</td>
                              {lojas.map((e) => <td key={e.cdEmpresa} className="border border-slate-300 px-2 py-1 text-right">{formatarQtd(totaisDescontoGiro.enviadas70PorLoja?.[String(e.cdEmpresa)] ?? 0)}</td>)}
                              <td className="border border-slate-300 px-2 py-1 text-right font-semibold">{formatarQtd(Object.values(totaisDescontoGiro.enviadas70PorLoja).reduce((a, v) => a + v, 0))}</td>
                            </tr>
                          )}
                          </React.Fragment>
                        ))}
                        <tr className="font-bold bg-yellow-200 text-black">
                          <td className="border border-slate-300 px-2 py-1 text-center">Total</td>
                          {lojas.map((e) => <td key={e.cdEmpresa} className="border border-slate-300 px-2 py-1 text-right">{formatarQtd(totalLoja(e.cdEmpresa))}</td>)}
                          <td className="border border-slate-300 px-2 py-1 text-right">{formatarQtd(faixas.reduce((a, f) => a + totalFaixa(f), 0))}</td>
                        </tr>
                        <tr className="text-black">
                          <td className="border border-slate-300 px-2 py-1 text-center">Sem promoção</td>
                          {lojas.map((e) => (
                            <td key={e.cdEmpresa} className={celula}>
                              {qtd(e.cdEmpresa, 0) > 0 ? (
                                <button onClick={() => abrirDetalheFaixaLoja(e.cdEmpresa, nomeLojaCurto(e.nome), 0)} className="underline hover:text-blue-700" title={`Ver as referências de ${nomeLojaCurto(e.nome)} sem promoção`}>{formatarQtd(qtd(e.cdEmpresa, 0))}</button>
                              ) : formatarQtd(0)}
                            </td>
                          ))}
                          <td className={`${celula} font-semibold`}>{formatarQtd(totalFaixa(0))}</td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                );
              })()}
            </div>
          )}

          <div className="flex justify-between gap-2">
            <button
              onClick={() => setModalEnviadas70Aberto(true)}
              className="px-3 py-1.5 bg-gray-100 hover:bg-gray-200 text-black rounded-md text-xs"
              title="Referências marcadas, loja a loja, nos modais da tabela por loja para subir a campanha para 70%"
            >
              Referências enviadas para 70% ({enviadas70.length})
            </button>
            <div className="flex gap-2">
            <button
              onClick={() => setMostrarPrecosCheios((v) => !v)}
              className="px-3 py-1.5 bg-gray-100 hover:bg-gray-200 text-black rounded-md text-sm flex items-center gap-1.5"
            >
              {mostrarPrecosCheios ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              {mostrarPrecosCheios ? 'Ocultar preços cheios' : 'Mostrar preços cheios'}
            </button>
            <button
              onClick={() => setRegrasAbertas(true)}
              className="px-3 py-1.5 bg-gray-100 hover:bg-gray-200 text-black rounded-md text-sm flex items-center gap-1.5"
            >
              <Info className="w-4 h-4" />
              Regras
            </button>
            </div>
          </div>

          <div className="bg-white rounded-lg shadow-lg overflow-hidden">
            <div className="px-4 pt-3 flex items-center gap-2 text-sm flex-wrap">
              <label htmlFor="giro-minimo" className="text-black">Giro maior que:</label>
              <input
                id="giro-minimo"
                type="number"
                step="0.01"
                min="0"
                placeholder="ex: 2"
                value={matrizGiroMinimo}
                onChange={(e) => setMatrizGiroMinimo(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') aplicarFiltroGiroMinimo(); }}
                className="w-24 border border-gray-300 rounded-md px-2 py-1 text-sm focus:outline-none focus:ring-1 focus:ring-rose-500"
              />
              <button
                onClick={aplicarFiltroGiroMinimo}
                disabled={matrizCarregando}
                className="px-3 py-1 bg-gray-100 hover:bg-gray-200 text-black rounded-md text-xs disabled:opacity-40 transition-colors"
              >
                Aplicar
              </button>
              {matrizGiroMinimo.trim() !== '' && (
                <button
                  onClick={limparFiltroGiroMinimo}
                  disabled={matrizCarregando}
                  className="text-xs text-black hover:text-black underline disabled:opacity-40"
                >
                  Limpar
                </button>
              )}

              <label htmlFor="meses-fl-minimo" className="text-black ml-2">Meses FL maior que:</label>
              <input
                id="meses-fl-minimo"
                type="number"
                step="1"
                min="0"
                placeholder="ex: 12"
                value={matrizMesesFLMinimo}
                onChange={(e) => setMatrizMesesFLMinimo(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') aplicarFiltroMesesFLMinimo(); }}
                className="w-24 border border-gray-300 rounded-md px-2 py-1 text-sm focus:outline-none focus:ring-1 focus:ring-rose-500"
              />
              <button
                onClick={aplicarFiltroMesesFLMinimo}
                disabled={matrizCarregando}
                className="px-3 py-1 bg-gray-100 hover:bg-gray-200 text-black rounded-md text-xs disabled:opacity-40 transition-colors"
              >
                Aplicar
              </button>
              {matrizMesesFLMinimo.trim() !== '' && (
                <button
                  onClick={limparFiltroMesesFLMinimo}
                  disabled={matrizCarregando}
                  className="text-xs text-black hover:text-black underline disabled:opacity-40"
                >
                  Limpar
                </button>
              )}
              <span className="text-sm text-black ml-2">Só quem pode ganhar ou aumentar desconto (todas as páginas):</span>
              {(['atacado', 'varejo'] as const).map((canal) => (
                <label key={canal} className="flex items-center gap-1.5 text-sm text-black cursor-pointer">
                  <input
                    type="checkbox"
                    checked={canaisOportunidade.split(',').includes(canal)}
                    disabled={matrizCarregando}
                    onChange={(e) => {
                      const atuais = new Set(canaisOportunidade.split(',').filter(Boolean));
                      if (e.target.checked) atuais.add(canal); else atuais.delete(canal);
                      const novoValor = (['atacado', 'varejo'] as const).filter((c) => atuais.has(c)).join(',');
                      setCanaisOportunidade(novoValor);
                      buscarMatriz(mesReferencia, empresasParaMatriz(), 1, matrizOrdenarPor, matrizOrdem, matrizGiroMinimo, Array.from(statusSelecionados).join(','), filtroDimensaoMatriz, novoValor);
                    }}
                  />
                  {canal === 'atacado' ? 'Atacado' : 'Varejo'}
                </label>
              ))}
              <label className="flex items-center gap-1.5 text-sm text-black cursor-pointer ml-2" title="Varejo: referências não mistas, com mais de 12 meses como FL e desconto atual de 50% ou mais mantêm o desconto que já têm, em vez de a campanha reduzir.">
                <input
                  type="checkbox"
                  checked={manterDescontoAlto}
                  disabled={matrizCarregando}
                  onChange={(e) => {
                    manterDescontoAltoRef.current = e.target.checked;
                    setManterDescontoAlto(e.target.checked);
                    setCoresPorReferencia({});
                    buscarMatriz(mesReferencia, empresasParaMatriz(), 1, matrizOrdenarPor, matrizOrdem, matrizGiroMinimo, Array.from(statusSelecionados).join(','), filtroDimensaoMatriz, canaisOportunidade);
                  }}
                />
                Manter desconto ≥ 50% (varejo, não mistas, FL &gt; 12 meses)
              </label>
              <label className="flex items-center gap-1.5 text-sm text-black cursor-pointer ml-2" title="Atacado: referências não mistas, com mais de 12 meses como FL e desconto atual de 50% ou mais mantêm o desconto que já têm, em vez de a campanha reduzir.">
                <input
                  type="checkbox"
                  checked={manterDescontoAltoAtacado}
                  disabled={matrizCarregando}
                  onChange={(e) => {
                    manterDescontoAltoAtacadoRef.current = e.target.checked;
                    setManterDescontoAltoAtacado(e.target.checked);
                    setCoresPorReferencia({});
                    buscarMatriz(mesReferencia, empresasParaMatriz(), 1, matrizOrdenarPor, matrizOrdem, matrizGiroMinimo, Array.from(statusSelecionados).join(','), filtroDimensaoMatriz, canaisOportunidade);
                  }}
                />
                Manter desconto ≥ 50% (atacado, não mistas, FL &gt; 12 meses)
              </label>
              <label className={`flex items-center gap-1.5 text-sm cursor-pointer ml-2 ${simularMesesFL13 ? 'text-amber-800 font-semibold' : 'text-black'}`} title="Simulação: referências com Meses FL de 9 a 12 entram na regra como se tivessem 13 meses (regras de mais de 12 meses). A coluna Meses FL continua mostrando o valor real.">
                <input
                  type="checkbox"
                  checked={simularMesesFL13}
                  disabled={matrizCarregando}
                  onChange={(e) => {
                    simularMesesFL13Ref.current = e.target.checked;
                    simularMesesFL13Ativo = e.target.checked;
                    setSimularMesesFL13(e.target.checked);
                    setCoresPorReferencia({});
                    buscarMatriz(mesReferencia, empresasParaMatriz(), 1, matrizOrdenarPor, matrizOrdem, matrizGiroMinimo, Array.from(statusSelecionados).join(','), filtroDimensaoMatriz, canaisOportunidade);
                  }}
                />
                Simular Meses FL de 9 a 12 como 13{simularMesesFL13 ? ' (simulação ligada)' : ''}
              </label>
              <span className="text-sm text-black ml-2">Referências:</span>
              {([['mistas', 'Mistas'], ['naoMistas', 'Não mistas']] as const).map(([valor, rotulo]) => (
                <label key={valor} className="flex items-center gap-1.5 text-sm text-black cursor-pointer">
                  <input
                    type="checkbox"
                    checked={tipoReferencia === valor}
                    disabled={matrizCarregando}
                    onChange={(e) => {
                      const novoValor = e.target.checked ? valor : '';
                      tipoReferenciaRef.current = novoValor;
                      setTipoReferencia(novoValor);
                      buscarMatriz(mesReferencia, empresasParaMatriz(), 1, matrizOrdenarPor, matrizOrdem, matrizGiroMinimo, Array.from(statusSelecionados).join(','), filtroDimensaoMatriz, canaisOportunidade);
                    }}
                  />
                  {rotulo}
                </label>
              ))}
              {canaisOportunidade && matriz && (
                <span className="text-xs text-black">{formatarQtd(matriz.totalProdutos)} referência(s) no filtro</span>
              )}
            </div>
            <div className="p-4 pb-2 flex items-center justify-between flex-wrap gap-3">
              <div>
                <h2 className="text-base font-semibold text-black">Giro por referência e loja</h2>
                <p className="text-xs text-black">
                  Cada linha é uma referência (soma de todas as cores/tamanhos dela) — uma coluna de giro por
                  loja/fábrica selecionada, e o giro total no final (estoque somado ÷ venda média somada de todas as
                  empresas do filtro).
                </p>
                <div className="flex items-center gap-3 mt-1 text-[11px] text-black">
                  <span className="flex items-center gap-1"><span className="w-2 h-2 rounded-full bg-emerald-500" /> Giro rápido</span>
                  <span className="flex items-center gap-1"><span className="w-2 h-2 rounded-full bg-amber-500" /> Atenção</span>
                  <span className="flex items-center gap-1"><span className="w-2 h-2 rounded-full bg-rose-500" /> Estoque parado (inclui sem venda nos últimos 3 meses — giro = estoque)</span>
                  <span className="flex items-center gap-1">
                    <span className="px-1 py-0.5 text-[10px] font-semibold rounded bg-gray-100 text-black border border-gray-200">SE-SV</span>
                    Sem estoque e sem venda nessa loja
                  </span>
                </div>
              </div>
              {matriz && (
                <div className="flex items-center gap-2 text-sm shrink-0">
                  <button
                    onClick={exportarMatrizCsv}
                    disabled={exportandoCsv !== null || matrizCarregando}
                    title="Baixa um CSV com TODAS as páginas do filtro atual, uma linha por referência + cor, com a regra de campanha aplicada"
                    className="px-2.5 py-1 bg-emerald-600 hover:bg-emerald-700 text-white rounded-md disabled:opacity-60 transition-colors inline-flex items-center gap-1.5"
                  >
                    {exportandoCsv ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : null}
                    {exportandoCsv
                      ? (exportandoCsv.total > 0 ? `Exportando ${exportandoCsv.feito}/${exportandoCsv.total}…` : 'Buscando referências…')
                      : 'Baixar CSV'}
                  </button>
                  <button
                    onClick={() => trocarPaginaMatriz(matrizPagina - 1)}
                    disabled={matrizCarregando || matrizPagina <= 1}
                    className="px-2.5 py-1 bg-gray-100 hover:bg-gray-200 text-black rounded-md disabled:opacity-40 transition-colors"
                  >
                    ← Anterior
                  </button>
                  <span className="text-black text-xs whitespace-nowrap">
                    Página {matriz.pagina} de {matriz.totalPaginas} ({formatarQtd(matriz.totalProdutos)} produtos)
                  </span>
                  <button
                    onClick={() => trocarPaginaMatriz(matrizPagina + 1)}
                    disabled={matrizCarregando || matrizPagina >= matriz.totalPaginas}
                    className="px-2.5 py-1 bg-gray-100 hover:bg-gray-200 text-black rounded-md disabled:opacity-40 transition-colors"
                  >
                    Próxima →
                  </button>
                </div>
              )}
            </div>

            {(filtroDimensaoMatriz || filtroLojaMatriz !== null) && (
              <div className="px-4 pb-2 flex items-center gap-2 flex-wrap">
                {filtroLojaMatriz !== null && (
                  <span className="flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium bg-rose-50 text-rose-700 border border-rose-200 rounded-md">
                    Filtrando por Loja: {empresasDisponiveis.find((e) => e.cdEmpresa === filtroLojaMatriz)?.nome || filtroLojaMatriz}
                    <button onClick={limparFiltroLojaMatriz} className="hover:text-rose-900 font-bold ml-0.5" title="Limpar filtro">
                      ×
                    </button>
                  </span>
                )}
                {filtroDimensaoMatriz && (
                  <span className="flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium bg-rose-50 text-rose-700 border border-rose-200 rounded-md">
                    Filtrando por {DIMENSOES_GIRO.find((d) => d.chave === filtroDimensaoMatriz.dimensao)?.label}: {filtroDimensaoMatriz.categoria}
                    <button onClick={limparFiltroDimensaoMatriz} className="hover:text-rose-900 font-bold ml-0.5" title="Limpar filtro">
                      ×
                    </button>
                  </span>
                )}
              </div>
            )}

            {matrizCarregando && (
              <div className="flex items-center justify-center py-12">
                <Loader2 className="w-5 h-5 animate-spin text-rose-600" />
                <span className="ml-3 text-black text-sm">Carregando...</span>
              </div>
            )}

            {!matrizCarregando && matriz && matriz.itens.length === 0 && (
              <p className="text-sm text-black py-8 text-center">
                {canaisOportunidade
                  ? 'Nenhuma referência no filtro pode ganhar ou aumentar desconto nos canais marcados.'
                  : 'Nenhum produto encontrado.'}
              </p>
            )}

            {!matrizCarregando && matriz && itensMatrizExibidos.length > 0 && (
              <>
              <div
                ref={barraTopoGiroRef}
                className={`overflow-x-auto overflow-y-hidden ${CLASSE_BARRA_ROLAGEM}`}
                onScroll={(e) => {
                  const alvo = tabelaGiroScrollRef.current;
                  if (alvo && alvo.scrollLeft !== e.currentTarget.scrollLeft) alvo.scrollLeft = e.currentTarget.scrollLeft;
                }}
              >
                <div style={{ width: larguraTabelaGiro, height: 1 }} />
              </div>
              <div
                ref={tabelaGiroScrollRef}
                className={`overflow-x-auto ${CLASSE_BARRA_ROLAGEM}`}
                onScroll={(e) => {
                  const alvo = barraTopoGiroRef.current;
                  if (alvo && alvo.scrollLeft !== e.currentTarget.scrollLeft) alvo.scrollLeft = e.currentTarget.scrollLeft;
                }}
              >
                <table className="w-full text-sm">
                  <thead className="bg-gray-50 border-b border-gray-200">
                    <tr>
                      <th className="text-left px-4 py-2 font-medium text-black sticky left-0 bg-gray-50 z-10 min-w-[100px]">
                        <button onClick={() => ordenarMatrizPor('referencia')} className="flex items-center gap-1 hover:text-black">
                          Referência{indicadorOrdenacao('referencia')}
                        </button>
                      </th>
                      <th className="text-left px-4 py-2 font-medium text-black sticky left-[100px] bg-gray-50 z-10 min-w-[220px]">
                        <button onClick={() => ordenarMatrizPor('nome')} className="flex items-center gap-1 hover:text-black">
                          Produto{indicadorOrdenacao('nome')}
                        </button>
                      </th>
                      <th className="text-right px-3 py-2 font-medium text-orange-700 bg-orange-50/60 whitespace-nowrap">
                        <button onClick={() => ordenarMatrizPor('mesesOportunidade')} className="flex items-center gap-1 ml-auto hover:text-orange-900">
                          Meses FL{indicadorOrdenacao('mesesOportunidade')}
                        </button>
                      </th>
                      {mostrarPrecosCheios && (
                        <>
                          <th className="text-right px-3 py-2 font-medium text-blue-700 bg-blue-50/60 whitespace-nowrap">
                            <button onClick={() => ordenarMatrizPor('precoFabrica')} className="flex items-center gap-1 ml-auto hover:text-blue-900">
                              Fábrica{indicadorOrdenacao('precoFabrica')}
                            </button>
                          </th>
                          <th className="text-right px-3 py-2 font-medium text-blue-700 bg-blue-50/60 whitespace-nowrap">
                            <button onClick={() => ordenarMatrizPor('precoAtacado')} className="flex items-center gap-1 ml-auto hover:text-blue-900">
                              Atacado{indicadorOrdenacao('precoAtacado')}
                            </button>
                          </th>
                          <th className="text-right px-3 py-2 font-medium text-blue-700 bg-blue-50/60 whitespace-nowrap">
                            <button onClick={() => ordenarMatrizPor('precoVarejo')} className="flex items-center gap-1 ml-auto hover:text-blue-900">
                              Varejo{indicadorOrdenacao('precoVarejo')}
                            </button>
                          </th>
                        </>
                      )}
                      <th className="text-right px-3 py-2 font-medium text-amber-700 bg-amber-50/60 whitespace-nowrap">
                        <button onClick={() => ordenarMatrizPor('precoPromo')} className="flex items-center gap-1 ml-auto hover:text-amber-900" title="Preço Promo">
                          Promo Atac{indicadorOrdenacao('precoPromo')}
                        </button>
                      </th>
                      <th className="text-right px-3 py-2 font-medium text-amber-700 bg-amber-50/60 whitespace-nowrap">
                        <button onClick={() => ordenarMatrizPor('precoPromo')} className="flex items-center gap-1 ml-auto hover:text-amber-900" title="Preço Promo">
                          Promo Var{indicadorOrdenacao('precoPromo')}
                        </button>
                      </th>
                      <th
                        className="text-right px-3 py-2 font-medium text-rose-700 bg-rose-50/60 whitespace-nowrap"
                        title="Sugestão de desconto pro Giro Total do filtro atual: <4 giro=0%, 4-6=30%, >6=50%, >6 e 12+ meses FL=60%, >6 e 24+ meses FL=70%"
                      >
                        Camp Atac
                      </th>
                      <th
                        className="text-right px-3 py-2 font-medium text-rose-700 bg-rose-50/60 whitespace-nowrap"
                        title="Sugestão de desconto pro Giro Total do filtro atual: <4 giro=0%, 4-6=30%, >6=50%, >6 e 12+ meses FL=60%, >6 e 24+ meses FL=70%"
                      >
                        Camp Var
                      </th>
                      {matriz.empresas.map((e) => (
                        <th key={e.cdEmpresa} className="text-right px-3 py-2 font-medium text-black whitespace-nowrap">
                          <button
                            onClick={() => ordenarMatrizPor(String(e.cdEmpresa))}
                            className="flex items-center gap-1 ml-auto hover:text-black"
                            title={e.nome}
                          >
                            {nomeColunaLoja(e.nome)}{indicadorOrdenacao(String(e.cdEmpresa))}
                          </button>
                        </th>
                      ))}
                      <th className="text-right px-3 py-2 font-medium text-slate-700 bg-slate-50 whitespace-nowrap">
                        <button onClick={() => ordenarMatrizPor('estoque')} className="flex items-center gap-1 ml-auto hover:text-slate-900">
                          Estoque{indicadorOrdenacao('estoque')}
                        </button>
                      </th>
                      <th className="text-right px-3 py-2 font-medium text-slate-700 bg-slate-50 whitespace-nowrap">
                        <button onClick={() => ordenarMatrizPor('totalVenda')} className="flex items-center gap-1 ml-auto hover:text-slate-900">
                          Total Venda{indicadorOrdenacao('totalVenda')}
                        </button>
                      </th>
                      <th className="text-right px-4 py-2 font-semibold text-black bg-gray-200/70 border-l-2 border-gray-300 whitespace-nowrap">
                        <button onClick={() => ordenarMatrizPor('total')} className="flex items-center gap-1 ml-auto hover:text-black">
                          Total{indicadorOrdenacao('total')}
                        </button>
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {itensMatrizExibidos.flatMap((item, idx) => {
                      const linhas: React.ReactNode[] = [linhaMatriz(item, item.referencia, idx, 0)];
                      if (coresExpandidas.has(item.referencia)) {
                        if (coresCarregando.has(item.referencia)) {
                          linhas.push(
                            <tr key={`${item.referencia}-carregando-cores`}>
                              <td colSpan={totalColunasMatriz} className="px-4 py-3 text-center text-sm text-black bg-gray-50">
                                Carregando cores...
                              </td>
                            </tr>
                          );
                        } else {
                          (coresPorReferencia[item.referencia] || []).forEach((corItem, corIdx) => {
                            linhas.push(linhaMatriz(corItem, `${item.referencia}-cor-${corItem.cor}`, corIdx, 1));
                          });
                        }
                      }
                      return linhas;
                    })}
                  </tbody>
                </table>
              </div>
              </>
            )}

            {tooltipCelula && (
              <div
                className="fixed z-50 bg-gray-900 text-white text-xs rounded px-2.5 py-1.5 shadow-lg pointer-events-none whitespace-pre-line"
                style={{ left: tooltipCelula.x + 12, top: tooltipCelula.y + 12 }}
              >
                {tooltipCelula.texto}
              </div>
            )}

            {matriz && matriz.empresasFaltantes.length > 0 && (
              <p className="text-xs text-amber-700 bg-amber-50 border-t border-amber-200 px-4 py-2">
                Sem cálculo pra {matriz.empresasFaltantes.map((e) => e.nome).join(', ')} nesse mês — as colunas dessas empresas ficam vazias até calcular.
              </p>
            )}
          </div>

          {matriz && (() => {
            const lojas = matriz.empresas.filter((e) => e.cdEmpresa !== 1);
            const celula = 'border border-slate-300 px-2 py-1 text-right text-black';
            const rotulo = (f: string) => `R$ ${parseFloat(f).toFixed(2).replace('.', ',')}`;
            const renderTabela = (porLoja: Record<string, Record<string, number>>) => {
              const qtd = (cd: number, f: string) => porLoja[String(cd)]?.[f] ?? 0;
              const totalFaixa = (f: string) => lojas.reduce((a, e) => a + qtd(e.cdEmpresa, f), 0);
              const faixasComPromo = Array.from(new Set(Object.values(porLoja).flatMap((m) => Object.keys(m))))
                .filter((f) => f !== '0')
                .sort((a, b) => parseFloat(a) - parseFloat(b))
                .filter((f) => totalFaixa(f) > 0);
              const totalLoja = (cd: number) => faixasComPromo.reduce((a, f) => a + qtd(cd, f), 0);
              return (
                <div className="mt-2 overflow-x-auto">
                  <table className="w-full text-sm border-collapse">
                    <thead>
                      <tr className="text-[11px] uppercase text-black">
                        <th className="border border-slate-300 bg-green-100 px-2 py-1 text-left">Preço promoção</th>
                        {lojas.map((e) => (
                          <th key={e.cdEmpresa} className="border border-slate-300 bg-green-100 px-2 py-1 text-right whitespace-nowrap">{nomeLojaCurto(e.nome)}</th>
                        ))}
                        <th className="border border-slate-300 bg-sky-100 px-2 py-1 text-right">Total</th>
                      </tr>
                    </thead>
                    <tbody>
                      {faixasComPromo.map((f) => (
                        <tr key={f}>
                          <td className="border border-slate-300 px-2 py-1 text-center text-black">{rotulo(f)}</td>
                          {lojas.map((e) => (
                            <td key={e.cdEmpresa} className={celula}>{totaisDescontoCarregando ? '...' : formatarQtd(qtd(e.cdEmpresa, f))}</td>
                          ))}
                          <td className={`${celula} font-semibold`}>{totaisDescontoCarregando ? '...' : formatarQtd(totalFaixa(f))}</td>
                        </tr>
                      ))}
                      <tr className="font-bold bg-yellow-200 text-black">
                        <td className="border border-slate-300 px-2 py-1 text-center">Total</td>
                        {lojas.map((e) => <td key={e.cdEmpresa} className="border border-slate-300 px-2 py-1 text-right">{formatarQtd(totalLoja(e.cdEmpresa))}</td>)}
                        <td className="border border-slate-300 px-2 py-1 text-right">{formatarQtd(faixasComPromo.reduce((a, f) => a + totalFaixa(f), 0))}</td>
                      </tr>
                      {totalFaixa('0') > 0 && (
                        <tr className="text-black">
                          <td className="border border-slate-300 px-2 py-1 text-center">Sem promoção</td>
                          {lojas.map((e) => <td key={e.cdEmpresa} className={celula}>{formatarQtd(qtd(e.cdEmpresa, '0'))}</td>)}
                          <td className={`${celula} font-semibold`}>{formatarQtd(totalFaixa('0'))}</td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              );
            };
            const porGrupo = totaisDescontoGiro?.faixasPrecoPorGrupo ?? {};
            const totalGrupo = (g: string) => Object.values(porGrupo[g] ?? {}).reduce((a, m) => a + Object.entries(m).filter(([f]) => f !== '0').reduce((x, [, v]) => x + v, 0), 0);
            const grupos = Object.keys(porGrupo).sort((a, b) => totalGrupo(b) - totalGrupo(a));
            return (
              <>
                <div className="bg-white rounded-lg shadow-lg p-4">
                  <p className="text-xs font-medium text-black uppercase tracking-wide" title="Estoque de cada loja por faixa de PREÇO da promoção ATUAL (mesmas faixas do arredondamento da campanha: 9,90 / 19,90 / 29,90...). Maraponga usa o preço da promoção do Atacado; as demais lojas, o da promoção do Varejo. Só aparecem as faixas que têm estoque.">
                    Análise por faixa de preço — Qtd atual por loja (filtro inteiro)
                  </p>
                  {renderTabela(totaisDescontoGiro?.faixasPrecoPorLoja ?? {})}
                </div>
                {grupos.length > 0 && (
                  <div className="bg-white rounded-lg shadow-lg p-4">
                    <p className="text-xs font-medium text-black uppercase tracking-wide" title="A mesma tabela de faixa de preço, separada por grupo (classificação 'grupo' do filtro). Ordenado pelo estoque em promoção. Clique no grupo para abrir.">
                      Análise por faixa de preço — por grupo
                    </p>
                    <div className="mt-2 space-y-2">
                      {grupos.map((g) => (
                        <details key={g} className="border border-slate-200 rounded-md">
                          <summary className="cursor-pointer px-3 py-1.5 text-sm font-medium text-black bg-slate-50 hover:bg-slate-100 flex justify-between">
                            <span>{g}</span>
                            <span className="font-normal text-xs text-black">{formatarQtd(totalGrupo(g))} un. em promoção</span>
                          </summary>
                          <div className="px-3 pb-3">{renderTabela(porGrupo[g])}</div>
                        </details>
                      ))}
                    </div>
                  </div>
                )}
              </>
            );
          })()}

          {modalEnviadas70Aberto && (
            <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4" onClick={() => setModalEnviadas70Aberto(false)}>
              <div className="bg-white rounded-lg shadow-xl w-[98vw] max-w-[1500px] max-h-[94vh] flex flex-col" onClick={(e) => e.stopPropagation()}>
                <div className="flex items-center justify-between px-5 py-3 border-b border-gray-200">
                  <div>
                    <h2 className="text-base font-semibold text-black">Referências enviadas para 70%</h2>
                    <p className="text-xs text-black">Marcadas nos modais da tabela por loja. Cada referência/cor conta uma vez só (o desconto vale pra rede toda do canal).</p>
                  </div>
                  <div className="flex items-center gap-2">
                    {enviadas70.length > 0 && <button onClick={baixarCsvEnviadas70} className="px-3 py-1.5 bg-gray-100 hover:bg-gray-200 text-black rounded-md text-sm">Baixar CSV</button>}
                    {enviadas70.length > 0 && <button onClick={limparEnviadas70} className="px-3 py-1.5 border border-red-300 text-red-700 rounded-md text-sm hover:bg-red-50">Limpar lista</button>}
                    <button onClick={() => setModalEnviadas70Aberto(false)} className="text-black" aria-label="Fechar"><X className="w-5 h-5" /></button>
                  </div>
                </div>
                <div className="flex-1 overflow-auto">
                  {enviadas70.length === 0 ? (
                    <p className="p-6 text-sm text-black">Nenhuma referência marcada ainda. Abra uma quantidade da tabela &quot;Qtd novo por loja&quot; e marque as referências.</p>
                  ) : (
                    <table className="w-full min-w-[1200px] border-collapse text-sm text-black whitespace-nowrap">
                      <thead className="sticky top-0 bg-gray-100">
                        <tr className="text-[11px] uppercase">
                          <th className="px-3 py-2 text-left">Referência</th>
                          <th className="px-3 py-2 text-left min-w-[260px]">Descrição</th>
                          <th className="px-3 py-2 text-left">Cor</th>
                          <th className="px-3 py-2 text-left">Canal</th>
                          <th className="px-3 py-2 text-left">Marcada na loja</th>
                          <th className="px-3 py-2 text-right">Estoque rede</th>
                          <th className="px-3 py-2 text-right">Preço campanha</th>
                          <th className="px-3 py-2 text-right">Preço a 70%</th>
                          <th className="px-3 py-2 text-right">Dif. por peça</th>
                          <th className="px-3 py-2 text-right">Impacto (R$)</th>
                          <th className="px-3 py-2"></th>
                        </tr>
                      </thead>
                      <tbody>
                        {enviadas70.map((e) => {
                          const m = (v: number | null) => (v == null ? '-' : v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }));
                          return (
                            <tr key={e.id} className="border-t border-gray-100 hover:bg-rose-50">
                              <td className="px-3 py-1.5 font-mono text-xs">{e.referencia}</td>
                              <td className="px-3 py-1.5 whitespace-normal">{e.nome}</td>
                              <td className="px-3 py-1.5">{e.cor || '-'}</td>
                              <td className="px-3 py-1.5">{e.canal === 'atacado' ? 'Atacado' : 'Varejo'}</td>
                              <td className="px-3 py-1.5">{e.lojaOrigem ?? '-'}</td>
                              <td className="px-3 py-1.5 text-right">{formatarQtd(e.estoqueRede)}</td>
                              <td className="px-3 py-1.5 text-right">{m(e.precoCampanha)}</td>
                              <td className="px-3 py-1.5 text-right">{m(e.preco70)}</td>
                              <td className={`px-3 py-1.5 text-right ${(e.difPeca ?? 0) > 0 ? 'text-red-700' : ''}`}>{m(e.difPeca)}</td>
                              <td className={`px-3 py-1.5 text-right font-semibold ${(e.impacto ?? 0) > 0 ? 'text-red-700' : ''}`}>{m(e.impacto)}</td>
                              <td className="px-3 py-1.5 text-right"><button onClick={() => removerEnviada70(e)} className="text-xs underline text-black hover:text-red-700">remover</button></td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  )}
                </div>
                {enviadas70.length > 0 && (() => {
                  const moedaRod = (v: number) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
                  const total = enviadas70.reduce((a, e) => a + (e.impacto ?? 0), 0);
                  const pecas = enviadas70.reduce((a, e) => a + e.estoqueRede, 0);
                  const porLoja = new Map<string, { n: number; impacto: number }>();
                  for (const e of enviadas70) { const k = e.lojaOrigem ?? '-'; const x = porLoja.get(k) ?? { n: 0, impacto: 0 }; x.n += 1; x.impacto += e.impacto ?? 0; porLoja.set(k, x); }
                  return (
                    <div className="border-t-2 border-gray-300 bg-yellow-50 px-5 py-3 text-sm text-black space-y-1">
                      <div className="flex flex-wrap items-center gap-x-6">
                        <span className="font-semibold">{enviadas70.length} referência/cor · {formatarQtd(pecas)} peças na rede</span>
                        <span className="font-bold text-red-700">Impacto total de subir para 70%: {moedaRod(total)}</span>
                      </div>
                      <div className="text-xs">Por loja onde foram marcadas: {Array.from(porLoja.entries()).map(([k, x]) => `${k}: ${x.n} (${moedaRod(x.impacto)})`).join(' · ')}</div>
                    </div>
                  );
                })()}
              </div>
            </div>
          )}

          {detalheFaixaLoja && (
            <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4" onClick={() => setDetalheFaixaLoja(null)}>
              <div className="bg-white rounded-lg shadow-xl w-[98vw] max-w-[1700px] max-h-[94vh] flex flex-col" onClick={(e) => e.stopPropagation()}>
                <div className="flex items-center justify-between px-5 py-3 border-b border-gray-200">
                  <div>
                    <h2 className="text-base font-semibold text-black">
                      {detalheFaixaLoja.nomeLoja} — {detalheFaixaLoja.faixa === 0 ? 'sem promoção' : `campanha nova de ${detalheFaixaLoja.faixa}%`}
                    </h2>
                    <p className="text-xs text-black">
                      {detalheFaixaLoja.carregando ? 'Buscando referências…' : `${formatarQtd(detalheFaixaLoja.itens.length)} referência/cor · ${formatarQtd(detalheFaixaLoja.itens.reduce((a, i) => a + i.estoque, 0))} peças (segue os filtros da tela)`}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    {!detalheFaixaLoja.carregando && detalheFaixaLoja.itens.some((i) => chavesEnviadas.has(chaveEnviada(i.referencia, i.cor, canalDaLoja(detalheFaixaLoja.cdLoja)))) && (
                      <button
                        onClick={() => alternarEnviada70(detalheFaixaLoja.itens.filter((i) => chavesEnviadas.has(chaveEnviada(i.referencia, i.cor, canalDaLoja(detalheFaixaLoja.cdLoja)))), false)}
                        className="px-3 py-1.5 border border-gray-300 hover:bg-gray-50 text-black rounded-md text-sm"
                      >
                        Desmarcar todas
                      </button>
                    )}
                    {!detalheFaixaLoja.carregando && detalheFaixaLoja.itens.length > 0 && (
                      <button onClick={baixarCsvDetalheFaixa} className="px-3 py-1.5 bg-gray-100 hover:bg-gray-200 text-black rounded-md text-sm">Baixar CSV</button>
                    )}
                    <button onClick={() => setDetalheFaixaLoja(null)} className="text-black hover:text-black" aria-label="Fechar"><X className="w-5 h-5" /></button>
                  </div>
                </div>
                <div className="flex-1 overflow-auto">
                  {detalheFaixaLoja.erro ? (
                    <p className="p-6 text-sm text-red-700">{detalheFaixaLoja.erro}</p>
                  ) : detalheFaixaLoja.carregando ? (
                    <div className="flex items-center justify-center gap-2 py-12 text-black"><Loader2 className="w-5 h-5 animate-spin" /> Calculando…</div>
                  ) : detalheFaixaLoja.itens.length === 0 ? (
                    <p className="p-6 text-sm text-black">Nenhuma referência nessa faixa com os filtros atuais.</p>
                  ) : (
                    <table className="w-full min-w-[1400px] border-collapse text-sm text-black whitespace-nowrap">
                      <thead className="sticky top-0 bg-gray-100">
                        <tr className="text-[11px] uppercase">
                          <th className="px-2 py-2 text-center">
                            <input
                              type="checkbox"
                              aria-label="Selecionar todas"
                              checked={detalheFaixaLoja.itens.length > 0 && detalheFaixaLoja.itens.every((i) => chavesEnviadas.has(chaveEnviada(i.referencia, i.cor, canalDaLoja(detalheFaixaLoja.cdLoja))))}
                              onChange={(e) => alternarEnviada70(detalheFaixaLoja.itens, e.target.checked)}
                            />
                          </th>
                          <th className="px-3 py-2 text-left">Referência</th>
                          <th className="px-3 py-2 text-left min-w-[280px]">Descrição</th>
                          <th className="px-3 py-2 text-left">Cor</th>
                          <th className="px-3 py-2 text-right">Estoque loja</th>
                          <th className="px-3 py-2 text-right" title="Estoque de todas as lojas do canal (varejo: todas menos Maraponga e Fábrica) - o desconto vale pra rede toda">Estoque rede</th>
                          <th className="px-3 py-2 text-right">Desc. atual</th>
                          <th className="px-3 py-2 text-right">Campanha</th>
                          <th className="px-3 py-2 text-right">Preço campanha</th>
                          <th className="px-3 py-2 text-right">Preço a 70%</th>
                          <th className="px-3 py-2 text-right">Dif. por peça</th>
                          <th className="px-3 py-2 text-right">Impacto (R$)</th>
                          <th className="px-3 py-2 text-right">Giro</th>
                          <th className="px-3 py-2 text-right">Meses FL</th>
                          <th className="px-3 py-2 text-center">Regra</th>
                        </tr>
                      </thead>
                      <tbody>
                        {detalheFaixaLoja.itens.map((i, idx) => {
                          const marcado = chavesEnviadas.has(chaveEnviada(i.referencia, i.cor, canalDaLoja(detalheFaixaLoja.cdLoja)));
                          const difPeca = i.precoCampanha != null && i.preco70 != null ? i.precoCampanha - i.preco70 : null;
                          const estRede = i.estoqueRede ?? i.estoque;
                          const impacto = difPeca !== null ? difPeca * estRede : null;
                          const moedaDet = (v: number | null | undefined) => (v == null ? '-' : v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }));
                          return (
                            <tr key={`${i.referencia}-${i.cor}-${idx}`} className={`border-t border-gray-100 hover:bg-rose-50 ${marcado ? 'bg-rose-50' : ''}`}>
                              <td className="px-2 py-1.5 text-center">
                                <input
                                  type="checkbox"
                                  checked={marcado}
                                  onChange={() => alternarEnviada70([i], !marcado)}
                                />
                              </td>
                              <td className="px-3 py-1.5 font-mono text-xs">{i.referencia}</td>
                              <td className="px-3 py-1.5 whitespace-normal min-w-[280px]">
                                {i.nome}
                                {i.enviada70 && i.faixaOriginal !== undefined && i.faixaOriginal !== detalheFaixaLoja.faixa && (
                                  <span className="ml-2 px-1.5 py-0.5 text-[10px] rounded bg-yellow-200">veio de {i.faixaOriginal}%</span>
                                )}
                                {i.enviada70 && i.faixaOriginal === detalheFaixaLoja.faixa && detalheFaixaLoja.faixa !== 70 && (
                                  <span className="ml-2 px-1.5 py-0.5 text-[10px] rounded bg-yellow-200">já enviada p/ 70%</span>
                                )}
                              </td>
                              <td className="px-3 py-1.5">{i.cor ?? '-'}</td>
                              <td className="px-3 py-1.5 text-right font-semibold">{formatarQtd(i.estoque)}</td>
                              <td className="px-3 py-1.5 text-right">{formatarQtd(estRede)}</td>
                              <td className="px-3 py-1.5 text-right">{String(i.descontoAtual).replace('.', ',')}%</td>
                              <td className="px-3 py-1.5 text-right">{String(i.pctCampanha).replace('.', ',')}%</td>
                              <td className="px-3 py-1.5 text-right">{moedaDet(i.precoCampanha)}</td>
                              <td className="px-3 py-1.5 text-right">{moedaDet(i.preco70)}</td>
                              <td className={`px-3 py-1.5 text-right ${difPeca !== null && difPeca > 0 ? 'text-red-700' : ''}`}>{moedaDet(difPeca)}</td>
                              <td className={`px-3 py-1.5 text-right font-semibold ${impacto !== null && impacto > 0 ? 'text-red-700' : ''}`}>{moedaDet(impacto)}</td>
                              <td className="px-3 py-1.5 text-right">{i.giro === null ? '-' : i.giro.toFixed(2).replace('.', ',')}</td>
                              <td className="px-3 py-1.5 text-right">{i.mesesFL ?? '-'}</td>
                              <td className="px-3 py-1.5 text-center">{i.regra}{i.mista ? ' (mista)' : ''}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  )}
                </div>
                {!detalheFaixaLoja.carregando && enviadas70.length > 0 && (() => {
                  const canalAtual = canalDaLoja(detalheFaixaLoja.cdLoja);
                  const sel = detalheFaixaLoja.itens.filter((i) => chavesEnviadas.has(chaveEnviada(i.referencia, i.cor, canalAtual)));
                  const impactoSel = sel.reduce((a, i) => a + (i.precoCampanha != null && i.preco70 != null ? (i.precoCampanha - i.preco70) * (i.estoqueRede ?? i.estoque) : 0), 0);
                  const pecasSel = sel.reduce((a, i) => a + (i.estoqueRede ?? i.estoque), 0);
                  const impactoTotal = enviadas70.reduce((a, e) => a + (e.impacto ?? 0), 0);
                  const moedaRod = (v: number) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
                  return (
                    <div className="border-t-2 border-gray-300 bg-yellow-50 px-5 py-3 text-sm text-black flex flex-wrap items-center gap-x-6 gap-y-1">
                      <span className="font-semibold">Nesta lista: {sel.length} marcada(s) · {formatarQtd(pecasSel)} peças na rede · impacto <strong className="text-red-700">{moedaRod(impactoSel)}</strong></span>
                      <span className="font-bold text-red-700">Total enviado para 70% (todas as lojas): {enviadas70.length} ref/cor · {moedaRod(impactoTotal)}</span>
                      <button onClick={() => { setDetalheFaixaLoja(null); setModalEnviadas70Aberto(true); }} className="underline text-black text-xs">Ver lista completa</button>
                    </div>
                  );
                })()}
              </div>
            </div>
          )}

          {fotoTooltip && (
            <div
              className="fixed z-50 bg-white border border-gray-200 rounded-lg shadow-xl p-1.5 pointer-events-none"
              style={{ left: fotoTooltip.x + 12, top: fotoTooltip.y + 12 }}
            >
              {fotoTooltip.carregando ? (
                <div className="w-[400px] h-[200px] flex items-center justify-center text-xs text-black">
                  Carregando...
                </div>
              ) : fotoTooltip.url && !fotoTooltip.erro ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={fotoTooltip.url}
                  alt={fotoTooltip.referencia}
                  className="block w-[400px] h-[400px] object-contain rounded"
                  onError={() => imagemFalhou(fotoTooltip.referencia)}
                />
              ) : (
                <div className="w-[400px] h-[200px] flex items-center justify-center text-center text-xs text-black">
                  {fotoTooltip.erro ? 'Não foi possível carregar a imagem' : 'Sem foto na loja'}
                </div>
              )}
            </div>
          )}

          {regrasAbertas && (
            <div
              className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4"
              onClick={() => setRegrasAbertas(false)}
            >
              <div
                className="bg-white rounded-lg shadow-xl max-w-2xl w-full max-h-[85vh] overflow-y-auto"
                onClick={(e) => e.stopPropagation()}
              >
                <div className="flex items-center justify-between px-5 py-3 border-b border-gray-200 sticky top-0 bg-white">
                  <h2 className="text-base font-semibold text-black">Regras da tela de Giro</h2>
                  <button onClick={() => setRegrasAbertas(false)} className="text-black hover:text-black">
                    <X className="w-5 h-5" />
                  </button>
                </div>
                <div className="p-5 space-y-6">
                  <div>
                    <h3 className="text-sm font-semibold text-black mb-2">Estoque e venda média (cálculo do giro)</h3>
                    <p className="text-xs text-black mb-2">
                      <strong>Estoque:</strong> se o mês filtrado for o mês atual, usa o estoque de hoje (tempo real);
                      se for um mês passado, usa o estoque no 1º dia daquele mês.
                    </p>
                    <p className="text-xs text-black mb-1"><strong>Venda média</strong> depende de cada referência:</p>
                    <ul className="text-xs text-black list-disc pl-5 space-y-1">
                      <li>
                        <strong>Sem Meses FL</strong> (não está em oportunidade): média dos 3 meses cheios anteriores
                        ao mês filtrado, soma ÷ 3.
                      </li>
                      <li>
                        <strong>Meses FL = 0</strong> (virou oportunidade neste ciclo): só o último mês fechado antes
                        do mês filtrado, sem dividir.
                      </li>
                      <li>
                        <strong>Meses FL {'>'} 0</strong>: soma dos meses já fechados do semestre do mês filtrado
                        (1º semestre = jan-jun, 2º semestre = jul-dez), dividida pela quantidade desses meses
                        fechados — nunca fixo em 6, pra não afundar o giro quando faltam meses pra fechar o
                        semestre. Se o mês filtrado for o 1º do semestre (jan ou jul, nenhum mês fechado ainda),
                        cai na mesma regra do Meses FL = 0 (só o último mês fechado).
                      </li>
                    </ul>
                    <p className="text-xs text-black mt-2">
                      <strong>Giro = estoque ÷ venda média.</strong> Quando não há venda nenhuma no período mas há
                      estoque, o giro usa o <strong>próprio estoque</strong> como valor (em vez de ficar sem giro) —
                      produto parado há meses com peça sobrando é o pior caso de giro na prática, não um caso sem
                      informação. Vale em tudo que usa giro: coluna Total, ordenação, filtro &quot;Giro maior que
                      X&quot;, gráficos e sugestão de desconto. Só fica sem giro (badge SE-SV) quando não há estoque
                      nem venda nenhuma.
                    </p>
                  </div>

                  <div>
                    <h3 className="text-sm font-semibold text-black mb-2">Percentual de desconto (por Giro e Meses FL)</h3>
                    <p className="text-xs text-black mb-2">
                      Cada regra tem um número — esse mesmo número aparece entre parênteses ao lado do percentual nas
                      colunas Camp Atac/Camp Var da tabela, indicando qual regra decidiu a sugestão daquela ref+cor
                      (passe o mouse na célula pra ver a descrição completa).
                    </p>
                    <table className="w-full text-sm border border-gray-200 rounded-md overflow-hidden">
                      <thead className="bg-gray-50 border-b border-gray-200">
                        <tr>
                          <th className="text-left px-3 py-2 font-medium text-black w-10">Nº</th>
                          <th className="text-left px-3 py-2 font-medium text-black">Giro</th>
                          <th className="text-right px-3 py-2 font-medium text-black">Percentual</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-gray-100">
                        {REGRAS_PERCENTUAL_CAMPANHA.map((r) => (
                          <tr key={r.giro}>
                            <td className="px-3 py-1.5 text-black font-mono">{r.numero}</td>
                            <td className="px-3 py-1.5 text-black">{r.giro}</td>
                            <td className="px-3 py-1.5 text-right text-black">{r.percentual}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    <p className="text-xs text-black mt-2">
                      <strong>Regras 3, 4 e 5 (giro {'>'} 6):</strong> o desconto final olha o <strong>desconto que o canal já tem</strong> (colunas
                      Promo Atac / Promo Var; sem promoção = 0%), separadamente no Atacado e no Varejo: desconto atual
                      de <strong>0% a 10,99% → 30%</strong>; de <strong>11% a 30% → 50%</strong>; <strong>fora dessas faixas
                      (acima de 30%) segue a escadinha normal</strong> (50/60/70% da tabela acima). Vale para
                      referências não mistas (referência mista cai nas regras 7/8).
                    </p>
                    <p className="text-xs text-black mt-2">
                      <strong>Referência não mista:</strong> a regra é decidida pelo{' '}
                      <strong>giro da referência inteira</strong> e pelo <strong>menor Meses FL entre as cores</strong>, e
                      todas as cores caem na mesma regra e recebem o mesmo percentual. Nas regras 3/4/5 o desconto atual
                      considerado é o <strong>maior entre as cores</strong> (por canal), e a regra {REGRA_EXCECAO_30_FIXO} só vale se
                      <strong>nenhuma cor</strong> da referência tiver promoção ativa.
                    </p>
                    <p className="text-xs text-black mt-2">
                      Quando o giro bate em mais de uma faixa junto com Meses FL, a faixa de Meses FL manda mais (ex:
                      giro {'>'} 6 com 12+ meses FL usa a regra 4, não a 3).
                    </p>
                    <p className="text-xs text-black mt-2">
                      <strong>Regra {REGRA_EXCECAO_30_FIXO} (exceção):</strong> Giro {'≥'} 6 e Meses FL {'>'} 0 (já
                      passou pelo menos 1 mês como oportunidade) e sem nenhuma promoção Atacado/Varejo ativa agora —
                      sempre 30%, em vez dos 50/60/70% que a escada acima daria. Giro {'<'} 6 não entra nessa
                      exceção, segue a escada normal.
                    </p>
                    <p className="text-xs text-black mt-2">
                      <strong>Regras {REGRA_KISS_ME_30} e {REGRA_KISS_ME_0} (exceção — qualquer família/linha):</strong> só valem quando a
                      referência é <strong>mista</strong>: tem produto com status <strong>EM LINHA, EM LINHA NAO COMPRAR MP,
                      EM LINHA NAO PRODUZ ou NOVA COLECAO</strong> (com estoque ou venda) junto com produto em
                      <strong>oportunidade</strong>. Outros status (ex: LEVE DEFEITO) não tornam a referência mista. Nesse caso, substituem a escada acima inteira
                      (não se combinam com ela nem com a regra {REGRA_EXCECAO_30_FIXO}): regra {REGRA_KISS_ME_30} —
                      Giro {'>'} 6 e Meses FL {' > '}18 → 30%; regra {REGRA_KISS_ME_0} — fora dessa condição → 0%
                      (sem sugestão de desconto). Sem produto nesses status em linha, a referência não é mista — segue a escada normal.
                    </p>
                    <p className="text-xs text-black mt-2">
                      <strong>Regra {REGRA_MINIMO_50_APOS_12M} (referência não mista, mais de 12 meses como FL):</strong> independente do
                      giro (inclusive sem giro) o desconto sugerido é de <strong>no mínimo 50%</strong>. Giro {'>'} 6 com promoção
                      ativa continua nas regras 4/5 (60/70%), mas a escadinha por desconto atual nunca devolve menos de 50% nelas;
                      todos os outros casos (giro {'≤'} 6, sem giro ou sem promoção ativa) ficam em 50% fixo. Vale antes das
                      regras 1, 2, 6 e 10. Não vale para referência mista (regras {REGRA_KISS_ME_30}/{REGRA_KISS_ME_0}).
                    </p>
                    <p className="text-xs text-black mt-2">
                      <strong>Regra {REGRA_SEM_MESES_FL}:</strong> sem Meses FL preenchido (referência nunca virou
                      oportunidade) — sem sugestão de campanha. <strong>Regra {REGRA_SEM_GIRO}:</strong> sem giro
                      (sem estoque e sem venda nenhuma) — sem sugestão de campanha.
                    </p>
                  </div>

                  <div>
                    <h3 className="text-sm font-semibold text-black mb-2">Arredondamento do preço (Camp Atac / Camp Var)</h3>
                    <p className="text-xs text-black mb-2">
                      Depois de aplicar o desconto, o preço é arredondado pro teto da faixa de R$10 em que ele cai,
                      terminando em ,90. A regra se repete a cada R$10 indefinidamente pra cima (passe o mouse na
                      célula da tabela pra ver o preço real, sem arredondamento).
                    </p>
                    <table className="w-full text-sm border border-gray-200 rounded-md overflow-hidden">
                      <thead className="bg-gray-50 border-b border-gray-200 sticky top-0">
                        <tr>
                          <th className="text-left px-3 py-1.5 font-medium text-black">De</th>
                          <th className="text-left px-3 py-1.5 font-medium text-black">Até</th>
                          <th className="text-right px-3 py-1.5 font-medium text-black">Venda R$</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-gray-100">
                        {REGRAS_ARREDONDAMENTO.map((r) => (
                          <tr key={r.de}>
                            <td className="px-3 py-1 text-black">{r.de}</td>
                            <td className="px-3 py-1 text-black">{r.ate}</td>
                            <td className="px-3 py-1 text-right text-black">{r.venda}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
