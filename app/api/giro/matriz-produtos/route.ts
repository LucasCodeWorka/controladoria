import { NextRequest, NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

const PYTHON_API_URL = process.env.PYTHON_API_URL || 'http://127.0.0.1:8000';

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const mesReferencia = searchParams.get('mesReferencia');
    const empresas = searchParams.get('empresas');
    const pagina = searchParams.get('pagina');
    const porPagina = searchParams.get('porPagina');
    const ordenarPor = searchParams.get('ordenarPor');
    const ordem = searchParams.get('ordem');
    const giroMinimo = searchParams.get('giroMinimo');
    const status = searchParams.get('status');
    const dimensaoFiltro = searchParams.get('dimensaoFiltro');
    const categoriaFiltro = searchParams.get('categoriaFiltro');
    const oportunidadeDesconto = searchParams.get('oportunidadeDesconto');
    const canaisDesconto = searchParams.get('canaisDesconto');
    const manterDescontoAlto = searchParams.get('manterDescontoAlto');
    const manterDescontoAltoAtacado = searchParams.get('manterDescontoAltoAtacado');
    const simularMesesFL13 = searchParams.get('simularMesesFL13');
    const linha = searchParams.get('linha');
    const familia = searchParams.get('familia');
    const grupo = searchParams.get('grupo');
    const colecao = searchParams.get('colecao');
    const referenciaBusca = searchParams.get('referenciaBusca');
    const mesesFLMinimo = searchParams.get('mesesFLMinimo');
    const tipoReferencia = searchParams.get('tipoReferencia');
    const params = new URLSearchParams();
    if (mesReferencia) params.set('mesReferencia', mesReferencia);
    if (empresas) params.set('empresas', empresas);
    if (pagina) params.set('pagina', pagina);
    if (porPagina) params.set('porPagina', porPagina);
    if (ordenarPor) params.set('ordenarPor', ordenarPor);
    if (ordem) params.set('ordem', ordem);
    if (giroMinimo) params.set('giroMinimo', giroMinimo);
    if (status) params.set('status', status);
    if (dimensaoFiltro) params.set('dimensaoFiltro', dimensaoFiltro);
    if (categoriaFiltro) params.set('categoriaFiltro', categoriaFiltro);
    if (oportunidadeDesconto) params.set('oportunidadeDesconto', oportunidadeDesconto);
    if (canaisDesconto) params.set('canaisDesconto', canaisDesconto);
    if (manterDescontoAlto) params.set('manterDescontoAlto', manterDescontoAlto);
    if (manterDescontoAltoAtacado) params.set('manterDescontoAltoAtacado', manterDescontoAltoAtacado);
    if (simularMesesFL13) params.set('simularMesesFL13', simularMesesFL13);
    if (linha) params.set('linha', linha);
    if (familia) params.set('familia', familia);
    if (grupo) params.set('grupo', grupo);
    if (colecao) params.set('colecao', colecao);
    if (referenciaBusca) params.set('referenciaBusca', referenciaBusca);
    if (mesesFLMinimo) params.set('mesesFLMinimo', mesesFLMinimo);
    if (tipoReferencia) params.set('tipoReferencia', tipoReferencia);

    const response = await fetch(`${PYTHON_API_URL}/api/giro/matriz-produtos?${params.toString()}`, {
      method: 'GET',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
    });
    const data = await response.json();
    return NextResponse.json(data, { status: response.status });
  } catch (error) {
    console.error('Erro ao buscar matriz de produtos do giro:', error);
    return NextResponse.json({ error: 'Erro ao buscar matriz de produtos do giro' }, { status: 500 });
  }
}
