import asyncio

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
import dre_cache
import cache_telas
from database import close_all_connections

from routers import health, indicadores, dre, classificacao, analise_executiva, cmv_detalhado, giro, estoque_tempo, foto, analisador_dre, balanco_patrimonial, fluxo_caixa, fluxo_cenarios, dre_projetada, quebra_pedidos, endividamento, giro_enviadas_70, balanco_lojas, acompanhamento_resultado
from routers.giro import loop_recalculo_automatico_giro

app = FastAPI(
    title="Liebe DRE API",
    description="API para DRE e Indicadores - Liebe Controladoria",
    version="1.0.0"
)

import os

# Configurar CORS - aceitar localhost e domínios do Render
cors_origins = [
    "http://localhost:3000",
    "http://127.0.0.1:3000",
    "http://localhost:3001",
    "http://127.0.0.1:3001",
]

# Adicionar domínio do frontend no Render (variável de ambiente)
frontend_url = os.getenv("FRONTEND_URL")
if frontend_url:
    cors_origins.append(frontend_url)

# Adicionar qualquer domínio .onrender.com
cors_origins.append("https://*.onrender.com")

app.add_middleware(
    CORSMiddleware,
    allow_origins=cors_origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
    allow_origin_regex=r"https://.*\.onrender\.com",
)

app.include_router(health.router)
app.include_router(dre.router)
app.include_router(indicadores.router)
app.include_router(classificacao.router)
app.include_router(analise_executiva.router)
app.include_router(cmv_detalhado.router)
app.include_router(giro.router)
app.include_router(estoque_tempo.router)
app.include_router(foto.router)
app.include_router(analisador_dre.router)
app.include_router(balanco_patrimonial.router)
app.include_router(acompanhamento_resultado.router)
app.include_router(fluxo_caixa.router)
app.include_router(fluxo_cenarios.router)
app.include_router(dre_projetada.router)
app.include_router(endividamento.router)
app.include_router(giro_enviadas_70.router)
app.include_router(quebra_pedidos.router)
app.include_router(balanco_lojas.router)


async def _aquecer_quebra_pedidos():
    try:
        await asyncio.to_thread(quebra_pedidos.garantir_meses_fechados)
    except Exception as e:
        print(f"[ERROR] cache mensal da quebra de pedidos: {e}")


@app.on_event("startup")
async def startup_event():
    # Recalculo automatico do giro em background (so pro mes atual, so
    # empresas desatualizadas - ver loop_recalculo_automatico_giro) - fica
    # rodando pra sempre em paralelo, sem bloquear a API.
    try:
        from routers.giro import garantir_unificacao_referencias
        garantir_unificacao_referencias()
    except Exception as e:
        print(f"[ERROR] unificacao de referencias do giro: {e}")
    asyncio.create_task(loop_recalculo_automatico_giro())
    # Cache da DRE (Analitica/Sintetica/Por Empresa) - mantem prontos os
    # periodos usados na tela pra abrir na hora em qualquer computador (ver
    # dre_cache.py).
    asyncio.create_task(dre_cache.loop_agendador())
    # Cache do estoque PA das lojas (balanco patrimonial) - valorizar o estoque
    # leva dezenas de segundos, entao fica pronto antes da tela pedir.
    asyncio.create_task(balanco_patrimonial.loop_cache_estoque_lojas())
    asyncio.create_task(balanco_patrimonial.loop_vendas_representantes())
    # Meses fechados da Quebra de Pedidos (cada mes leva dezenas de segundos) -
    # calcula em background pra tela abrir o grafico na hora.
    asyncio.create_task(_aquecer_quebra_pedidos())
    # Visao Liebe (balanco, CMV 12m e DFC por agrupamento) pronta pro Comparativo
    # de Mercado e Indicadores - ver cache_telas.py.
    asyncio.create_task(cache_telas.aquecer_loop())
    asyncio.create_task(balanco_lojas.loop_sincronizacao())


@app.on_event("shutdown")
def shutdown_event():
    print("[INFO] Fechando conexoes com banco de dados...")
    close_all_connections()


if __name__ == "__main__":
    import uvicorn
    import os
    import sys

    if sys.platform == 'win32':
        import io
        sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace')
        sys.stderr = io.TextIOWrapper(sys.stderr.buffer, encoding='utf-8', errors='replace')

    port = int(os.getenv('API_PORT', '8000'))
    host = os.getenv('API_HOST', '0.0.0.0')

    print(f"[START] Iniciando servidor FastAPI em http://{host}:{port}")
    uvicorn.run(
        app,
        host=host,
        port=port,
        timeout_keep_alive=300,
        timeout_graceful_shutdown=300,
    )
