import { NextRequest, NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

const PYTHON_API_URL = process.env.PYTHON_API_URL || 'http://127.0.0.1:8000';

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const params = new URLSearchParams();
    for (const nome of ['dt_inicio', 'dt_fim', 'empresas', 'base']) {
      const valor = searchParams.get(nome);
      if (valor) params.set(nome, valor);
    }
    const response = await fetch(`${PYTHON_API_URL}/api/fluxo-caixa/mp-ano-anterior?${params.toString()}`, {
      method: 'GET',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
    });
    const data = await response.json();
    return NextResponse.json(data, { status: response.status });
  } catch (error) {
    console.error('Erro ao buscar matéria-prima do ano anterior:', error);
    return NextResponse.json({ error: 'Erro ao buscar matéria-prima do ano anterior' }, { status: 500 });
  }
}
