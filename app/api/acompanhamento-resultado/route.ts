import { NextRequest, NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

const PYTHON_API_URL = process.env.PYTHON_API_URL || 'http://127.0.0.1:8000';

export async function GET(request: NextRequest) {
  try {
    const sp = new URL(request.url).searchParams;
    const ano = sp.get('ano') || '';
    const forcar = sp.get('forcar') === 'true' ? '&forcar=true' : '';
    const response = await fetch(
      `${PYTHON_API_URL}/api/acompanhamento-resultado?ano=${encodeURIComponent(ano)}${forcar}`,
      { method: 'GET', cache: 'no-store' }
    );
    const data = await response.json();
    return NextResponse.json(data, { status: response.status });
  } catch (error) {
    console.error('Erro ao buscar acompanhamento de resultado:', error);
    return NextResponse.json({ error: 'Erro ao buscar acompanhamento de resultado' }, { status: 500 });
  }
}
