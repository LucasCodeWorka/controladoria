"""
Giro de estoque - estoque atual (em quantidade) vs venda media dos ultimos
3 meses completos, por loja, fabrica e consolidado.

Giro = estoque / venda media mensal (mesma convencao ja usada nas tabelas
historicas mv_giro_fabrica_mensal/mv_giro_lojas_mensal deste banco: "quantos
meses o estoque cobre no ritmo medio de venda"). Nao existe fonte rapida e
fresca pra isso pronta (as tabelas historicas sao snapshots estaticos,
paradas desde fev/mar de 2026, sem quebra por loja individual e com estoque
em R$, nao em quantidade como pedido) - entao e calculado direto das tabelas
originais e guardado num snapshot local por empresa+mes de referencia,
recalculado sob demanda.

Suporta filtrar por mes de referencia e por empresa antes de calcular:
- Mes de referencia (0 custo extra): dt_saldo aceita qualquer data de corte
  no passado (historico desde 2018), entao "estoque no mes X" e tao rapido
  quanto "estoque hoje". Convencao: mes de referencia = mes atual -> estoque
  de HOJE (tempo real); mes de referencia passado -> estoque no INICIO
  daquele mes. Venda media sempre = media dos 3 meses CHEIOS antes do mes de
  referencia.
- Empresa (ajuda parcial): a query de estoque (prd_prdsaldo, tabela base) fica
  bem mais rapida filtrada (1 loja ~7s vs 17 empresas ~29s); a de venda
  (vr_tra_transacao/vr_tra_transitem) tem custo quase fixo (1 loja ~37s vs
  17 empresas ~51s - mesma limitacao ja vista noutras telas). No total,
  calcular 1 loja fica em ~40s contra ~80s de todas juntas - ajuda, mas nao
  e instantaneo.
"""
from fastapi import APIRouter, HTTPException, Query
from typing import Optional
from datetime import date, datetime, timedelta
import math
import asyncio
import threading
from database import execute_query, execute_insert
from routers.cmv_detalhado import EMPRESAS_CMV_DETALHADO, _nome_empresa_cmv, _eh_fabrica

router = APIRouter()

# Maraponga e a unica loja que so vende no atacado (confirmado com o
# usuario) - usado pra separar o estoque dela do resto das lojas no card de
# "Valor do desconto sugerido" (ver totais_desconto_giro).
CD_EMPRESA_MARAPONGA = 2


def _giro(estoque: float, venda: float) -> Optional[float]:
    """Giro = estoque / venda media. Quando NAO ha venda (venda=0) mas tem
    estoque, usa o PROPRIO ESTOQUE como giro, em vez de None - pedido
    explicito do usuario: produto parado ha 3 meses com peca sobrando e o
    PIOR caso de giro na pratica (cobertura "infinita" no ritmo atual de
    venda, que e zero), nao um caso "sem dado" a excluir. Antes disso,
    giro=None fazia esses produtos ficarem de fora de QUALQUER sugestao de
    desconto (_calcular_percentual_campanha retorna 0 quando giro e None),
    do filtro "Giro maior que X", da ordenacao e dos graficos - exatamente
    os produtos que mais precisam de markdown, ignorados pelo sistema. So
    continua None quando nem estoque nem venda existem (0/0 - nao ha nada
    a medir). Fonte unica: toda consulta de giro do modulo usa esta
    funcao, nunca uma copia local."""
    if venda > 0:
        return estoque / venda
    if estoque > 0:
        return estoque
    return None


def _criar_tabela_giro():
    # Migracao unica: a tabela antiga (so um snapshot global, sem mes de
    # referencia) nao tem como virar a nova (chave cd_empresa+mes_referencia)
    # com ALTER - e so cache derivado (recalculavel), entao recria do zero se
    # detectar o esquema antigo.
    colunas = execute_query(
        "SELECT column_name FROM information_schema.columns WHERE table_name = 'giro_snapshot'", ()
    ) or []
    if colunas and not any(c["column_name"] == "mes_referencia" for c in colunas):
        execute_insert("DROP TABLE giro_snapshot", ())

    execute_insert("""
        CREATE TABLE IF NOT EXISTS giro_snapshot (
            cd_empresa INTEGER NOT NULL,
            mes_referencia VARCHAR(7) NOT NULL,
            estoque_atual NUMERIC NOT NULL,
            venda_media_3m NUMERIC NOT NULL,
            mes_ini VARCHAR(7) NOT NULL,
            mes_fim VARCHAR(7) NOT NULL,
            dt_calculado TIMESTAMP NOT NULL DEFAULT NOW(),
            PRIMARY KEY (cd_empresa, mes_referencia)
        )
    """, ())
    # Mesma ideia, mas por produto - base do top 10 melhor/pior giro. Guardado
    # separado (nao junto do giro_snapshot) porque e um grao bem mais fino
    # (milhares de linhas por empresa+mes, contra uma linha so no snapshot
    # por empresa).
    execute_insert("""
        CREATE TABLE IF NOT EXISTS giro_produto_snapshot (
            cd_empresa INTEGER NOT NULL,
            cd_produto INTEGER NOT NULL,
            mes_referencia VARCHAR(7) NOT NULL,
            estoque_atual NUMERIC NOT NULL,
            venda_media_3m NUMERIC NOT NULL,
            PRIMARY KEY (cd_empresa, cd_produto, mes_referencia)
        )
    """, ())


# ---------------------------------------------------------------------------
# Unificacao de referencias (de-para): referencias que sao o MESMO produto com
# codigos diferentes no ERP (ex: 103606 -> 103605). So vale no Giro: a view
# giro_prd_referencia e igual a mv_prd_referencia_produto, mas troca a
# referencia pela de destino e, onde a MESMA COR existe na referencia de
# destino, os SKUs da origem assumem as classificacoes dela (status, colecao,
# familia, linha, grupo, continuidade, mix). Pares novos = INSERT na tabela
# giro_referencia_unificada (sem mexer no codigo).
# ---------------------------------------------------------------------------
_REFERENCIAS_UNIFICADAS_INICIAIS = [("103606", "103605")]
_COLUNAS_MV_REFERENCIA = [
    "cd_produto", "cd_seqgrupo", "referencia", "produto", "ds_cor", "ds_tamanho", "colecao", "familia", "linha",
    "continuidade", "status", "grupo", "mix", "marca", "dt_atualizacao",
]
_COLUNAS_HERDADAS_DO_DESTINO = ("colecao", "familia", "linha", "continuidade", "status", "grupo", "mix")


def garantir_unificacao_referencias():
    execute_insert("""
        CREATE TABLE IF NOT EXISTS giro_referencia_unificada (
            referencia_origem VARCHAR(30) PRIMARY KEY,
            referencia_destino VARCHAR(30) NOT NULL,
            ativo BOOLEAN NOT NULL DEFAULT TRUE,
            dt_criacao TIMESTAMP NOT NULL DEFAULT NOW()
        )
    """, ())
    for origem, destino in _REFERENCIAS_UNIFICADAS_INICIAIS:
        execute_insert(
            "INSERT INTO giro_referencia_unificada (referencia_origem, referencia_destino) VALUES (%s, %s) ON CONFLICT DO NOTHING",
            (origem, destino),
        )
    colunas = []
    for c in _COLUNAS_MV_REFERENCIA:
        if c == "referencia":
            colunas.append("COALESCE(m.referencia_destino, mv.referencia) AS referencia")
        elif c in _COLUNAS_HERDADAS_DO_DESTINO:
            colunas.append(f"CASE WHEN d.cd_produto IS NOT NULL THEN d.{c} ELSE mv.{c} END AS {c}")
        else:
            colunas.append(f"mv.{c} AS {c}")
    colunas.append("mv.referencia AS referencia_original")
    execute_insert(f"""
        CREATE OR REPLACE VIEW giro_prd_referencia AS
        SELECT {", ".join(colunas)}
        FROM mv_prd_referencia_produto mv
        LEFT JOIN giro_referencia_unificada m ON m.referencia_origem = mv.referencia AND m.ativo
        LEFT JOIN LATERAL (
            SELECT x.* FROM mv_prd_referencia_produto x
            WHERE m.referencia_destino IS NOT NULL AND x.referencia = m.referencia_destino
              AND x.ds_cor IS NOT DISTINCT FROM mv.ds_cor
            ORDER BY (x.ds_tamanho IS NOT DISTINCT FROM mv.ds_tamanho) DESC, x.cd_produto
            LIMIT 1
        ) d ON TRUE
    """, ())


def _referencias_unificadas_de(referencia: str) -> list:
    rows = execute_query(
        "SELECT referencia_origem FROM giro_referencia_unificada WHERE ativo AND referencia_destino = %s", (referencia,)
    ) or []
    return [r["referencia_origem"] for r in rows]


def _mes_atual() -> str:
    hoje = date.today()
    return f"{hoje.year:04d}-{hoje.month:02d}"


def _somar_meses(ano: int, mes: int, delta: int) -> tuple:
    m = mes - 1 + delta
    return ano + m // 12, m % 12 + 1


def _parse_empresas_giro(empresas: Optional[str]) -> list:
    if not empresas:
        return list(EMPRESAS_CMV_DETALHADO)
    try:
        pedidas = [int(p.strip()) for p in empresas.split(",") if p.strip()]
    except ValueError:
        raise HTTPException(status_code=400, detail=f"Lista de empresas invalida: {empresas}")
    invalidas = [p for p in pedidas if p not in EMPRESAS_CMV_DETALHADO]
    if invalidas:
        raise HTTPException(status_code=400, detail=f"Empresa(s) invalida(s): {invalidas}")
    return pedidas


def _datas_periodo(mes_referencia: str) -> tuple:
    """(dt_corte_estoque, data_inicio_venda, data_fim_venda, mes_ini, mes_fim)
    pro mes de referencia pedido - "regra dos 3 meses pra tras": estoque no
    mes de referencia (hoje, se for o mes atual; inicio do mes, se for
    passado) e venda media dos 3 meses CHEIOS imediatamente antes dele."""
    ano_ref, mes_ref = (int(p) for p in mes_referencia.split("-"))

    if mes_referencia == _mes_atual():
        dt_corte_estoque = date.today().isoformat()
    else:
        dt_corte_estoque = date(ano_ref, mes_ref, 1).isoformat()

    ano_ini, mes_ini_n = _somar_meses(ano_ref, mes_ref, -3)
    ano_fim, mes_fim_n = _somar_meses(ano_ref, mes_ref, -1)
    data_inicio = date(ano_ini, mes_ini_n, 1)
    ano_prox, mes_prox = _somar_meses(ano_fim, mes_fim_n, 1)
    data_fim = date(ano_prox, mes_prox, 1) - timedelta(days=1)

    return (
        dt_corte_estoque,
        data_inicio.isoformat(),
        data_fim.isoformat(),
        f"{ano_ini:04d}-{mes_ini_n:02d}",
        f"{ano_fim:04d}-{mes_fim_n:02d}",
    )


# Produtos fora da conta de giro: codigo >= 1000000 (materia-prima/insumo -
# mesma convencao ja usada em mv_estoque_primeiro_dia_mes/vl_mp, aplicada em
# TODAS as empresas - lojas tambem tem milhares de linhas de saldo nessa
# faixa, em codigos sem cadastro de produto e quantidades enormes, claramente
# material de PDV/embalagem) e itens que nao sao mercadoria de venda - sem
# classificacao/grupo consistente no cadastro pra filtrar de outro jeito,
# entao filtrado pelo nome (ver TERMOS_PRODUTO_EXCLUIDOS). Cada termo foi
# conferido individualmente pra nao pegar produto de verdade - por isso NAO
# tem um "ADESIVO" generico aqui: a maioria dos itens com esse nome e sutia/
# bojo adesivo (produto de venda real), so os termos compostos abaixo (ex:
# "ADESIVO INSTITUCIONAL") sao material de marketing. O LEFT JOIN com a
# classificacao pode nao achar o produto (p.produto NULL) - nesse caso
# mantem o produto (so descarta quando da pra confirmar que e um desses).
TERMOS_PRODUTO_EXCLUIDOS = [
    "SACOLA", "CUPO", "GANCHEIRA", "SAQUINHO", "DISPLAY", "EXPOSITOR",
    "PORTA CALCINHA", "FARDA", "BRINDE", "CAIXA DYSPLAY", "MALA ",
    "EMBALAGEM", "CABIDE", "URNA", "BANNER", "ENCARTE", "REVISTA",
    "CATALOGO", "CATALAGO", "CARTAZ", "LOOK BOOK", "BABYLOOK",
    "ADESIVO INSTITUCIONAL", "ADESIVO DE VITRINE", "ADESIVO VERTICAL",
    "ADESIVO HORIZONTAL", "ADESIVO AQUI TEM", "ADESIVO CORTE ELETRONICO",
]


def _padroes_produto_excluidos() -> list:
    return [f"%{t}%" for t in TERMOS_PRODUTO_EXCLUIDOS]


def _produtos_sem_status_e_marca() -> list:
    """cd_produto que nao tem NEM status (classificacao 27) NEM marca
    (classificacao 20) cadastrados no dicionario de produto - conferido com
    o usuario: esse grupo concentra peca de maquina/eletronico/produto de
    terceiros sem nenhuma classificacao usavel (ex: "MOTO G04S", "MEMORIA
    NOT DDR3", "AMORTECEDOR DO ACOPLADO TRAVETE"), misturado com pouca
    mercadoria de verdade - pedido pra tirar tudo isso da analise de giro.
    status ja vem pronto na materialized view; marca (classificacao 20) nao
    esta nela, entao so chama a funcao pros produtos sem status (bem menos
    que o catalogo inteiro - ~950 contra ~40 mil)."""
    sem_status = execute_query(
        "SELECT cd_produto FROM giro_prd_referencia WHERE status IS NULL AND cd_produto < 1000000", ()
    ) or []
    ids = [r["cd_produto"] for r in sem_status]
    if not ids:
        return []
    linhas = execute_query(
        """
            SELECT cd_produto FROM (SELECT DISTINCT cd_produto FROM giro_prd_referencia WHERE cd_produto = ANY(%s)) t
            WHERE f_dic_prd_classificacao(cd_produto, 'DS', 20) IS NULL
        """,
        (ids,)
    ) or []
    return [r["cd_produto"] for r in linhas]


# Agrupado por empresa+produto (nao so empresa) - alimenta tanto o
# consolidado por empresa quanto o top 10 melhor/pior giro por produto, sem
# precisar de uma segunda query pesada.
_QUERY_ESTOQUE_ATUAL = """
    SELECT cd_empresa, cd_produto, SUM(qt_saldo) AS estoque_total
    FROM (
        SELECT DISTINCT ON (s.cd_empresa, s.cd_produto) s.cd_empresa, s.cd_produto, s.qt_saldo
        FROM prd_prdsaldo s
        LEFT JOIN giro_prd_referencia p ON p.cd_produto = s.cd_produto
        LEFT JOIN (SELECT unnest(%s::int[]) AS cd_produto) excl ON excl.cd_produto = s.cd_produto
        WHERE s.cd_saldo = 1 AND s.dt_saldo < %s
          AND s.cd_empresa = ANY(%s)
          AND s.cd_produto < 1000000
          AND (p.produto IS NULL OR p.produto NOT ILIKE ALL(%s))
          AND excl.cd_produto IS NULL
        ORDER BY s.cd_empresa, s.cd_produto, s.dt_saldo DESC
    ) x
    GROUP BY 1, 2
"""

# Quantidade vendida por empresa+produto no periodo - mesma regra de
# modalidade/operacao/situacao ja validada (bate com a receita oficial) pro
# cache de CMV/receita por produto.
_QUERY_QTD_VENDIDA = """
    SELECT t.cd_empresa, i.cd_produto,
        SUM(
            CASE
                WHEN t.tp_modalidade::text IN ('4','8') AND t.tp_operacao::text = 'S' THEN i.qt_solicitada
                WHEN t.tp_modalidade::text = '3' AND t.tp_operacao::text = 'E' THEN -i.qt_solicitada
                ELSE 0
            END
        ) AS qt_vendida
    FROM vr_tra_transacao t
    JOIN vr_tra_transitem i ON t.nr_transacao = i.nr_transacao AND t.cd_empresa = i.cd_empresa
    LEFT JOIN giro_prd_referencia p ON p.cd_produto = i.cd_produto
    LEFT JOIN (SELECT unnest(%s::int[]) AS cd_produto) excl ON excl.cd_produto = i.cd_produto
    WHERE t.tp_situacao = 4
      AND t.cd_empresa = ANY(%s)
      AND t.dt_transacao >= %s AND t.dt_transacao <= %s
      AND ((t.tp_modalidade::text IN ('4','8') AND t.tp_operacao::text = 'S') OR (t.tp_modalidade::text = '3' AND t.tp_operacao::text = 'E'))
      AND i.cd_produto < 1000000
      AND (p.produto IS NULL OR p.produto NOT ILIKE ALL(%s))
      AND excl.cd_produto IS NULL
    GROUP BY 1, 2
"""


def _janela_venda_fl(mes_referencia: str, mes_fim: str) -> tuple:
    """Janelas especiais de venda pra referencias em oportunidade (Mes FL),
    por pedido do usuario:
    - Mes FL == 0: so o ultimo mes fechado (o mesmo mes_fim da regra padrao),
      dividido por 1 - substitui a media de 3 meses.
    - Mes FL > 0: soma dos meses JA FECHADOS do semestre do mes de
      referencia (jan-jun ou jul-dez), dividida pela QUANTIDADE desses meses
      fechados - nunca fixo em 6, senao o giro cai artificialmente quando
      faltam meses fechar no semestre (ex: mes de referencia = outubro ->
      so jul/ago/set fecharam, soma / 3, nao / 6).

    Retorna (data_inicio_1m, data_inicio_sem, meses_fechados_sem) - data_fim
    e sempre a mesma da janela padrao (fim do ultimo mes fechado), entao nao
    precisa ser recalculada aqui.
    """
    ano_fim, mes_fim_n = (int(p) for p in mes_fim.split("-"))
    data_inicio_1m = date(ano_fim, mes_fim_n, 1).isoformat()

    ano_ref, mes_ref_n = (int(p) for p in mes_referencia.split("-"))
    mes_inicio_sem = 1 if mes_ref_n <= 6 else 7
    meses_fechados_sem = mes_ref_n - mes_inicio_sem
    data_inicio_sem = date(ano_ref, mes_inicio_sem, 1).isoformat()

    return data_inicio_1m, data_inicio_sem, meses_fechados_sem


def _calcular_giro(mes_referencia: str, cd_empresas: list) -> dict:
    _criar_tabela_giro()
    dt_corte_estoque, data_inicio, data_fim, mes_ini, mes_fim = _datas_periodo(mes_referencia)

    padroes_excluidos = _padroes_produto_excluidos()
    produtos_sem_classificacao = _produtos_sem_status_e_marca()
    linhas_estoque = execute_query(_QUERY_ESTOQUE_ATUAL, (produtos_sem_classificacao, dt_corte_estoque, cd_empresas, padroes_excluidos)) or []
    linhas_venda_3m = execute_query(_QUERY_QTD_VENDIDA, (produtos_sem_classificacao, cd_empresas, data_inicio, data_fim, padroes_excluidos)) or []

    estoque_por_empresa: dict = {}
    estoque_por_produto: dict = {}
    for r in linhas_estoque:
        v = float(r["estoque_total"] or 0)
        estoque_por_empresa[r["cd_empresa"]] = estoque_por_empresa.get(r["cd_empresa"], 0.0) + v
        estoque_por_produto[(r["cd_empresa"], r["cd_produto"])] = v

    qtd_3m_por_produto: dict = {}
    for r in linhas_venda_3m:
        qtd_3m_por_produto[(r["cd_empresa"], r["cd_produto"])] = float(r["qt_vendida"] or 0)

    chaves_produto = set(estoque_por_produto.keys()) | set(qtd_3m_por_produto.keys())

    # --- Janela especial de venda pra quem esta em oportunidade (Mes FL) ---
    produtos_todos = sorted({cd_produto for _, cd_produto in chaves_produto})
    produto_referencia_oportunidade: dict = {}
    if produtos_todos:
        linhas_status = execute_query("""
            SELECT cd_produto, referencia
            FROM giro_prd_referencia
            WHERE cd_produto = ANY(%s) AND status ILIKE 'OPORTUNIDADE%%'
        """, (produtos_todos,)) or []
        for r in linhas_status:
            produto_referencia_oportunidade[r["cd_produto"]] = r["referencia"]

    meses_fl_por_referencia: dict = {}
    if produto_referencia_oportunidade:
        referencias_oportunidade = list(set(produto_referencia_oportunidade.values()))
        primeiras = _obter_primeira_oportunidade(referencias_oportunidade)
        hoje = date.today()
        for ref, dt_primeira in primeiras.items():
            if dt_primeira:
                meses_fl_por_referencia[ref] = (hoje.year - dt_primeira.year) * 12 + (hoje.month - dt_primeira.month)

    data_inicio_1m, data_inicio_sem, meses_fechados_sem = _janela_venda_fl(mes_referencia, mes_fim)

    produtos_bucket_1m = set()   # Mes FL == 0
    produtos_bucket_sem = set()  # Mes FL > 0, com mes fechado no semestre
    for cd_produto, referencia in produto_referencia_oportunidade.items():
        meses_fl = meses_fl_por_referencia.get(referencia)
        if meses_fl is None:
            continue
        if meses_fl == 0:
            produtos_bucket_1m.add(cd_produto)
        elif meses_fechados_sem > 0:
            produtos_bucket_sem.add(cd_produto)
        else:
            # Mes de referencia e o 1o mes do semestre (jan ou jul) - ainda
            # nao fechou nenhum mes nele, cai pra regra do ultimo mes
            # fechado (mesmo tratamento do Mes FL == 0) pra nao dividir por
            # zero.
            produtos_bucket_1m.add(cd_produto)

    qtd_1m_por_produto: dict = {}
    if produtos_bucket_1m:
        linhas_venda_1m = execute_query(_QUERY_QTD_VENDIDA, (produtos_sem_classificacao, cd_empresas, data_inicio_1m, data_fim, padroes_excluidos)) or []
        for r in linhas_venda_1m:
            if r["cd_produto"] in produtos_bucket_1m:
                qtd_1m_por_produto[(r["cd_empresa"], r["cd_produto"])] = float(r["qt_vendida"] or 0)

    qtd_sem_por_produto: dict = {}
    if produtos_bucket_sem:
        linhas_venda_sem = execute_query(_QUERY_QTD_VENDIDA, (produtos_sem_classificacao, cd_empresas, data_inicio_sem, data_fim, padroes_excluidos)) or []
        for r in linhas_venda_sem:
            if r["cd_produto"] in produtos_bucket_sem:
                qtd_sem_por_produto[(r["cd_empresa"], r["cd_produto"])] = float(r["qt_vendida"] or 0)

    # Venda media final por produto: janela padrao (3 meses, /3) pra quem
    # nao esta em oportunidade, ou a janela especial (1 mes fechado, /1; ou
    # semestre com N meses fechados, /N) pra quem esta.
    venda_media_por_produto: dict = {}
    for chave in chaves_produto:
        _, cd_produto = chave
        if cd_produto in produtos_bucket_1m:
            venda_media_por_produto[chave] = qtd_1m_por_produto.get(chave, 0.0)
        elif cd_produto in produtos_bucket_sem:
            venda_media_por_produto[chave] = qtd_sem_por_produto.get(chave, 0.0) / meses_fechados_sem
        else:
            venda_media_por_produto[chave] = qtd_3m_por_produto.get(chave, 0.0) / 3.0

    venda_media_por_empresa: dict = {}
    for (cd_empresa, _cd_produto), venda in venda_media_por_produto.items():
        venda_media_por_empresa[cd_empresa] = venda_media_por_empresa.get(cd_empresa, 0.0) + venda

    for cd_empresa in cd_empresas:
        estoque = estoque_por_empresa.get(cd_empresa, 0.0)
        venda_media_3m = venda_media_por_empresa.get(cd_empresa, 0.0)
        execute_insert("""
            INSERT INTO giro_snapshot (cd_empresa, mes_referencia, estoque_atual, venda_media_3m, mes_ini, mes_fim, dt_calculado)
            VALUES (%s, %s, %s, %s, %s, %s, NOW())
            ON CONFLICT (cd_empresa, mes_referencia) DO UPDATE SET
                estoque_atual = EXCLUDED.estoque_atual,
                venda_media_3m = EXCLUDED.venda_media_3m,
                mes_ini = EXCLUDED.mes_ini,
                mes_fim = EXCLUDED.mes_fim,
                dt_calculado = NOW()
        """, (cd_empresa, mes_referencia, estoque, venda_media_3m, mes_ini, mes_fim))

    # Por produto: so grava quem tem estoque OU venda no periodo, senao a
    # tabela cresce com zero-zero (produto nunca circulou nessa empresa).
    execute_insert(
        "DELETE FROM giro_produto_snapshot WHERE mes_referencia = %s AND cd_empresa = ANY(%s)",
        (mes_referencia, cd_empresas)
    )
    linhas_para_gravar = [
        (cd_empresa, cd_produto, mes_referencia, estoque_por_produto.get((cd_empresa, cd_produto), 0.0),
         venda_media_por_produto.get((cd_empresa, cd_produto), 0.0))
        for cd_empresa, cd_produto in chaves_produto
    ]
    lista_chaves = list(linhas_para_gravar)
    for i in range(0, len(lista_chaves), 500):
        lote = lista_chaves[i:i + 500]
        valores_sql = ",".join(["(%s, %s, %s, %s, %s)"] * len(lote))
        params = [v for linha in lote for v in linha]
        execute_insert(
            f"INSERT INTO giro_produto_snapshot (cd_empresa, cd_produto, mes_referencia, estoque_atual, venda_media_3m) VALUES {valores_sql}",
            tuple(params)
        )

    _cache_matriz_referencia.clear()
    _cache_referencias_mistas.clear()
    return _montar_resposta(mes_referencia, cd_empresas)


TOP_N_PRODUTOS_GIRO = 10

# Cache em memoria (nao no banco - e derivado, barato de refazer) da matriz
# ja agregada por REFERENCIA - {(mes_referencia, tuple(cd_empresas ordenado),
# tuple(status_filtro ordenado)): [itens]}. Ordenar por uma coluna qualquer
# (loja ou total) precisa do giro de TODAS as referencias, nao so da pagina -
# buscar e agregar tudo direto do banco a cada clique de ordenar levaria uns
# 8-10s (220 mil linhas no mes cheio); cacheado, so a primeira vez custa
# isso, depois e instantaneo. Limpo em _calcular_giro (dado novo invalida o
# cache).
_cache_matriz_referencia: dict = {}

# Trava por chave de cache ("single-flight"): sem ela, varias requisicoes com
# o cache frio (ex: logo depois de um deploy, a tela de Giro dispara matriz,
# totais, cores... juntas) rodavam a MESMA consulta pesada ao mesmo tempo,
# cada uma segurando uma conexao - estourava o pool (10) com "connection pool
# exhausted". Com a trava, so a primeira consulta; as outras esperam e leem
# do cache.
_travas_cache: dict = {}
_travas_cache_guarda = threading.Lock()


def _trava_da_chave(chave) -> threading.Lock:
    with _travas_cache_guarda:
        trava = _travas_cache.get(chave)
        if trava is None:
            trava = _travas_cache[chave] = threading.Lock()
        return trava


def _eh_variante_preco_desconsiderada(status: Optional[str], familia: Optional[str]) -> bool:
    """Variantes de uma referencia cujo preco nao representa o preco 'normal'
    dela - leve defeito (preco reduzido) e doacao (preco zerado) tem valores
    bem diferentes das demais cores/tamanhos da mesma referencia (confirmado:
    ref '0001' tinha varejo 59.99 nas variantes normais, 27.9 na leve defeito
    e 0.0 na doacao). Por pedido do usuario, essas ficam de fora ao escolher
    qual produto representa o preco da referencia."""
    return status == "LEVE DEFEITO" or familia == "DOACAO"


def _nome_base_referencia(produto: Optional[str], ds_cor: Optional[str], ds_tamanho: Optional[str]) -> Optional[str]:
    """O nome cadastrado (giro_prd_referencia.produto) e do SKU, nao da
    referencia - sempre termina com "COR TAMANHO" (ex: "SUTIA MINI CHOCOLATE
    U"; confirmado em ~99% dos produtos com cor e tamanho cadastrados). Tira
    esse sufixo pra sobrar so a descricao comum a referencia toda ("SUTIA
    MINI"), a mesma pra qualquer cor/tamanho dela. Quando o padrao nao bate
    (sufixo raro, cor/tamanho ausente), devolve o nome original sem alterar."""
    if not produto:
        return produto
    if ds_cor and ds_tamanho:
        sufixo = f"{ds_cor} {ds_tamanho}"
        if produto.upper().endswith(sufixo.upper()):
            base = produto[:-len(sufixo)].rstrip()
            if base:
                return base
    return produto


def _obter_matriz_agregada(mes_referencia: str, cd_empresas: list, status_filtro: Optional[list] = None) -> list:
    chave = (mes_referencia, tuple(sorted(cd_empresas)), tuple(sorted(status_filtro)) if status_filtro else (), tuple(sorted(_COLECAO_SKU.get())))
    if chave in _cache_matriz_referencia:
        return _cache_matriz_referencia[chave]
    with _trava_da_chave(("matriz", chave)):
        return _calcular_matriz_agregada(mes_referencia, cd_empresas, status_filtro, chave)


def _calcular_matriz_agregada(mes_referencia: str, cd_empresas: list, status_filtro: Optional[list], chave: tuple) -> list:
    if chave in _cache_matriz_referencia:  # outra requisicao terminou enquanto esperava a trava
        return _cache_matriz_referencia[chave]

    placeholders = ",".join(["%s"] * len(cd_empresas))
    clausula_status, params_status = _clausula_status(status_filtro)
    linhas = execute_query(f"""
        SELECT g.cd_empresa, g.cd_produto, g.estoque_atual, g.venda_media_3m,
            COALESCE(p.referencia, g.cd_produto::text) AS referencia, p.produto AS nome,
            p.ds_cor, p.ds_tamanho, p.status, p.familia, p.grupo, p.linha, p.colecao,
            p.referencia_original
        FROM giro_produto_snapshot g
        LEFT JOIN giro_prd_referencia p ON p.cd_produto = g.cd_produto
        WHERE g.mes_referencia = %s AND g.cd_empresa IN ({placeholders}){clausula_status}
    """, (mes_referencia, *cd_empresas, *params_status)) or []

    por_ref: dict = {}
    for r in linhas:
        ref = r["referencia"]
        if ref not in por_ref:
            por_ref[ref] = {
                "nomeBase": None, "nomeBaseFallback": None, "porLoja": {}, "estoqueTotal": 0.0, "vendaTotal": 0.0,
                "cdProdutoPreco": None, "cdProdutoFallback": None, "temLeveDefeito": False,
                "categorias": None, "categoriasFallback": None, "cores": set(), "porCor": {},
                "unificadas": set(), "_preco_origem": False,
            }
        d = por_ref[ref]
        # Referencia unificada (de-para): SKU que veio de outra referencia.
        ref_original = r["referencia_original"] or ref
        sku_de_origem = ref_original != ref
        if sku_de_origem:
            d["unificadas"].add(ref_original)
        nome_sem_variante = _nome_base_referencia(r["nome"], r["ds_cor"], r["ds_tamanho"])
        variante_desconsiderada = _eh_variante_preco_desconsiderada(r["status"], r["familia"])
        if r["status"] == "LEVE DEFEITO":
            d["temLeveDefeito"] = True
        # Cor "de verdade" pra mostrar como tag - fora variante leve
        # defeito/doacao, ja que o cadastro as vezes usa o proprio campo de
        # cor pra registrar isso (confirmado: ds_cor = "LEVE DEFEITO" em
        # produtos reais), o que poluiria a lista de cores com algo que nao
        # e cor nenhuma.
        if r["ds_cor"] and r["ds_cor"].strip() and not variante_desconsiderada:
            d["cores"].add(r["ds_cor"].strip())
        # Categoria (grupo/linha/familia/colecao/status) pro filtro por
        # clique no grafico "Giro por dimensao" - pega da mesma variante
        # "normal" usada pro preco (nao leve defeito/doacao), com fallback
        # pra qualquer uma se so sobrar variante assim. Sao atributos do
        # design do produto (nao da cor/tamanho especifico), entao sao
        # praticamente sempre iguais entre as variantes de uma referencia -
        # excecao e "status", que pode divergir (ver tag "LD" na tela).
        categoria_linha = {
            "grupo": r["grupo"] or "SEM CLASSIFICACAO",
            "linha": r["linha"] or "SEM CLASSIFICACAO",
            "familia": r["familia"] or "SEM CLASSIFICACAO",
            "colecao": r["colecao"] or "SEM CLASSIFICACAO",
            "status": r["status"] or "SEM CLASSIFICACAO",
        }
        if d["categorias"] is None and not variante_desconsiderada:
            d["categorias"] = categoria_linha
        if d["categoriasFallback"] is None:
            d["categoriasFallback"] = categoria_linha
        # Descricao da referencia: tira cor/tamanho do nome do SKU (ex:
        # "SUTIA MINI CHOCOLATE U" -> "SUTIA MINI") pra nao mostrar a
        # descricao de uma unica variante como se fosse da referencia
        # inteira. Prefere um SKU "normal" (nao leve defeito/doacao), com
        # fallback pra qualquer um se so sobrar variante assim.
        if d["nomeBase"] is None and nome_sem_variante and not variante_desconsiderada:
            d["nomeBase"] = nome_sem_variante
        if d["nomeBaseFallback"] is None and nome_sem_variante:
            d["nomeBaseFallback"] = nome_sem_variante
        # Produto representativo pra buscar o preco da referencia: o primeiro
        # que nao for leve defeito/doacao (preco "normal"). Se a referencia
        # so tiver variantes assim, usa qualquer uma como ultimo recurso (pra
        # nao ficar sem preco nenhum).
        # Preco: prefere um SKU da propria referencia (nao o que veio da unificada).
        if not variante_desconsiderada and (d["cdProdutoPreco"] is None or (d["_preco_origem"] and not sku_de_origem)):
            d["cdProdutoPreco"] = r["cd_produto"]
            d["_preco_origem"] = sku_de_origem
        if d["cdProdutoFallback"] is None:
            d["cdProdutoFallback"] = r["cd_produto"]
        estoque = float(r["estoque_atual"] or 0)
        venda = float(r["venda_media_3m"] or 0)
        estoque_prev, venda_prev = d["porLoja"].get(r["cd_empresa"], (0.0, 0.0))
        d["porLoja"][r["cd_empresa"]] = (estoque_prev + estoque, venda_prev + venda)
        d["estoqueTotal"] += estoque
        d["vendaTotal"] += venda
        # Breakdown por cor (porLoja/estoque/venda/preco representativo,
        # igual _obter_matriz_agregada_por_cor mas pra referencia inteira de
        # uma vez) - usado pro filtro "Giro maior que X" olhar a cor mais
        # rapida (giroMaximoCor) e pros cards de totais calcularem o
        # desconto sugerido por cor, nao pela media da referencia (pedido
        # explicito do usuario: referencia com 1 cor vendendo rapido e
        # outras paradas nao pode ficar de fora/ter desconto subestimado so
        # porque a MEDIA ficou baixa).
        cor_chave = (r["ds_cor"] or "").strip() or "SEM COR"
        if cor_chave not in d["porCor"]:
            d["porCor"][cor_chave] = {
                "porLoja": {}, "estoqueTotal": 0.0, "vendaTotal": 0.0,
                "cdProdutoPreco": None, "cdProdutoFallback": None, "temLeveDefeito": False,
                "origens": {}, "_preco_origem": False,
            }
        dc = d["porCor"][cor_chave]
        origem_cor = dc["origens"].setdefault(ref_original, {"estoque": 0.0, "venda": 0.0})
        origem_cor["estoque"] += float(r["estoque_atual"] or 0)
        origem_cor["venda"] += float(r["venda_media_3m"] or 0)
        if r["status"] == "LEVE DEFEITO":
            dc["temLeveDefeito"] = True
        if not variante_desconsiderada and (dc["cdProdutoPreco"] is None or (dc["_preco_origem"] and not sku_de_origem)):
            dc["cdProdutoPreco"] = r["cd_produto"]
            dc["_preco_origem"] = sku_de_origem
        if dc["cdProdutoFallback"] is None:
            dc["cdProdutoFallback"] = r["cd_produto"]
        estoque_cor_prev, venda_cor_prev = dc["porLoja"].get(r["cd_empresa"], (0.0, 0.0))
        dc["porLoja"][r["cd_empresa"]] = (estoque_cor_prev + estoque, venda_cor_prev + venda)
        dc["estoqueTotal"] += estoque
        dc["vendaTotal"] += venda

    # porLoja/total guardam estoque e venda media crus junto do giro (nao so
    # o resultado da divisao) pra montar o tooltip "estoque / venda = giro"
    # no frontend, sem precisar de outra consulta.
    resultado = [
        {
            "referencia": ref,
            "nome": d["nomeBase"] or d["nomeBaseFallback"] or "(sem cadastro)",
            "porLoja": {
                cd_empresa: {"estoque": estoque, "venda": venda, "giro": _giro(estoque, venda)}
                for cd_empresa, (estoque, venda) in d["porLoja"].items()
            },
            "estoqueTotal": d["estoqueTotal"],
            "vendaTotal": d["vendaTotal"],
            "giroTotal": _giro(d["estoqueTotal"], d["vendaTotal"]),
            "giroMaximoCor": max(
                (g for g in (_giro(dc["estoqueTotal"], dc["vendaTotal"]) for dc in d["porCor"].values()) if g is not None),
                default=None,
            ),
            "cdProdutoPreco": d["cdProdutoPreco"] or d["cdProdutoFallback"],
            "temLeveDefeito": d["temLeveDefeito"],
            "categorias": d["categorias"] or d["categoriasFallback"] or {},
            "cores": sorted(d["cores"]),
            "referenciasUnificadas": sorted(d["unificadas"]),
            "porCor": [
                {
                    "cor": cor,
                    "porLoja": {
                        cd_empresa: {"estoque": estoque, "venda": venda, "giro": _giro(estoque, venda)}
                        for cd_empresa, (estoque, venda) in dc["porLoja"].items()
                    },
                    "estoqueTotal": dc["estoqueTotal"],
                    "vendaTotal": dc["vendaTotal"],
                    "giroTotal": _giro(dc["estoqueTotal"], dc["vendaTotal"]),
                    "cdProdutoPreco": dc["cdProdutoPreco"] or dc["cdProdutoFallback"],
                    "temLeveDefeito": dc["temLeveDefeito"],
                }
                for cor, dc in d["porCor"].items()
            ],
        }
        for ref, d in por_ref.items()
        # Fora as referencias totalmente mortas (zero estoque e zero venda
        # em TODAS as empresas do filtro) - nao tem giro, nem venda, nem
        # estoque pra mostrar, so linha vazia sem informacao nenhuma.
        if d["estoqueTotal"] > 0 or d["vendaTotal"] > 0
    ]
    _cache_matriz_referencia[chave] = resultado
    return resultado


def _obter_matriz_agregada_por_cor(mes_referencia: str, cd_empresas: list, referencia: str, status_filtro: Optional[list] = None) -> list:
    """Mesma ideia de _obter_matriz_agregada, mas abrindo UMA referencia por
    cor (em vez de somar tudo numa linha so) - usado quando o usuario
    expande uma linha da matriz pra ver o detalhe por cor. Sempre busca na
    hora (sem cache, igual o resto da tela que so cacheia o nivel de
    referencia) - escopado a 1 referencia so, entao e barato."""
    placeholders = ",".join(["%s"] * len(cd_empresas))
    clausula_status, params_status = _clausula_status(status_filtro)
    linhas = execute_query(f"""
        SELECT g.cd_empresa, g.cd_produto, g.estoque_atual, g.venda_media_3m,
            p.ds_cor, p.ds_tamanho, p.status, p.familia, p.linha, p.produto AS nome, p.referencia_original
        FROM giro_produto_snapshot g
        LEFT JOIN giro_prd_referencia p ON p.cd_produto = g.cd_produto
        WHERE g.mes_referencia = %s AND g.cd_empresa IN ({placeholders})
          AND COALESCE(p.referencia, g.cd_produto::text) = %s{clausula_status}
    """, (mes_referencia, *cd_empresas, referencia, *params_status)) or []

    # Mesmo cadastro-quirk do _obter_matriz_agregada: leve defeito/doacao as
    # vezes usa o proprio campo de cor pra registrar isso (ds_cor =
    # "LEVE DEFEITO"), o que nao e uma cor de verdade. Um ds_cor so conta
    # como cor "de verdade" se aparecer em pelo menos uma variante normal -
    # senao o SKU entra na cor "SEM COR" junto com o resto sem cor
    # cadastrada, pra nao criar uma linha de cor falsa que nao bate com a
    # contagem do badge "cores" da linha-pai (que usa a mesma regra).
    cores_reais = {
        r["ds_cor"].strip()
        for r in linhas
        if r["ds_cor"] and r["ds_cor"].strip() and not _eh_variante_preco_desconsiderada(r["status"], r["familia"])
    }

    por_cor: dict = {}
    for r in linhas:
        cor_bruta = (r["ds_cor"] or "").strip()
        cor = cor_bruta if cor_bruta in cores_reais else "SEM COR"
        if cor not in por_cor:
            por_cor[cor] = {
                "porLoja": {}, "estoqueTotal": 0.0, "vendaTotal": 0.0,
                "cdProdutoPreco": None, "cdProdutoFallback": None, "temLeveDefeito": False,
                "familia": None, "familiaFallback": None,
                "linha": None, "linhaFallback": None,
                "origens": {}, "_preco_origem": False,
            }
        d = por_cor[cor]
        variante_desconsiderada = _eh_variante_preco_desconsiderada(r["status"], r["familia"])
        ref_original = r["referencia_original"] or referencia
        sku_de_origem = ref_original != referencia
        origem_cor = d["origens"].setdefault(ref_original, {"estoque": 0.0, "venda": 0.0})
        origem_cor["estoque"] += float(r["estoque_atual"] or 0)
        origem_cor["venda"] += float(r["venda_media_3m"] or 0)
        if r["status"] == "LEVE DEFEITO":
            d["temLeveDefeito"] = True
        if not variante_desconsiderada and (d["cdProdutoPreco"] is None or (d["_preco_origem"] and not sku_de_origem)):
            d["cdProdutoPreco"] = r["cd_produto"]
            d["_preco_origem"] = sku_de_origem
        if d["cdProdutoFallback"] is None:
            d["cdProdutoFallback"] = r["cd_produto"]
        if d["familia"] is None and r["familia"] and not variante_desconsiderada:
            d["familia"] = r["familia"]
        if d["familiaFallback"] is None and r["familia"]:
            d["familiaFallback"] = r["familia"]
        if d["linha"] is None and r["linha"] and not variante_desconsiderada:
            d["linha"] = r["linha"]
        if d["linhaFallback"] is None and r["linha"]:
            d["linhaFallback"] = r["linha"]
        estoque = float(r["estoque_atual"] or 0)
        venda = float(r["venda_media_3m"] or 0)
        estoque_prev, venda_prev = d["porLoja"].get(r["cd_empresa"], (0.0, 0.0))
        d["porLoja"][r["cd_empresa"]] = (estoque_prev + estoque, venda_prev + venda)
        d["estoqueTotal"] += estoque
        d["vendaTotal"] += venda

    return [
        {
            "cor": cor,
            "porLoja": {
                cd_empresa: {"estoque": estoque, "venda": venda, "giro": _giro(estoque, venda)}
                for cd_empresa, (estoque, venda) in d["porLoja"].items()
            },
            "estoqueTotal": d["estoqueTotal"],
            "vendaTotal": d["vendaTotal"],
            "giroTotal": _giro(d["estoqueTotal"], d["vendaTotal"]),
            "cdProdutoPreco": d["cdProdutoPreco"] or d["cdProdutoFallback"],
            "temLeveDefeito": d["temLeveDefeito"],
            "familia": d["familia"] or d["familiaFallback"],
            "linha": d["linha"] or d["linhaFallback"],
            "origens": d["origens"] if len(d["origens"]) > 1 else {},
        }
        for cor, d in por_cor.items()
        # Cor sem estoque e sem venda nas lojas filtradas nao precisa
        # aparecer - o "Meses FL" da linha-pai (e da propria cor, se tiver)
        # ja ignora essas cores mortas no calculo (ver
        # _obter_primeira_oportunidade/_obter_primeira_oportunidade_por_cor),
        # entao nao sobra nenhum numero que dependa de uma cor que nem
        # aparece aqui (pedido explicito do usuario).
        if d["estoqueTotal"] > 0 or d["vendaTotal"] > 0
    ]


def _clausula_cor_inteira_fl(mes_referencia: Optional[str], cd_empresas: Optional[list]):
    """Clausula (+ params) que deixa passar so SKUs de COR INTEIRA em FL: a cor
    NAO pode ter nenhum SKU em linha (pedido explicito do usuario - cor com
    pelo menos um tamanho em linha nao e considerada FL, nao tem Meses FL nem
    desconto de campanha). Com mes_referencia + cd_empresas, so SKUs em linha
    COM estoque/venda nas lojas filtradas contam (mesmo criterio da mista).
    Sempre ignora o filtro de status da tela (a decisao e da cor inteira)."""
    clausula_ativo_linha, params_ativo_linha = "", ()
    if mes_referencia and cd_empresas:
        placeholders_emp = ",".join(["%s"] * len(cd_empresas))
        clausula_ativo_linha = f"""
            AND EXISTS (
                SELECT 1 FROM giro_produto_snapshot g2
                WHERE g2.cd_produto = hl.cd_produto
                  AND g2.mes_referencia = %s AND g2.cd_empresa IN ({placeholders_emp})
                  AND (g2.estoque_atual > 0 OR g2.venda_media_3m > 0)
            )"""
        params_ativo_linha = (mes_referencia, *cd_empresas)
    clausula = f"""
          AND NOT EXISTS (
              SELECT 1 FROM hist_dproduto hl
              WHERE hl.atual = true
                AND hl.referencia = hist_dproduto.referencia
                AND COALESCE(hl.ds_cor, 'SEM COR') = COALESCE(hist_dproduto.ds_cor, 'SEM COR')
                AND hl.status = ANY(%s){clausula_ativo_linha}
          )"""
    return clausula, (list(STATUS_REFERENCIA_MISTA), *params_ativo_linha)


def _obter_primeira_oportunidade_por_cor(
    referencia: str, status_filtro: Optional[list] = None,
    mes_referencia: Optional[str] = None, cd_empresas: Optional[list] = None,
) -> dict:
    """Mesma logica de _obter_primeira_oportunidade, mas agrupado por cor
    dentro de UMA referencia so (pro detalhe expandido por cor) - cada cor
    pode ter uma data diferente, ou nenhuma (se essa cor especifica nunca
    foi/nao esta mais em oportunidade)."""
    if status_filtro:
        status_oportunidade = [s for s in status_filtro if s.strip().upper().startswith("OPORTUNIDADE")]
        if not status_oportunidade:
            return {}
        clausula_status = " AND status = ANY(%s)"
        params_status: tuple = (status_oportunidade,)
    else:
        clausula_status = " AND status ILIKE 'OPORTUNIDADE%%'"
        params_status = ()

    # So conta a cor se ela tiver estoque ou venda nas lojas filtradas
    # (pedido explicito do usuario) - senao uma cor sem presenca nenhuma
    # ali (mesmo que em oportunidade ha anos no cadastro) nao deveria
    # "contar" o Meses FL, ja que nem aparece no detalhe por cor abaixo.
    clausula_ativo, params_ativo = "", ()
    if mes_referencia and cd_empresas:
        placeholders_emp = ",".join(["%s"] * len(cd_empresas))
        clausula_ativo = f"""
          AND EXISTS (
              SELECT 1 FROM giro_produto_snapshot g
              WHERE g.cd_produto = hist_dproduto.cd_produto
                AND g.mes_referencia = %s AND g.cd_empresa IN ({placeholders_emp})
                AND (g.estoque_atual > 0 OR g.venda_media_3m > 0)
          )"""
        params_ativo = (mes_referencia, *cd_empresas)

    clausula_colecao, params_colecao = _clausula_colecao_hist()
    clausula_cor_fl, params_cor_fl = _clausula_cor_inteira_fl(mes_referencia, cd_empresas)
    rows = execute_query(f"""
        SELECT COALESCE(ds_cor, 'SEM COR') AS cor, MAX((
            SELECT MIN(h2.dt_inicio) FROM hist_dproduto h2
            WHERE h2.cd_produto = hist_dproduto.cd_produto
              AND h2.status ILIKE 'OPORTUNIDADE%%'
        )) AS dt_primeira
        FROM hist_dproduto
        WHERE referencia = %s
          AND atual = true
          {clausula_status}{clausula_colecao}{clausula_ativo}{clausula_cor_fl}
        GROUP BY COALESCE(ds_cor, 'SEM COR')
    """, (referencia, *params_status, *params_colecao, *params_ativo, *params_cor_fl)) or []
    return {r["cor"]: r["dt_primeira"] for r in rows}


# Cache em memoria de preco por cd_produto - {cd_produto: {"fabrica":...,
# "atacado":..., "varejo":...}}. Preco nao e ligado ao giro (fonte diferente,
# PRD_VALOR via f_dic_prd_valorprod), entao nao e limpo junto com o cache da
# matriz - so cresce sob demanda, evitando rebuscar preco de produtos ja
# vistos ao trocar de pagina/ordenacao.
_cache_preco_produto: dict = {}


def _obter_precos_produtos(cd_produtos: list) -> dict:
    """Preco fabrica/atacado/varejo pra uma lista de cd_produto, via a funcao
    public.f_dic_prd_valorprod(cd_produto, 'P', cd_valor) - 1=fabrica,
    2=atacado, 3=varejo (confirmado com o usuario). Busca tudo numa unica
    query (VALUES + funcao por linha, executada no servidor) em vez de uma
    chamada por produto - testado com 50 produtos x 3 precos em ~0.4s."""
    faltantes = [cd for cd in set(cd_produtos) if cd is not None and cd not in _cache_preco_produto]
    if faltantes:
        placeholders = ",".join(["(%s)"] * len(faltantes))
        linhas = execute_query(f"""
            SELECT t.cd_produto,
                public.f_dic_prd_valorprod(t.cd_produto, 'P', 1) AS preco_fabrica,
                public.f_dic_prd_valorprod(t.cd_produto, 'P', 2) AS preco_atacado,
                public.f_dic_prd_valorprod(t.cd_produto, 'P', 3) AS preco_varejo
            FROM (VALUES {placeholders}) AS t(cd_produto)
        """, tuple(faltantes)) or []
        for r in linhas:
            _cache_preco_produto[r["cd_produto"]] = {
                "precoFabrica": r["preco_fabrica"],
                "precoAtacado": r["preco_atacado"],
                "precoVarejo": r["preco_varejo"],
            }
    return {cd: _cache_preco_produto.get(cd) for cd in cd_produtos}


# cd_valor da promocao usa o MESMO codigo do preco (1=fabrica, 2=atacado,
# 3=varejo, ver _obter_precos_produtos). Empresa 1 (Fabrica no cadastro) e
# quem registra promocao "geral" (confirmado no banco: HOJE toda promocao
# de varejo ativa esta em cd_empresa=1, nao existe nenhuma em 2 - a
# suposicao inicial do usuario era que fosse a empresa 002, mas os dados
# mostram 001) - promocao de atacado pode ser geral (cd_empresa=1) OU
# especifica de uma loja (ex: cd_empresa=2 pra liquidacao so da Maraponga).
_CD_VALOR_TIPO_PROMO = {1: "fabrica", 2: "atacado", 3: "varejo"}


def _obter_promocoes_produtos(cd_produtos: list, cd_empresas_filtro: list) -> dict:
    """Promocao ATIVA HOJE (dt_inicio <= hoje <= dt_final, tp_situacao='A' E
    tp_situacaoitem='A' - quando o sistema desativa um produto de uma promocao,
    cria uma promo "DESATIVAR" e marca o ITEM da promo original como 'E'
    (encerrado), mantendo o cabecalho 'A')
    por cd_produto, olhando a empresa 1 (geral - cobre varejo e promocoes
    gerais de atacado) mais as empresas do filtro atual do Giro (pega
    promocao de atacado especifica de loja, ex: so Maraponga). Retorna
    {cd_produto: {"varejo": {"precoPromo","precoAnterior"} | None,
    "atacado": {...} | None, "fabrica": {...} | None}}. Quando mais de uma
    linha bate pro mesmo tipo (ex: geral E da loja ativas ao mesmo tempo),
    fica com a de MENOR preco (a promocao mais agressiva)."""
    cd_produtos = [cd for cd in set(cd_produtos) if cd is not None]
    resultado = {cd: {"fabrica": None, "atacado": None, "varejo": None} for cd in cd_produtos}
    if not cd_produtos:
        return resultado

    cd_empresas_checar = sorted(set([1] + list(cd_empresas_filtro)))
    placeholders_produtos = ",".join(["%s"] * len(cd_produtos))
    placeholders_empresas = ",".join(["%s"] * len(cd_empresas_checar))
    linhas = execute_query(f"""
        SELECT cd_produto, cd_valor, vl_promocao, vl_anterior
        FROM public.vr_prd_promocao
        WHERE cd_produto IN ({placeholders_produtos})
          AND cd_valor IN (1, 2, 3)
          AND cd_empresa IN ({placeholders_empresas})
          AND tp_situacao = 'A'
          AND tp_situacaoitem = 'A'
          AND dt_inicio <= CURRENT_DATE
          AND (dt_final IS NULL OR dt_final >= CURRENT_DATE)
    """, (*cd_produtos, *cd_empresas_checar)) or []

    for r in linhas:
        tipo = _CD_VALOR_TIPO_PROMO.get(r["cd_valor"])
        if not tipo:
            continue
        cd_produto = r["cd_produto"]
        preco_promo = float(r["vl_promocao"]) if r["vl_promocao"] is not None else None
        if preco_promo is None:
            continue
        atual = resultado.setdefault(cd_produto, {"fabrica": None, "atacado": None, "varejo": None})
        existente = atual.get(tipo)
        if existente is None or preco_promo < existente["precoPromo"]:
            atual[tipo] = {
                "precoPromo": preco_promo,
                "precoAnterior": float(r["vl_anterior"]) if r["vl_anterior"] is not None else None,
            }
    return resultado


def _promo_prioritaria(promo: dict):
    """Usado so pra ORDENAR pela coluna "Preco Promo" (precisa de um unico
    valor por item pra comparar) - prioriza varejo (preco de cliente final)
    > atacado > fabrica quando mais de um tipo esta em promocao ao mesmo
    tempo. Retorna (promo_escolhida, tipoPromo). A EXIBICAO na tela mostra
    todos os tipos ativos (ver _promos_ativas_lista), essa funcao nao."""
    if promo.get("varejo"):
        return promo["varejo"], "Varejo"
    if promo.get("atacado"):
        return promo["atacado"], "Atacado"
    if promo.get("fabrica"):
        return promo["fabrica"], "Fábrica"
    return None, None


def _promos_ativas_lista(promo: dict) -> list:
    """Todos os tipos de promocao ativos pro produto (nao so o prioritario) -
    pra exibir Varejo E Atacado juntos quando os dois estiverem em promocao
    ao mesmo tempo, em vez de esconder um deles."""
    ordem = [("varejo", "Varejo"), ("atacado", "Atacado"), ("fabrica", "Fábrica")]
    return [
        {"tipo": label, "precoPromo": promo[chave]["precoPromo"], "precoAnterior": promo[chave]["precoAnterior"]}
        for chave, label in ordem
        if promo.get(chave)
    ]


def _obter_primeira_oportunidade(
    referencias: list, status_filtro: Optional[list] = None,
    mes_referencia: Optional[str] = None, cd_empresas: Optional[list] = None,
) -> dict:
    """Data mais antiga entre os SKUs de cada referencia que
    estao HOJE (atual=true) em algum status "OPORTUNIDADE..." - via
    hist_dproduto, historico tipo SCD (uma linha por trecho de tempo que o
    produto ficou com aquele conjunto de atributos). SKU que ja foi
    oportunidade e voltou pra EM LINHA nao conta (so quem esta oportunidade
    agora). Data de cada SKU = a PRIMEIRA vez que ele virou qualquer status
    OPORTUNIDADE (nao o dt_inicio da linha atual, que reinicia a cada mudanca
    de cadastro). Data da referencia/cor = a MAIS RECENTE entre os SKUs, ou
    seja, quando o ULTIMO SKU virou FL (todos ja eram FL a partir dali).

    Quando a tela tem um filtro de status ativo, so considera os SKUs que
    TAMBEM passam nesse filtro - como status e um valor so por SKU (nao da
    pra ser "EM LINHA" e "OPORTUNIDADE" ao mesmo tempo), filtrar so por
    "EM LINHA" por exemplo faz essa funcao nao achar nada pra ninguem, o
    que e o correto (pedido do usuario: analisar so os SKUs do filtro).

    mes_referencia + cd_empresas (opcionais): quando informados, so conta
    um SKU se ele tiver estoque ou venda nas lojas filtradas (giro_produto_
    snapshot) - pedido explicito do usuario, pra "Meses FL" nao vir de uma
    cor/tamanho que nem aparece em lugar nenhum da tela com esse filtro de
    loja (cor morta ali, mesmo que em oportunidade ha anos no cadastro).
    Fica opcional pra nao mudar o calculo de quem ainda chama sem esses
    dois parametros (ex: durante o recalculo do giro, antes do snapshot
    desse mes/empresa existir)."""
    referencias = list(set(referencias))
    if not referencias:
        return {}

    if status_filtro:
        status_oportunidade = [s for s in status_filtro if s.strip().upper().startswith("OPORTUNIDADE")]
        if not status_oportunidade:
            return {}
        clausula_status = " AND status = ANY(%s)"
        params_status: tuple = (status_oportunidade,)
    else:
        clausula_status = " AND status ILIKE 'OPORTUNIDADE%%'"
        params_status = ()

    clausula_ativo, params_ativo = "", ()
    if mes_referencia and cd_empresas:
        placeholders_emp = ",".join(["%s"] * len(cd_empresas))
        clausula_ativo = f"""
          AND EXISTS (
              SELECT 1 FROM giro_produto_snapshot g
              WHERE g.cd_produto = hist_dproduto.cd_produto
                AND g.mes_referencia = %s AND g.cd_empresa IN ({placeholders_emp})
                AND (g.estoque_atual > 0 OR g.venda_media_3m > 0)
          )"""
        params_ativo = (mes_referencia, *cd_empresas)

    clausula_colecao, params_colecao = _clausula_colecao_hist()
    clausula_cor_fl, params_cor_fl = _clausula_cor_inteira_fl(mes_referencia, cd_empresas)
    placeholders = ",".join(["%s"] * len(referencias))
    rows = execute_query(f"""
        SELECT referencia, MAX((
            SELECT MIN(h2.dt_inicio) FROM hist_dproduto h2
            WHERE h2.cd_produto = hist_dproduto.cd_produto
              AND h2.status ILIKE 'OPORTUNIDADE%%'
        )) AS dt_primeira
        FROM hist_dproduto
        WHERE referencia IN ({placeholders})
          AND atual = true
          {clausula_status}{clausula_colecao}{clausula_ativo}{clausula_cor_fl}
        GROUP BY referencia
    """, (*referencias, *params_status, *params_colecao, *params_ativo, *params_cor_fl)) or []
    return {r["referencia"]: r["dt_primeira"] for r in rows}


def _obter_primeira_oportunidade_por_referencia_e_cor(
    referencias: list, status_filtro: Optional[list] = None,
    mes_referencia: Optional[str] = None, cd_empresas: Optional[list] = None,
) -> dict:
    """Mesma ideia de _obter_primeira_oportunidade, mas em lote pra VARIAS
    referencias de uma vez e agrupado tambem por cor (chave (referencia,
    cor) -> data) - usado pelos cards de totais do giro pra calcular o
    desconto sugerido por cor (cada cor com seu proprio giro/Meses FL), nao
    pela media da referencia inteira."""
    referencias = list(set(referencias))
    if not referencias:
        return {}

    if status_filtro:
        status_oportunidade = [s for s in status_filtro if s.strip().upper().startswith("OPORTUNIDADE")]
        if not status_oportunidade:
            return {}
        clausula_status = " AND status = ANY(%s)"
        params_status: tuple = (status_oportunidade,)
    else:
        clausula_status = " AND status ILIKE 'OPORTUNIDADE%%'"
        params_status = ()

    clausula_ativo, params_ativo = "", ()
    if mes_referencia and cd_empresas:
        placeholders_emp = ",".join(["%s"] * len(cd_empresas))
        clausula_ativo = f"""
          AND EXISTS (
              SELECT 1 FROM giro_produto_snapshot g
              WHERE g.cd_produto = hist_dproduto.cd_produto
                AND g.mes_referencia = %s AND g.cd_empresa IN ({placeholders_emp})
                AND (g.estoque_atual > 0 OR g.venda_media_3m > 0)
          )"""
        params_ativo = (mes_referencia, *cd_empresas)

    clausula_colecao, params_colecao = _clausula_colecao_hist()
    clausula_cor_fl, params_cor_fl = _clausula_cor_inteira_fl(mes_referencia, cd_empresas)
    placeholders = ",".join(["%s"] * len(referencias))
    rows = execute_query(f"""
        SELECT referencia, COALESCE(ds_cor, 'SEM COR') AS cor, MAX((
            SELECT MIN(h2.dt_inicio) FROM hist_dproduto h2
            WHERE h2.cd_produto = hist_dproduto.cd_produto
              AND h2.status ILIKE 'OPORTUNIDADE%%'
        )) AS dt_primeira
        FROM hist_dproduto
        WHERE referencia IN ({placeholders})
          AND atual = true
          {clausula_status}{clausula_colecao}{clausula_ativo}{clausula_cor_fl}
        GROUP BY referencia, COALESCE(ds_cor, 'SEM COR')
    """, (*referencias, *params_status, *params_colecao, *params_ativo, *params_cor_fl)) or []
    return {(r["referencia"], r["cor"]): r["dt_primeira"] for r in rows}


def _cd_produtos_cor_com_oportunidade(dados: list, primeiras_por_cor: dict) -> list:
    """cd_produto representativo so das cores que TEM Meses FL. Cor sem data
    de oportunidade nunca gera desconto sugerido (_calcular_percentual_
    campanha devolve 0 quando meses e None), entao buscar preco/promo dela
    seria so custo - e custo alto: com todas as lojas selecionadas sao
    dezenas de milhares de SKUs, o que levava a primeira consulta (cache de
    preco frio) de ~4s pra ~40s."""
    return [
        cor_item["cdProdutoPreco"]
        for item in dados for cor_item in item["porCor"]
        if cor_item["cdProdutoPreco"] and primeiras_por_cor.get((item["referencia"], cor_item["cor"]))
    ]


def _status_produto_disponiveis() -> list:
    """Valores distintos de status de produto (giro_prd_referencia) -
    pro filtro de status do Giro. Rapida (materialized view)."""
    rows = execute_query(
        "SELECT DISTINCT status FROM giro_prd_referencia WHERE status IS NOT NULL ORDER BY 1", ()
    ) or []
    return [r["status"] for r in rows]


def _clausula_status(status_filtro: Optional[list]) -> tuple:
    """(sql, params) pro filtro opcional de status - string vazia se nao
    tiver filtro (nenhum custo extra)."""
    clausula, params = "", ()
    if status_filtro:
        clausula += " AND p.status = ANY(%s)"
        params += (status_filtro,)
    colecoes = _COLECAO_SKU.get()
    if colecoes:
        clausula += " AND p.colecao = ANY(%s)"
        params += (list(colecoes),)
    return clausula, params


def _clausula_colecao_hist() -> tuple:
    """Mesmo filtro de colecao, pras consultas em hist_dproduto (Meses FL): so SKUs da colecao contam."""
    colecoes = _COLECAO_SKU.get()
    if not colecoes:
        return "", ()
    return (" AND hist_dproduto.cd_produto IN (SELECT cd_produto FROM giro_prd_referencia WHERE colecao = ANY(%s))", (list(colecoes),))


def _aplicar_filtros_categoria(
    dados_completos: list,
    linha_filtro: Optional[list] = None,
    familia_filtro: Optional[list] = None,
    grupo_filtro: Optional[list] = None,
    colecao_filtro: Optional[list] = None,
    referencia_busca: Optional[str] = None,
) -> list:
    """Filtros adicionais da tela de Giro (dropdowns de Linha/Familia/Grupo/
    Colecao - multi-select, cada um independente - e busca por Referencia -
    texto livre, contains) - complementam o dimensaoFiltro/categoriaFiltro
    (que so filtra UMA categoria de cada vez, vindo do clique numa barra do
    grafico). Usa o item['categorias'] que _obter_matriz_agregada ja
    calculou, sem precisar de outra consulta nem tocar no cache."""
    if linha_filtro:
        dados_completos = [i for i in dados_completos if i["categorias"].get("linha") in linha_filtro]
    if familia_filtro:
        dados_completos = [i for i in dados_completos if i["categorias"].get("familia") in familia_filtro]
    if grupo_filtro:
        dados_completos = [i for i in dados_completos if i["categorias"].get("grupo") in grupo_filtro]
    if colecao_filtro:
        dados_completos = [i for i in dados_completos if i["categorias"].get("colecao") in colecao_filtro]
    if referencia_busca and referencia_busca.strip():
        termo = referencia_busca.strip().upper()
        # Achar tambem pela referencia que foi unificada nela (ex: 103606 -> 103605).
        dados_completos = [
            i for i in dados_completos
            if termo in str(i["referencia"]).upper() or any(termo in str(u).upper() for u in i.get("referenciasUnificadas") or [])
        ]
    return dados_completos


def _filtrar_tipo_referencia(dados: list, tipo: Optional[str], mes_referencia: str, cd_empresas: list) -> list:
    """Filtro 'Mistas' / 'Nao mistas' da tela (ver _referencias_mistas)."""
    if tipo not in ("mistas", "naoMistas"):
        return dados
    mistas = _referencias_mistas([i["referencia"] for i in dados], mes_referencia, cd_empresas)
    quer_mista = tipo == "mistas"
    return [i for i in dados if (i["referencia"] in mistas) == quer_mista]


def _top_produtos_giro(mes_referencia: str, cd_empresas: list, status_filtro: Optional[list] = None) -> dict:
    """Top 10 melhor e pior giro por produto, somando estoque/venda das
    empresas selecionadas que ja tem giro_produto_snapshot pro mes pedido.
    Produtos com venda media = 0 (sem nenhuma venda no periodo, so estoque
    parado) usam o proprio estoque como giro (ver _giro) - sao o pior caso
    na pratica, e o numero alto (geralmente bem maior que qualquer giro
    numerico real) ja garante que aparecem no topo do "pior giro" sem
    precisar de uma lista separada."""
    placeholders = ",".join(["%s"] * len(cd_empresas))
    clausula_status, params_status = _clausula_status(status_filtro)
    rows = execute_query(f"""
        SELECT g.cd_produto, p.referencia, p.produto AS nome,
            SUM(g.estoque_atual) AS estoque_atual, SUM(g.venda_media_3m) AS venda_media_3m
        FROM giro_produto_snapshot g
        LEFT JOIN giro_prd_referencia p ON p.cd_produto = g.cd_produto
        WHERE g.mes_referencia = %s AND g.cd_empresa IN ({placeholders}){clausula_status}
        GROUP BY 1, 2, 3
    """, (mes_referencia, *cd_empresas, *params_status)) or []

    itens = []
    for r in rows:
        estoque = float(r["estoque_atual"] or 0)
        venda_media = float(r["venda_media_3m"] or 0)
        if estoque <= 0:
            continue
        itens.append({
            "cdProduto": r["cd_produto"],
            "referencia": r["referencia"] or str(r["cd_produto"]),
            "nome": r["nome"] or "(sem cadastro)",
            "estoqueAtual": estoque,
            "vendaMedia3m": venda_media,
            "giro": _giro(estoque, venda_media),
        })

    melhor_giro = sorted(itens, key=lambda i: i["giro"])[:TOP_N_PRODUTOS_GIRO]
    pior_giro = sorted(itens, key=lambda i: i["giro"], reverse=True)[:TOP_N_PRODUTOS_GIRO]

    return {"melhorGiro": melhor_giro, "piorGiro": pior_giro}


def _montar_resposta(mes_referencia: str, cd_empresas: list, status_filtro: Optional[list] = None) -> dict:
    _criar_tabela_giro()
    placeholders = ",".join(["%s"] * len(cd_empresas))
    rows = execute_query(
        f"SELECT * FROM giro_snapshot WHERE mes_referencia = %s AND cd_empresa IN ({placeholders}) ORDER BY cd_empresa",
        (mes_referencia, *cd_empresas)
    ) or []

    calculadas = {r["cd_empresa"] for r in rows}
    empresas_faltantes = [
        {"cdEmpresa": e, "nome": _nome_empresa_cmv(e)}
        for e in cd_empresas if e not in calculadas
    ]

    if not rows:
        return {
            "itens": [], "consolidadoFabrica": None, "consolidadoLojas": None, "consolidadoGeral": None,
            "dtCalculado": None, "mesIni": None, "mesFim": None,
            "mesReferencia": mes_referencia, "empresasFaltantes": empresas_faltantes,
            "topProdutos": {"melhorGiro": [], "piorGiro": []},
        }

    # Sem filtro de status: le direto do snapshot por empresa (agregado,
    # instantaneo). Com filtro de status: agrega na hora a partir do
    # snapshot por produto (junta com o status do cadastro) - mais uma
    # consulta, mas ainda so no cache local, nao nas views lentas.
    if status_filtro:
        clausula_status, params_status = _clausula_status(status_filtro)
        linhas_status = execute_query(f"""
            SELECT g.cd_empresa, SUM(g.estoque_atual) AS estoque_atual, SUM(g.venda_media_3m) AS venda_media_3m
            FROM giro_produto_snapshot g
            LEFT JOIN giro_prd_referencia p ON p.cd_produto = g.cd_produto
            WHERE g.mes_referencia = %s AND g.cd_empresa IN ({placeholders}){clausula_status}
            GROUP BY 1
        """, (mes_referencia, *cd_empresas, *params_status)) or []
        valores_por_empresa = {r["cd_empresa"]: (float(r["estoque_atual"] or 0), float(r["venda_media_3m"] or 0)) for r in linhas_status}
    else:
        valores_por_empresa = {r["cd_empresa"]: (float(r["estoque_atual"]), float(r["venda_media_3m"])) for r in rows}

    itens = []
    for cd_empresa in calculadas:
        estoque, venda_media = valores_por_empresa.get(cd_empresa, (0.0, 0.0))
        itens.append({
            "cdEmpresa": cd_empresa,
            "nome": _nome_empresa_cmv(cd_empresa),
            "tipo": "fabrica" if _eh_fabrica(cd_empresa) else "loja",
            "estoqueAtual": estoque,
            "vendaMedia3m": venda_media,
            "giro": _giro(estoque, venda_media),
        })
    itens.sort(key=lambda i: i["cdEmpresa"])

    itens_fabrica = [i for i in itens if i["tipo"] == "fabrica"]
    itens_lojas = [i for i in itens if i["tipo"] == "loja"]

    def _consolidar(lista):
        if not lista:
            return None
        estoque_total = sum(i["estoqueAtual"] for i in lista)
        venda_total = sum(i["vendaMedia3m"] for i in lista)
        return {"estoqueAtual": estoque_total, "vendaMedia3m": venda_total, "giro": _giro(estoque_total, venda_total)}

    return {
        "itens": itens,
        "consolidadoFabrica": _consolidar(itens_fabrica),
        "consolidadoLojas": _consolidar(itens_lojas),
        "consolidadoGeral": _consolidar(itens),
        "dtCalculado": max(r["dt_calculado"] for r in rows).isoformat(),
        "mesIni": rows[0]["mes_ini"],
        "mesFim": rows[0]["mes_fim"],
        "mesReferencia": mes_referencia,
        "empresasFaltantes": empresas_faltantes,
        "topProdutos": _top_produtos_giro(mes_referencia, list(calculadas), status_filtro),
    }


@router.get("/api/giro/status-produtos")
def listar_status_produtos():
    """Valores de status de produto disponiveis, pro filtro de status do
    Giro (ex: EM LINHA, OPORTUNIDADE ATE 1 ANO, LEVE DEFEITO...)."""
    try:
        return {"status": _status_produto_disponiveis()}
    except Exception as e:
        print(f"[ERROR] Erro ao listar status de produto: {e}")
        raise HTTPException(status_code=500, detail=f"Erro ao listar status de produto: {str(e)}")


@router.get("/api/giro/opcoes-filtro")
def listar_opcoes_filtro_giro():
    """Valores distintos de linha/familia/grupo/colecao (giro_prd_referencia)
    pros dropdowns de filtro adicionais da tela de Giro, junto do filtro de
    status ja existente."""
    try:
        def _distintos(coluna: str) -> list:
            rows = execute_query(
                f"SELECT DISTINCT {coluna} FROM giro_prd_referencia WHERE {coluna} IS NOT NULL ORDER BY 1", ()
            ) or []
            return [r[coluna] for r in rows]

        return {
            "linhas": _distintos("linha"),
            "familias": _distintos("familia"),
            "grupos": _distintos("grupo"),
            "colecoes": _distintos("colecao"),
        }
    except Exception as e:
        print(f"[ERROR] Erro ao listar opcoes de filtro do giro: {e}")
        raise HTTPException(status_code=500, detail=f"Erro ao listar opcoes de filtro do giro: {str(e)}")


@router.get("/api/giro/dados")
def obter_giro(
    mesReferencia: Optional[str] = Query(None, description="Mes de referencia YYYY-MM (default: mes atual)"),
    empresas: Optional[str] = Query(None, description="Lista de cd_empresa separados por virgula (default: todas)"),
    status: Optional[str] = Query(None, description="Lista de status de produto separados por virgula (default: todos)")
):
    """Snapshot de giro ja calculado pro mes de referencia + empresas
    pedidos (nao recalcula na hora - use /recalcular pra isso). Empresas
    ainda sem calculo pra esse mes voltam em 'empresasFaltantes'. Filtro de
    status e so leitura - agrega o cache por produto na hora, sem precisar
    recalcular nada."""
    try:
        mes_ref = mesReferencia or _mes_atual()
        cd_empresas = _parse_empresas_giro(empresas)
        status_filtro = [s.strip() for s in status.split(",") if s.strip()] if status else None
        return _montar_resposta(mes_ref, cd_empresas, status_filtro)
    except HTTPException:
        raise
    except Exception as e:
        print(f"[ERROR] Erro ao buscar giro: {e}")
        import traceback
        traceback.print_exc()
        raise HTTPException(status_code=500, detail=f"Erro ao buscar giro: {str(e)}")


@router.post("/api/giro/recalcular")
def recalcular_giro(
    mesReferencia: Optional[str] = Query(None, description="Mes de referencia YYYY-MM (default: mes atual)"),
    empresas: Optional[str] = Query(None, description="Lista de cd_empresa separados por virgula (default: todas)")
):
    """
    Recalcula o giro pro mes de referencia + empresas pedidos. Filtrar por
    empresa reduz o tempo (1 loja ~40s contra ~80s de todas juntas - ver
    docstring do modulo pro detalhe de onde vem essa diferenca). Filtrar por
    mes de referencia nao muda o tempo (estoque historico custa o mesmo que
    estoque de hoje).
    """
    try:
        mes_ref = mesReferencia or _mes_atual()
        cd_empresas = _parse_empresas_giro(empresas)
        return _calcular_giro(mes_ref, cd_empresas)
    except HTTPException:
        raise
    except Exception as e:
        print(f"[ERROR] Erro ao recalcular giro: {e}")
        import traceback
        traceback.print_exc()
        raise HTTPException(status_code=500, detail=f"Erro ao recalcular giro: {str(e)}")


# ============================================================================
# RECALCULO AUTOMATICO (agendador em background) - pedido do usuario depois
# de achar uma loja (Tabosa) com o giro desatualizado ha 8 dias: o estoque
# so e mesmo "tempo real" se alguem clicar em Recalcular. Em vez de
# recalcular em TODA consulta (deixaria a tela de 0 pra ~7-80s a cada clique
# - ver timings na docstring do modulo), roda em background, so pro MES
# ATUAL (mes passado nunca fica desatualizado - o corte de estoque dele e
# uma data fixa no passado, sempre o mesmo resultado), recalculando so as
# empresas com o ultimo calculo velho (ou nunca calculado).
#
# LIMITACAO IMPORTANTE: isso so roda enquanto o PROCESSO do backend estiver
# de pe. Num plano Render que hiberna por inatividade, o loop para junto
# com o processo - o recalculo so volta a acontecer quando alguem acessa o
# site de novo (o que acorda o servico e reinicia esse loop do zero). Nao e
# um cron de verdade (garantido rodar numa hora fixa mesmo sem ninguem
# acessando) - pra isso, precisaria de um Render Cron Job separado (outro
# servico no render.yaml) ou um pinger externo.
# ============================================================================

INTERVALO_VERIFICACAO_AGENDADOR_SEGUNDOS = 60 * 60  # confere a cada 1h
IDADE_MAXIMA_SNAPSHOT_HORAS = 24  # recalcula se o ultimo calculo (ou nunca calculado) tiver mais que isso


def _snapshot_giro_desatualizado(cd_empresa: int, mes_referencia: str) -> bool:
    """Se o giro dessa empresa, pro mes de referencia, nunca foi calculado
    OU o ultimo calculo tem mais de IDADE_MAXIMA_SNAPSHOT_HORAS horas."""
    rows = execute_query(
        "SELECT dt_calculado FROM giro_snapshot WHERE cd_empresa = %s AND mes_referencia = %s",
        (cd_empresa, mes_referencia)
    ) or []
    if not rows:
        return True
    idade = datetime.now() - rows[0]["dt_calculado"]
    return idade.total_seconds() > IDADE_MAXIMA_SNAPSHOT_HORAS * 3600


async def loop_recalculo_automatico_giro():
    """Roda pra sempre em background (ver _app.on_event("startup") em
    main.py): a cada INTERVALO_VERIFICACAO_AGENDADOR_SEGUNDOS, verifica
    quais empresas estao com o giro do MES ATUAL desatualizado e recalcula
    todas elas numa chamada so (mais rapido que uma por vez - ver
    _calcular_giro). O calculo em si (sincrono, pesado) roda numa thread
    separada (asyncio.to_thread) pra nao travar o resto da API enquanto
    isso acontece."""
    _criar_tabela_giro()
    while True:
        try:
            mes_ref = _mes_atual()
            cd_empresas = _parse_empresas_giro(None)
            desatualizadas = [e for e in cd_empresas if _snapshot_giro_desatualizado(e, mes_ref)]
            if desatualizadas:
                print(f"[AGENDADOR GIRO] {len(desatualizadas)} empresa(s) desatualizada(s) no mes {mes_ref}: {desatualizadas} - recalculando...")
                await asyncio.to_thread(_calcular_giro, mes_ref, desatualizadas)
                print(f"[AGENDADOR GIRO] Recalculo automatico concluido - mes {mes_ref}")
        except Exception as e:
            print(f"[AGENDADOR GIRO] Erro no recalculo automatico: {e}")
            import traceback
            traceback.print_exc()
        await asyncio.sleep(INTERVALO_VERIFICACAO_AGENDADOR_SEGUNDOS)


@router.get("/api/giro/matriz-produtos")
def matriz_produtos_giro(
    mesReferencia: Optional[str] = Query(None, description="Mes de referencia YYYY-MM (default: mes atual)"),
    empresas: Optional[str] = Query(None, description="Lista de cd_empresa separados por virgula (default: todas)"),
    pagina: int = Query(1, ge=1, description="Pagina (comeca em 1)"),
    porPagina: int = Query(50, ge=1, le=200, description="Produtos por pagina"),
    ordenarPor: str = Query("referencia", description="'referencia', 'nome', 'total', 'estoque', 'totalVenda', 'precoFabrica', 'precoAtacado', 'precoVarejo', 'precoPromo', 'mesesOportunidade', ou um cd_empresa (ex: '3')"),
    ordem: str = Query("asc", description="'asc' ou 'desc'"),
    giroMinimo: Optional[float] = Query(None, description="So retorna referencias com giro TOTAL maior que esse valor (referencias sem giro - SV-3M/sem estoque - ficam de fora)"),
    status: Optional[str] = Query(None, description="Lista de status de produto separados por virgula (default: todos) - mesmo filtro usado no resto do Giro"),
    dimensaoFiltro: Optional[str] = Query(None, description="grupo, linha, familia, colecao ou status - filtra so as referencias dessa categoria (ex: clicou numa barra do grafico por dimensao)"),
    categoriaFiltro: Optional[str] = Query(None, description="Valor da categoria (ex: 'BODY', 'SEM CLASSIFICACAO') - exige dimensaoFiltro junto."),
    oportunidadeDesconto: bool = Query(False, description="Quando true, so retorna referencias que batem na regra 'pode ganhar ou aumentar desconto' (mesma logica do card de totais) - filtra a base INTEIRA antes de paginar, nao so a pagina atual"),
    canaisDesconto: Optional[str] = Query(None, description="Canais dos flags de oportunidade: atacado, varejo ou atacado,varejo (default: os dois)"),
    linha: Optional[str] = Query(None, description="Lista de linha separadas por virgula (default: todas) - filtro independente do dimensaoFiltro"),
    familia: Optional[str] = Query(None, description="Lista de familia separadas por virgula (default: todas)"),
    grupo: Optional[str] = Query(None, description="Lista de grupo separados por virgula (default: todos)"),
    tipoReferencia: Optional[str] = Query(None, description="'mistas' ou 'naoMistas' (default: todas)"),
    colecao: Optional[str] = Query(None, description="Lista de colecao separadas por virgula (default: todas)"),
    referenciaBusca: Optional[str] = Query(None, description="Busca por referencia (contains, case-insensitive)"),
    mesesFLMinimo: Optional[int] = Query(None, description="So retorna referencias com Meses FL maior que esse valor (referencias sem Meses FL ficam de fora) - filtra a base INTEIRA antes de paginar"),
    manterDescontoAlto: bool = Query(False, description="Varejo: referencias nao mistas, apos 12 meses como FL, com desconto atual >= 50% mantem o desconto que ja tem"),
    manterDescontoAltoAtacado: bool = Query(False, description="Atacado: referencias nao mistas, apos 12 meses como FL, com desconto atual >= 50% mantem o desconto que ja tem"),
    simularMesesFL13: bool = Query(False, description="Simulacao: referencias com Meses FL de 9 a 12 entram na regra como se tivessem 13 meses"),
):
    """
    Giro por REFERENCIA (nao por SKU/cor/tamanho individual) e empresa, numa
    matriz: referencia/descricao + uma coluna de giro por empresa
    selecionada + giro total (soma do estoque de TODOS os produtos daquela
    referencia / soma da venda media de todos eles, de todas as empresas do
    filtro). Produtos sem referencia cadastrada viram uma "referencia" so
    deles (o proprio codigo), pra nao misturar produtos diferentes sem
    cadastro num unico grupo. Le direto do cache por produto
    (giro_produto_snapshot) - sem nenhuma query pesada, ja que os dados ja
    estao la (mesmo cache usado no top 10). Paginado por referencia (bem
    menos que por SKU - ex: 2 mil referencias contra 20+ mil produtos).

    Ordenavel por qualquer coluna (loja ou total) - ordena a base INTEIRA,
    nao so a pagina atual (senao "ordenar" so reordenaria os mesmos 50 itens
    da pagina). Isso exige o giro de todas as referencias calculado antes de
    paginar - ver _obter_matriz_agregada pro cache que evita refazer isso a
    cada clique.
    """
    try:
        _MANTER_DESCONTO_ALTO_VAREJO.set(manterDescontoAlto)
        _MANTER_DESCONTO_ALTO_ATACADO.set(manterDescontoAltoAtacado)
        _SIMULAR_MESES_FL_13.set(simularMesesFL13)
        mes_ref = mesReferencia or _mes_atual()
        cd_empresas = _parse_empresas_giro(empresas)
        placeholders = ",".join(["%s"] * len(cd_empresas))

        calculadas = {
            r["cd_empresa"] for r in execute_query(
                f"SELECT DISTINCT cd_empresa FROM giro_snapshot WHERE mes_referencia = %s AND cd_empresa IN ({placeholders})",
                (mes_ref, *cd_empresas)
            ) or []
        }
        empresas_faltantes = [{"cdEmpresa": e, "nome": _nome_empresa_cmv(e)} for e in cd_empresas if e not in calculadas]
        empresas_colunas = [{"cdEmpresa": e, "nome": _nome_empresa_cmv(e)} for e in cd_empresas]

        status_filtro = [s.strip() for s in status.split(",") if s.strip()] if status else None
        _COLECAO_SKU.set(tuple(v.strip() for v in colecao.split(',') if v.strip()) if colecao else ())
        dados_completos = _obter_matriz_agregada(mes_ref, cd_empresas, status_filtro)

        DIMENSOES_FILTRAVEIS = {"grupo", "linha", "familia", "colecao", "status"}
        if dimensaoFiltro is not None:
            if dimensaoFiltro not in DIMENSOES_FILTRAVEIS:
                raise HTTPException(status_code=400, detail=f"dimensaoFiltro invalida: {dimensaoFiltro}. Use uma de: {sorted(DIMENSOES_FILTRAVEIS)}")
            if categoriaFiltro is None:
                raise HTTPException(status_code=400, detail="categoriaFiltro e obrigatorio junto com dimensaoFiltro")
            dados_completos = [i for i in dados_completos if i["categorias"].get(dimensaoFiltro) == categoriaFiltro]

        linha_filtro = [v.strip() for v in linha.split(",") if v.strip()] if linha else None
        familia_filtro = [v.strip() for v in familia.split(",") if v.strip()] if familia else None
        grupo_filtro = [v.strip() for v in grupo.split(",") if v.strip()] if grupo else None
        colecao_filtro = [v.strip() for v in colecao.split(",") if v.strip()] if colecao else None
        dados_completos = _aplicar_filtros_categoria(
            dados_completos, linha_filtro, familia_filtro, grupo_filtro, None, referenciaBusca
        )
        dados_completos = _filtrar_tipo_referencia(dados_completos, tipoReferencia, mes_ref, cd_empresas)

        # Giro / Meses FL / "pode ganhar ou aumentar desconto" sao avaliados
        # JUNTOS e POR COR: a referencia so entra se tiver pelo menos UMA cor
        # que bate em todos eles ao mesmo tempo. Avaliar um por um (maior
        # giro entre as cores x maior Meses FL entre as cores) deixava passar
        # referencia onde cada criterio vinha de uma cor diferente. Roda em
        # cima de TODA a base filtrada (nao so da pagina) pra paginar certo -
        # senao o filtro so enxergaria a pagina atual.
        primeiras_por_cor = None
        mista_dict = None
        if giroMinimo is not None or mesesFLMinimo is not None or oportunidadeDesconto:
            primeiras_por_cor = _obter_primeira_oportunidade_por_referencia_e_cor(
                [i["referencia"] for i in dados_completos], status_filtro, mes_ref, cd_empresas
            )
            mista_dict = _mista_por_referencia(dados_completos, primeiras_por_cor, mes_ref, cd_empresas, status_filtro)
            cd_produtos_cor = _cd_produtos_cor_com_oportunidade(dados_completos, primeiras_por_cor)
            precos_cor = _obter_precos_produtos(cd_produtos_cor)
            promocoes_cor = _obter_promocoes_produtos(cd_produtos_cor, cd_empresas)
            hoje_filtro_cor = date.today()
            fallback_cheio = _fallback_preco_cheio_por_referencia(dados_completos, precos_cor, promocoes_cor)

            dados_completos = [
                i for i in dados_completos
                if _cores_no_filtro(
                    i, precos_cor, promocoes_cor, primeiras_por_cor, hoje_filtro_cor,
                    giroMinimo, mesesFLMinimo, oportunidadeDesconto, mista_dict.get(i["referencia"]),
                    _parse_canais_desconto(canaisDesconto), fallback_cheio.get(i["referencia"]),
                )
            ]

        total_referencias = len(dados_completos)
        total_paginas = max(1, -(-total_referencias // porPagina))

        # Extrai o valor de ordenacao de cada item - nulos sempre por
        # ultimo, em qualquer direcao (senao "desc" jogaria os nulos pra
        # primeira posicao, o que nao faz sentido pra giro).
        CHAVES_PRECO = {"precoFabrica": "precoFabrica", "precoAtacado": "precoAtacado", "precoVarejo": "precoVarejo"}
        if ordenarPor == "referencia":
            extrair = lambda i: i["referencia"]
        elif ordenarPor == "nome":
            extrair = lambda i: i["nome"]
        elif ordenarPor == "total":
            extrair = lambda i: i["giroTotal"]
        elif ordenarPor == "estoque":
            extrair = lambda i: i["estoqueTotal"]
        elif ordenarPor == "totalVenda":
            extrair = lambda i: i["vendaTotal"]
        elif ordenarPor in CHAVES_PRECO:
            # Preco de ordenacao precisa de TODAS as referencias (nao so da
            # pagina), senao "ordenar" so reordenaria os 50 itens que ja
            # estavam na pagina. So busca em lote quando realmente for
            # ordenar por preco - fica no cache por cd_produto, entao trocar
            # de pagina ou reordenar de novo depois nao busca de novo.
            chave_preco = CHAVES_PRECO[ordenarPor]
            precos_completos = _obter_precos_produtos([i["cdProdutoPreco"] for i in dados_completos])
            extrair = lambda i: (precos_completos.get(i["cdProdutoPreco"]) or {}).get(chave_preco)
        elif ordenarPor == "precoPromo":
            # Mesmo motivo do bloco de preco acima: pra ordenar direito
            # precisa do promo de TODAS as referencias, nao so da pagina.
            promocoes_completas = _obter_promocoes_produtos([i["cdProdutoPreco"] for i in dados_completos], cd_empresas)

            def _extrair_promo(i):
                promo = promocoes_completas.get(i["cdProdutoPreco"]) or {"fabrica": None, "atacado": None, "varejo": None}
                escolhida, _ = _promo_prioritaria(promo)
                return escolhida["precoPromo"] if escolhida else None

            extrair = _extrair_promo
        elif ordenarPor == "mesesOportunidade":
            # Mesmo motivo dos blocos acima: pra ordenar direito precisa da
            # data de TODAS as referencias, nao so da pagina.
            primeiras_completas = _obter_primeira_oportunidade([i["referencia"] for i in dados_completos], status_filtro, mes_ref, cd_empresas)

            def _extrair_meses(i):
                dt_primeira = primeiras_completas.get(i["referencia"])
                if not dt_primeira:
                    return None
                hoje = date.today()
                return (hoje.year - dt_primeira.year) * 12 + (hoje.month - dt_primeira.month)

            extrair = _extrair_meses
        else:
            try:
                cd_empresa_ord = int(ordenarPor)
            except ValueError:
                raise HTTPException(status_code=400, detail=f"ordenarPor invalido: {ordenarPor}")
            extrair = lambda i: (i["porLoja"].get(cd_empresa_ord) or {}).get("giro")

        desc = ordem == "desc"

        def _chave_ordenacao(item):
            v = extrair(item)
            if v is None:
                return (1, 0)
            if isinstance(v, str):
                return (0, v)
            return (0, -v if desc else v)

        # Strings (referencia/nome) usam reverse= pro sentido; numeros ja
        # tem o sinal invertido em _chave_ordenacao (pra nulos ficarem
        # sempre por ultimo mesmo com reverse=True).
        reverse_str = desc and ordenarPor in ("referencia", "nome")
        itens_ordenados = sorted(dados_completos, key=_chave_ordenacao, reverse=reverse_str)

        offset = (pagina - 1) * porPagina
        itens_pagina = itens_ordenados[offset:offset + porPagina]

        # Preco (fabrica/atacado/varejo) so pra pagina atual - buscar da base
        # inteira (2 mil+ referencias) a cada consulta seria desperdicio. Os
        # itens de itens_pagina sao os MESMOS objetos cacheados em
        # _cache_matriz_referencia (dados_completos) - monta dict novo pra
        # cada linha da resposta em vez de mutar o item cacheado.
        precos = _obter_precos_produtos([i["cdProdutoPreco"] for i in itens_pagina])
        promocoes = _obter_promocoes_produtos([i["cdProdutoPreco"] for i in itens_pagina], cd_empresas)
        primeiras_oportunidades = _obter_primeira_oportunidade([i["referencia"] for i in itens_pagina], status_filtro, mes_ref, cd_empresas)
        fallback_cheio_pagina = _fallback_preco_cheio_por_referencia(itens_pagina, precos, promocoes)
        # Pro "temCorSemMesesFL" (regra especial KISS ME/KISS ME PLUS so se
        # aplica em referencia mista) - se algum filtro de giro/Meses FL/
        # oportunidade ja buscou isso pra base INTEIRA la em cima, reusa;
        # senao busca so pras referencias da pagina atual (mesmo padrao de
        # preco/promo acima - nao vale a pena pra base inteira sem filtro).
        if primeiras_por_cor is None:
            primeiras_por_cor = _obter_primeira_oportunidade_por_referencia_e_cor(
                [i["referencia"] for i in itens_pagina], status_filtro, mes_ref, cd_empresas
            )
        if mista_dict is None:
            mista_dict = _mista_por_referencia(itens_pagina, primeiras_por_cor, mes_ref, cd_empresas, status_filtro)
        # Preco/promo de TODAS as cores das referencias da pagina - a regra da
        # referencia nao mista (desconto atual maximo, promo em alguma cor) olha
        # todas as cores.
        cds_cores_pagina = [c["cdProdutoPreco"] for i in itens_pagina for c in i["porCor"]]
        precos_cores_pagina = _obter_precos_produtos(cds_cores_pagina)
        promocoes_cores_pagina = _obter_promocoes_produtos(cds_cores_pagina, cd_empresas)
        hoje = date.today()
        itens_resposta = []
        for item in itens_pagina:
            preco = precos.get(item["cdProdutoPreco"]) or {"precoFabrica": None, "precoAtacado": None, "precoVarejo": None}
            promo = promocoes.get(item["cdProdutoPreco"]) or {"fabrica": None, "atacado": None, "varejo": None}
            dt_primeira_oportunidade = primeiras_oportunidades.get(item["referencia"])
            meses_oportunidade = None
            if dt_primeira_oportunidade:
                meses_oportunidade = (hoje.year - dt_primeira_oportunidade.year) * 12 + (hoje.month - dt_primeira_oportunidade.month)
            ctx_ref = _ctx_referencia_do_item(
                item, primeiras_por_cor, hoje, precos_cores_pagina, promocoes_cores_pagina, fallback_cheio_pagina.get(item["referencia"]),
            )
            itens_resposta.append({
                "referencia": item["referencia"],
                "nome": item["nome"],
                "porLoja": item["porLoja"],
                "estoqueTotal": item["estoqueTotal"],
                "vendaTotal": item["vendaTotal"],
                "giroTotal": item["giroTotal"],
                "precoFabrica": preco["precoFabrica"],
                "precoAtacado": preco["precoAtacado"],
                "precoVarejo": preco["precoVarejo"],
                "promocoes": _promos_ativas_lista(promo),
                "temLeveDefeito": item["temLeveDefeito"],
                "cores": item["cores"],
                "referenciasUnificadas": item.get("referenciasUnificadas") or [],
                "dtPrimeiraOportunidade": dt_primeira_oportunidade.isoformat() if dt_primeira_oportunidade else None,
                "mesesOportunidade": meses_oportunidade,
                "familia": (item.get("categorias") or {}).get("familia"),
                "linha": (item.get("categorias") or {}).get("linha"),
                "temCorSemMesesFL": mista_dict.get(item["referencia"], False),
                "giroRegra": ctx_ref["giro"],
                "mesesRegra": ctx_ref["meses"],
                "temPromoRegra": ctx_ref["tem_promo"],
                "descontoAtualRegraAtacado": ctx_ref["desc_atacado"],
                "descontoAtualRegraVarejo": ctx_ref["desc_varejo"],
                "precoCheioFallbackAtacado": (fallback_cheio_pagina.get(item["referencia"]) or {}).get("atacado"),
                "precoCheioFallbackVarejo": (fallback_cheio_pagina.get(item["referencia"]) or {}).get("varejo"),
            })

        return {
            "itens": itens_resposta,
            "empresas": empresas_colunas,
            "totalProdutos": total_referencias,
            "pagina": pagina,
            "porPagina": porPagina,
            "totalPaginas": total_paginas,
            "empresasFaltantes": empresas_faltantes,
            "mesReferencia": mes_ref,
        }
    except HTTPException:
        raise
    except Exception as e:
        print(f"[ERROR] Erro ao buscar matriz de produtos do giro: {e}")
        import traceback
        traceback.print_exc()
        raise HTTPException(status_code=500, detail=f"Erro ao buscar matriz de produtos do giro: {str(e)}")


@router.get("/api/giro/matriz-produtos/cores")
def matriz_produtos_giro_por_cor(
    referencia: str = Query(..., description="Referencia a abrir o detalhe por cor"),
    mesReferencia: Optional[str] = Query(None, description="Mes de referencia YYYY-MM (default: mes atual)"),
    empresas: Optional[str] = Query(None, description="Lista de cd_empresa separados por virgula (default: todas)"),
    status: Optional[str] = Query(None, description="Lista de status de produto separados por virgula (default: todos)"),
    giroMinimo: Optional[float] = Query(None, description="Mesmo filtro 'Giro maior que' da tabela - aplicado ao giro DA COR"),
    mesesFLMinimo: Optional[int] = Query(None, description="Mesmo filtro 'Meses FL maior que' da tabela - aplicado ao Meses FL DA COR"),
    oportunidadeDesconto: bool = Query(False, description="Mesmo checkbox da tabela - so as cores que, sozinhas, podem ganhar ou aumentar desconto"),
    canaisDesconto: Optional[str] = Query(None, description="Canais dos flags de oportunidade: atacado, varejo ou atacado,varejo (default: os dois)"),
    manterDescontoAlto: bool = Query(False, description="Varejo: referencias nao mistas, apos 12 meses como FL, com desconto atual >= 50% mantem o desconto que ja tem"),
    manterDescontoAltoAtacado: bool = Query(False, description="Atacado: referencias nao mistas, apos 12 meses como FL, com desconto atual >= 50% mantem o desconto que ja tem"),
    simularMesesFL13: bool = Query(False, description="Simulacao: referencias com Meses FL de 9 a 12 entram na regra como se tivessem 13 meses"),
    colecao: Optional[str] = Query(None, description="Mesmo filtro de colecao da tabela (nivel de SKU, como o status)"),
):
    """
    Abre UMA referencia por cor - mesma estrutura da matriz principal
    (giro por loja, precos, promocao, Meses FL), so que uma linha por cor em
    vez de somar tudo na referencia. Chamado sob demanda quando o usuario
    expande a linha na tela (nao faz parte da consulta principal, que
    continua agregada por referencia).

    Os filtros da tela (giro, Meses FL, oportunidade de desconto) valem
    aqui tambem, aplicados a CADA COR - a linha-pai entra no filtro quando
    pelo menos uma cor dela bate na regra, entao o detalhe tem que mostrar
    justamente quais cores sao essas, nao a referencia inteira (pedido
    explicito do usuario).
    """
    try:
        _MANTER_DESCONTO_ALTO_VAREJO.set(manterDescontoAlto)
        _MANTER_DESCONTO_ALTO_ATACADO.set(manterDescontoAltoAtacado)
        _SIMULAR_MESES_FL_13.set(simularMesesFL13)
        _COLECAO_SKU.set(tuple(v.strip() for v in colecao.split(",") if v.strip()) if colecao else ())
        mes_ref = mesReferencia or _mes_atual()
        cd_empresas = _parse_empresas_giro(empresas)
        status_filtro = [s.strip() for s in status.split(",") if s.strip()] if status else None

        dados_cor = _obter_matriz_agregada_por_cor(mes_ref, cd_empresas, referencia, status_filtro)
        primeiras_oportunidades = _obter_primeira_oportunidade_por_cor(referencia, status_filtro, mes_ref, cd_empresas)
        precos = _obter_precos_produtos([i["cdProdutoPreco"] for i in dados_cor])
        promocoes = _obter_promocoes_produtos([i["cdProdutoPreco"] for i in dados_cor], cd_empresas)
        hoje = date.today()
        # Regra especial KISS ME/KISS ME PLUS so vale se a referencia e
        # MISTA (pelo menos 1 cor sem Meses FL, ainda em linha) - ver
        # _referencia_tem_cor_sem_meses_fl. Aqui ja esta tudo escopado a 1
        # referencia so, entao e so checar se alguma cor ficou de fora do
        # dict de datas - MAS so da certo se dados_cor/primeiras_oportunidades
        # nao vieram com filtro de status (senao a query de origem ja
        # exclui as cores em linha antes de chegar aqui, e nunca
        # encontraria nenhuma - ver _referencias_mistas pro caso com
        # filtro de status ativo).
        familia_referencia = dados_cor[0].get("familia") if dados_cor else None
        linha_referencia = dados_cor[0].get("linha") if dados_cor else None
        tem_cor_sem_meses_fl = bool(_referencias_mistas([referencia], mes_ref, cd_empresas))

        # Preco cheio de reserva (maior preco do canal entre as cores da
        # referencia) pras cores sem preco cheio proprio - mesmo criterio do
        # filtro e dos cards (pedido explicito do usuario).
        fallback_ref = _fallback_preco_cheio_por_referencia(
            [{"referencia": referencia, "porCor": dados_cor}], precos,
            promocoes,
        ).get(referencia) or {}

        ctx_ref = _contexto_regra_referencia(
            _giro(sum(c["estoqueTotal"] for c in dados_cor), sum(c["vendaTotal"] for c in dados_cor)),
            [_meses_desde(primeiras_oportunidades.get(c["cor"]), hoje) for c in dados_cor],
            [(precos.get(c["cdProdutoPreco"]), promocoes.get(c["cdProdutoPreco"])) for c in dados_cor],
            fallback_ref,
        )
        itens_resposta = []
        for item in sorted(dados_cor, key=lambda i: i["cor"]):
            preco = precos.get(item["cdProdutoPreco"]) or {"precoFabrica": None, "precoAtacado": None, "precoVarejo": None}
            promo = promocoes.get(item["cdProdutoPreco"]) or {"fabrica": None, "atacado": None, "varejo": None}
            dt_primeira_oportunidade = primeiras_oportunidades.get(item["cor"])
            meses_oportunidade = None
            if dt_primeira_oportunidade:
                meses_oportunidade = (hoje.year - dt_primeira_oportunidade.year) * 12 + (hoje.month - dt_primeira_oportunidade.month)

            if not _cor_bate_filtros(
                item["giroTotal"], meses_oportunidade, preco, promo,
                giroMinimo, mesesFLMinimo, oportunidadeDesconto, item.get("familia"), tem_cor_sem_meses_fl,
                item.get("linha"), _parse_canais_desconto(canaisDesconto), fallback_ref,
                ctx_ref,
            ):
                continue

            itens_resposta.append({
                "referencia": referencia,
                "cor": item["cor"],
                "nome": item["cor"],
                "porLoja": item["porLoja"],
                "estoqueTotal": item["estoqueTotal"],
                "vendaTotal": item["vendaTotal"],
                "giroTotal": item["giroTotal"],
                "precoFabrica": preco["precoFabrica"],
                "precoAtacado": preco["precoAtacado"],
                "precoVarejo": preco["precoVarejo"],
                "promocoes": _promos_ativas_lista(promo),
                "temLeveDefeito": item["temLeveDefeito"],
                "cores": None,
                "origens": item.get("origens") or {},
                "dtPrimeiraOportunidade": dt_primeira_oportunidade.isoformat() if dt_primeira_oportunidade else None,
                "mesesOportunidade": meses_oportunidade,
                "familia": item.get("familia"),
                "linha": item.get("linha"),
                "temCorSemMesesFL": tem_cor_sem_meses_fl,
                "giroRegra": ctx_ref["giro"],
                "mesesRegra": ctx_ref["meses"],
                "temPromoRegra": ctx_ref["tem_promo"],
                "descontoAtualRegraAtacado": ctx_ref["desc_atacado"],
                "descontoAtualRegraVarejo": ctx_ref["desc_varejo"],
                "precoCheioFallbackAtacado": fallback_ref.get("atacado"),
                "precoCheioFallbackVarejo": fallback_ref.get("varejo"),
            })

        return {"itens": itens_resposta, "referencia": referencia, "mesReferencia": mes_ref}
    except HTTPException:
        raise
    except Exception as e:
        print(f"[ERROR] Erro ao buscar matriz de giro por cor: {e}")
        import traceback
        traceback.print_exc()
        raise HTTPException(status_code=500, detail=f"Erro ao buscar matriz de giro por cor: {str(e)}")


DIMENSOES_GIRO = {
    "grupo": "grupo",
    "linha": "linha",
    "familia": "familia",
    "colecao": "colecao",
    "status": "status",
}
@router.get("/api/giro/por-dimensao")
def giro_por_dimensao(
    dimensao: str = Query(..., description="grupo, linha, familia, colecao ou status"),
    mesReferencia: Optional[str] = Query(None, description="Mes de referencia YYYY-MM (default: mes atual)"),
    empresas: Optional[str] = Query(None, description="Lista de cd_empresa separados por virgula (default: todas)")
):
    """
    Giro (estoque somado / venda media somada de TODOS os produtos daquela
    categoria) agregado por uma dimensao do produto (grupo/linha/familia/
    colecao/status) em vez de por referencia individual - mesma ideia da
    matriz por referencia, so que a chave de agrupamento e o atributo do
    produto. Le direto do cache giro_produto_snapshot (rapido - so um
    GROUP BY em cima de dado ja calculado, sem custo extra).

    Mostra TODAS as categorias (sem cortar num top N + "OUTROS") - por
    pedido explicito do usuario (mesmo padrao ja usado no CMV por dimensao).
    """
    try:
        coluna = DIMENSOES_GIRO.get(dimensao)
        if not coluna:
            raise HTTPException(status_code=400, detail=f"Dimensao invalida: {dimensao}. Use uma de: {list(DIMENSOES_GIRO.keys())}")

        mes_ref = mesReferencia or _mes_atual()
        cd_empresas = _parse_empresas_giro(empresas)
        placeholders = ",".join(["%s"] * len(cd_empresas))

        rows = execute_query(f"""
            SELECT COALESCE(p.{coluna}, 'SEM CLASSIFICACAO') AS chave,
                SUM(g.estoque_atual) AS estoque, SUM(g.venda_media_3m) AS venda
            FROM giro_produto_snapshot g
            LEFT JOIN giro_prd_referencia p ON p.cd_produto = g.cd_produto
            WHERE g.mes_referencia = %s AND g.cd_empresa IN ({placeholders})
            GROUP BY 1
        """, (mes_ref, *cd_empresas)) or []

        itens = sorted(
            [
                {"chave": r["chave"], "estoqueTotal": float(r["estoque"] or 0), "vendaTotal": float(r["venda"] or 0)}
                for r in rows
                if (r["estoque"] or 0) > 0 or (r["venda"] or 0) > 0
            ],
            key=lambda i: i["estoqueTotal"],
            reverse=True,
        )

        for item in itens:
            item["giro"] = _giro(item["estoqueTotal"], item["vendaTotal"])

        return {"dimensao": dimensao, "itens": itens, "mesReferencia": mes_ref}
    except HTTPException:
        raise
    except Exception as e:
        print(f"[ERROR] Erro ao buscar giro por dimensao: {e}")
        import traceback
        traceback.print_exc()
        raise HTTPException(status_code=500, detail=f"Erro ao buscar giro por dimensao: {str(e)}")


@router.get("/api/giro/por-loja")
def giro_por_loja(
    mesReferencia: Optional[str] = Query(None, description="Mes de referencia YYYY-MM (default: mes atual)"),
    empresas: Optional[str] = Query(None, description="Lista de cd_empresa separados por virgula (default: todas)"),
    dimensaoFiltro: Optional[str] = Query(None, description="grupo, linha, familia, colecao ou status"),
    categoriaFiltro: Optional[str] = Query(None, description="Valor da categoria (ex: 'SUTIA') - exige dimensaoFiltro junto")
):
    """
    Giro por empresa (mesma ideia do /api/giro, so que agregado na hora a
    partir do snapshot por produto, com filtro OPCIONAL por dimensao do
    produto) - usado pro filtro cruzado do grafico "Giro por loja e
    fabrica": quando o usuario clica numa barra do grafico "por dimensao"
    (ex: SUTIA), esse endpoint recalcula o giro de CADA loja considerando
    so produtos daquela categoria, sem mexer nos cards consolidados/top
    produtos da tela (que continuam vindo do /api/giro normal, sem filtro).
    """
    try:
        mes_ref = mesReferencia or _mes_atual()
        cd_empresas = _parse_empresas_giro(empresas)
        placeholders = ",".join(["%s"] * len(cd_empresas))

        clausula_dimensao = ""
        params_dimensao: tuple = ()
        if dimensaoFiltro is not None:
            coluna = DIMENSOES_GIRO.get(dimensaoFiltro)
            if not coluna:
                raise HTTPException(status_code=400, detail=f"dimensaoFiltro invalida: {dimensaoFiltro}. Use uma de: {list(DIMENSOES_GIRO.keys())}")
            if categoriaFiltro is None:
                raise HTTPException(status_code=400, detail="categoriaFiltro e obrigatorio junto com dimensaoFiltro")
            clausula_dimensao = f" AND COALESCE(p.{coluna}, 'SEM CLASSIFICACAO') = %s"
            params_dimensao = (categoriaFiltro,)

        rows = execute_query(f"""
            SELECT g.cd_empresa, SUM(g.estoque_atual) AS estoque, SUM(g.venda_media_3m) AS venda
            FROM giro_produto_snapshot g
            LEFT JOIN giro_prd_referencia p ON p.cd_produto = g.cd_produto
            WHERE g.mes_referencia = %s AND g.cd_empresa IN ({placeholders}){clausula_dimensao}
            GROUP BY 1
        """, (mes_ref, *cd_empresas, *params_dimensao)) or []

        valores = {r["cd_empresa"]: (float(r["estoque"] or 0), float(r["venda"] or 0)) for r in rows}
        itens = []
        for cd_empresa in cd_empresas:
            estoque, venda = valores.get(cd_empresa, (0.0, 0.0))
            itens.append({
                "cdEmpresa": cd_empresa,
                "nome": _nome_empresa_cmv(cd_empresa),
                "tipo": "fabrica" if _eh_fabrica(cd_empresa) else "loja",
                "estoqueAtual": estoque,
                "vendaMedia3m": venda,
                "giro": _giro(estoque, venda),
            })

        return {"itens": itens, "mesReferencia": mes_ref}
    except HTTPException:
        raise
    except Exception as e:
        print(f"[ERROR] Erro ao buscar giro por loja: {e}")
        import traceback
        traceback.print_exc()
        raise HTTPException(status_code=500, detail=f"Erro ao buscar giro por loja: {str(e)}")


@router.get("/api/giro/venda-mensal-referencias")
def venda_mensal_referencias(
    referencias: str = Query(..., description="Referencias separadas por virgula"),
    empresas: Optional[str] = Query(None, description="Lista de cd_empresa separados por virgula (default: todas)"),
    mesReferencia: Optional[str] = Query(None, description="Mes de referencia YYYY-MM (default: mes atual)"),
    status: Optional[str] = Query(None, description="Filtro de status (mesmo da matriz) - so soma os SKUs que passam nesse filtro")
):
    """
    Venda vendida por referencia, por empresa e por mes, dos ultimos 6 meses
    fechados antes do mes de referencia - cobre qualquer janela usada no
    calculo do giro (padrao de 3 meses, ultimo mes fechado quando Mes FL=0,
    ou semestre de ate 6 meses quando Mes FL>0). So pra alimentar o detalhe
    "venda de cada mes" no tooltip do giro - pedido pontual, roda so pras
    referencias que estao na pagina atual (mesmo padrao ja usado pra
    preco/promo/Meses FL), nao pro catalogo inteiro.

    Recebe o MESMO filtro de status que a matriz esta usando - uma
    referencia pode ter cores com status diferentes (ex: 2 cores FL e o
    resto EM LINHA), e o giro mostrado na tela ja so soma os SKUs que
    passam nesse filtro (_obter_matriz_agregada usa a mesma clausula) - sem
    isso, o detalhe mes a mes somaria TODAS as cores, nao batendo com o
    numero filtrado que esta na tela (pedido explicito do usuario)."""
    try:
        lista_referencias = [r.strip() for r in referencias.split(",") if r.strip()]
        if not lista_referencias:
            return {}

        cd_empresas = _parse_empresas_giro(empresas)
        mes_ref = mesReferencia or _mes_atual()
        ano_ref, mes_ref_n = (int(p) for p in mes_ref.split("-"))
        status_filtro = [s.strip() for s in status.split(",") if s.strip()] if status else None

        ano_ini, mes_ini_n = _somar_meses(ano_ref, mes_ref_n, -6)
        data_inicio = date(ano_ini, mes_ini_n, 1).isoformat()
        ano_fim, mes_fim_n = _somar_meses(ano_ref, mes_ref_n, -1)
        ano_prox, mes_prox = _somar_meses(ano_fim, mes_fim_n, 1)
        data_fim = (date(ano_prox, mes_prox, 1) - timedelta(days=1)).isoformat()

        clausula_status, params_status = _clausula_status(status_filtro)
        placeholders_ref = ",".join(["%s"] * len(lista_referencias))
        rows = execute_query(f"""
            SELECT p.referencia, t.cd_empresa, TO_CHAR(t.dt_transacao, 'YYYY-MM') AS mes,
                SUM(
                    CASE
                        WHEN t.tp_modalidade::text IN ('4','8') AND t.tp_operacao::text = 'S' THEN i.qt_solicitada
                        WHEN t.tp_modalidade::text = '3' AND t.tp_operacao::text = 'E' THEN -i.qt_solicitada
                        ELSE 0
                    END
                ) AS qt_vendida
            FROM vr_tra_transacao t
            JOIN vr_tra_transitem i ON t.nr_transacao = i.nr_transacao AND t.cd_empresa = i.cd_empresa
            JOIN giro_prd_referencia p ON p.cd_produto = i.cd_produto
            WHERE t.tp_situacao = 4
              AND t.cd_empresa = ANY(%s)
              AND t.dt_transacao >= %s AND t.dt_transacao <= %s
              AND ((t.tp_modalidade::text IN ('4','8') AND t.tp_operacao::text = 'S') OR (t.tp_modalidade::text = '3' AND t.tp_operacao::text = 'E'))
              AND p.referencia IN ({placeholders_ref}){clausula_status}
            GROUP BY 1, 2, 3
        """, (cd_empresas, data_inicio, data_fim, *lista_referencias, *params_status)) or []

        resultado: dict = {}
        for r in rows:
            por_empresa = resultado.setdefault(r["referencia"], {})
            por_mes = por_empresa.setdefault(str(r["cd_empresa"]), {})
            por_mes[r["mes"]] = float(r["qt_vendida"] or 0)

        return resultado
    except HTTPException:
        raise
    except Exception as e:
        print(f"[ERROR] Erro ao buscar venda mensal por referencia: {e}")
        import traceback
        traceback.print_exc()
        raise HTTPException(status_code=500, detail=f"Erro ao buscar venda mensal por referencia: {str(e)}")


# ============================================================================
# SUGESTAO CAMPANHA - mesma regra ja implementada no frontend (app/giro/
# page.tsx: calcularPercentualCampanha/arredondarPrecoCampanha/
# calcularPrecoCampanha/temOportunidadeDesconto), replicada aqui em Python
# SO pro endpoint de totais (precisa rodar em cima do filtro INTEIRO, nao so
# da pagina carregada na tela - a tabela continua calculando isso no
# frontend, com os dados que ja tem da pagina).
# ============================================================================

# Familia OU linha com regra PROPRIA de campanha (pedido explicito do
# usuario) - substitui inteira a escada normal, nao se combina com ela.
FAMILIAS_REGRA_PROPRIA_CAMPANHA = {"KISS ME", "KISS ME PLUS"}
LINHAS_REGRA_PROPRIA_CAMPANHA = {"CONFORT", "FREE", "IDEAL", "BASIC UP", "BASICOS"}


def _usa_regra_propria_campanha(familia: Optional[str], linha: Optional[str]) -> bool:
    """Se a FAMILIA (KISS ME/KISS ME PLUS) OU a LINHA (Confort/Free/Ideal/
    Basic Up/Basicos) da referencia usa a regra propria de campanha
    (regras 7/8 - so 30% ou 0%, nunca a escada normal) - qualquer uma das
    duas classificacoes bate, ja entra na regra propria."""
    if familia and familia.strip().upper() in FAMILIAS_REGRA_PROPRIA_CAMPANHA:
        return True
    if linha and linha.strip().upper() in LINHAS_REGRA_PROPRIA_CAMPANHA:
        return True
    return False


# Numeracao das regras de campanha - MESMA do frontend (app/giro/page.tsx,
# identificarRegraCampanha) e do modal "Regras". Fonte da verdade da regra.
REGRA_GIRO_MENOR_4 = 1
REGRA_GIRO_4_A_6 = 2
REGRA_GIRO_MAIOR_6 = 3
REGRA_APOS_12_MESES = 4
REGRA_APOS_24_MESES = 5
REGRA_EXCECAO_30_FIXO = 6
REGRA_KISS_ME_30 = 7
REGRA_KISS_ME_0 = 8
REGRA_SEM_MESES_FL = 9
REGRA_SEM_GIRO = 10
REGRA_MINIMO_50_APOS_12M = 11

PERCENTUAL_POR_REGRA = {
    REGRA_GIRO_MENOR_4: 0, REGRA_GIRO_4_A_6: 30, REGRA_GIRO_MAIOR_6: 50, REGRA_APOS_12_MESES: 60,
    REGRA_APOS_24_MESES: 70, REGRA_EXCECAO_30_FIXO: 30, REGRA_KISS_ME_30: 30, REGRA_KISS_ME_0: 0,
    REGRA_SEM_MESES_FL: 0, REGRA_SEM_GIRO: 0, REGRA_MINIMO_50_APOS_12M: 50,
}

# Regras da "escadinha" por giro > 6 (3, 4 e 5): o percentual final deixa de
# ser fixo (50/60/70) e passa a depender do desconto que o canal JA tem
# (Promo Atac / Promo Var) - ver _percentual_campanha_canal.
REGRAS_ESCADA_GIRO_ALTO = (REGRA_GIRO_MAIOR_6, REGRA_APOS_12_MESES, REGRA_APOS_24_MESES)


def _identificar_regra_campanha(
    giro_total: Optional[float], meses_oportunidade: Optional[int], tem_promo_ativa: bool,
    familia: Optional[str] = None, tem_cor_sem_meses_fl: bool = False, linha: Optional[str] = None,
) -> int:
    if _SIMULAR_MESES_FL_13.get() and meses_oportunidade is not None and 9 <= meses_oportunidade <= 12:
        meses_oportunidade = 13
    # Regra de referencia MISTA, valida pra TODAS as familias/linhas (pedido
    # explicito do usuario): vale quando a referencia e
    # MISTA (tem_cor_sem_meses_fl=True, ou seja, tem pelo menos uma cor
    # ainda em linha / sem Meses FL convivendo com cores que ja viraram
    # oportunidade): 30% so quando Meses FL > 18 E giro > 6 - fora isso,
    # 0% (nao cai na escada normal abaixo, nem na excecao do giro>=6 com
    # Meses FL>0). Se a referencia INTEIRA ja virou oportunidade (toda cor
    # com Meses FL), nao e mais "mista" - usa a escada normal, mesmo
    # batendo a familia/linha (pedido explicito do usuario).
    if tem_cor_sem_meses_fl:
        if giro_total is not None and giro_total > 6 and meses_oportunidade is not None and meses_oportunidade > 18:
            return REGRA_KISS_ME_30
        return REGRA_KISS_ME_0

    # Referencia NAO mista com mais de 12 meses como FL: minimo de 50% de
    # desconto, independente do giro (pedido explicito do usuario). Giro > 6
    # com promocao ativa segue as regras 4/5 (60/70%, e a escadinha nunca
    # devolve menos de 50% nelas); todo o resto vira 50% fixo.
    if meses_oportunidade is not None and meses_oportunidade >= 12:
        if giro_total is None or giro_total <= 6 or not tem_promo_ativa:
            return REGRA_MINIMO_50_APOS_12M

    if giro_total is None:
        return REGRA_SEM_GIRO
    if meses_oportunidade is None or meses_oportunidade < 0:
        return REGRA_SEM_MESES_FL
    if giro_total >= 6 and meses_oportunidade > 0 and not tem_promo_ativa:
        return REGRA_EXCECAO_30_FIXO
    if giro_total > 6 and meses_oportunidade >= 24:
        return REGRA_APOS_24_MESES
    if giro_total > 6 and meses_oportunidade >= 12:
        return REGRA_APOS_12_MESES
    if giro_total > 6:
        return REGRA_GIRO_MAIOR_6
    if giro_total >= 4:
        return REGRA_GIRO_4_A_6
    return REGRA_GIRO_MENOR_4


def _calcular_percentual_campanha(
    giro_total: Optional[float], meses_oportunidade: Optional[int], tem_promo_ativa: bool,
    familia: Optional[str] = None, tem_cor_sem_meses_fl: bool = False, linha: Optional[str] = None,
) -> float:
    """Percentual BASE da regra (50/60/70 nas regras 3/4/5). O percentual
    efetivo por canal, nessas 3 regras, vem de _percentual_campanha_canal."""
    return PERCENTUAL_POR_REGRA[
        _identificar_regra_campanha(giro_total, meses_oportunidade, tem_promo_ativa, familia, tem_cor_sem_meses_fl, linha)
    ]


def _desconto_atual_canal(preco_cadastro: Optional[float], promo_canal: Optional[dict], fallback: Optional[float] = None) -> float:
    """Desconto (%) que o canal JA pratica = o mesmo percentual mostrado nas
    colunas Promo Atac/Promo Var (preco cheio -> preco promocional). Sem
    promocao ativa (ou sem preco cheio pra comparar) = 0%."""
    if not promo_canal or promo_canal.get("precoPromo") is None:
        return 0.0
    cheio = _preco_cheio_canal(preco_cadastro, promo_canal, fallback)
    if cheio is None:
        return 0.0
    return max(0.0, (cheio - promo_canal["precoPromo"]) / cheio * 100)


# Checkbox "manter desconto alto" (so varejo): referencia NAO mista, apos 12 meses como FL
# (regras 4/5/11) e com desconto atual de varejo >= 50% mantem o desconto que ja tem em
# vez de cair pra escadinha (60/50%). Setada no inicio de cada endpoint da tela.
import contextvars
_MANTER_DESCONTO_ALTO_VAREJO: contextvars.ContextVar = contextvars.ContextVar("manter_desconto_alto_varejo", default=False)
_MANTER_DESCONTO_ALTO_ATACADO: contextvars.ContextVar = contextvars.ContextVar("manter_desconto_alto_atacado", default=False)
_REGRAS_APOS_12_MESES = (4, 5, 11)
# Checkbox "Meses FL 9 a 12 = 13": simulacao que antecipa a regra de 12 meses. Setada no inicio de cada endpoint da tela.
_SIMULAR_MESES_FL_13: contextvars.ContextVar = contextvars.ContextVar("simular_meses_fl_13", default=False)
# Filtro de colecao da tela: age como o de status, em nivel de SKU (so os SKUs da colecao entram na conta
# de estoque, giro, Meses FL, cores e precos). Setada no inicio de cada endpoint que recebe "colecao".
_COLECAO_SKU: contextvars.ContextVar = contextvars.ContextVar("colecao_sku", default=())


def _percentual_campanha_varejo(regra, preco_cadastro, promo_canal, fallback=None, desconto_referencia=None) -> float:
    pct = _percentual_campanha_canal(regra, preco_cadastro, promo_canal, fallback, desconto_referencia)
    if (_MANTER_DESCONTO_ALTO_VAREJO.get() and desconto_referencia is not None
            and regra in _REGRAS_APOS_12_MESES and desconto_referencia >= 50 and pct < desconto_referencia):
        return round(desconto_referencia, 2)
    return pct


def _percentual_campanha_atacado(regra, preco_cadastro, promo_canal, fallback=None, desconto_referencia=None) -> float:
    pct = _percentual_campanha_canal(regra, preco_cadastro, promo_canal, fallback, desconto_referencia)
    if (_MANTER_DESCONTO_ALTO_ATACADO.get() and desconto_referencia is not None
            and regra in _REGRAS_APOS_12_MESES and desconto_referencia >= 50 and pct < desconto_referencia):
        return round(desconto_referencia, 2)
    return pct


def _percentual_campanha_canal(
    regra: int, preco_cadastro: Optional[float], promo_canal: Optional[dict], fallback: Optional[float] = None,
    desconto_referencia: Optional[float] = None,
) -> float:
    """Percentual de campanha de UM canal (atacado ou varejo).

    Regras 3/4/5 (giro > 6, escadinha por Meses FL): olha o desconto atual
    do canal (pedido explicito do usuario):
      0% a 10,99%  -> 30%
      11% a 30%    -> 50%
      fora dessas faixas (acima de 30%) -> segue a escadinha normal
                      (50/60/70% da propria regra 3/4/5)
    Todas as outras regras (1, 2, 6, 7, 8, 9, 10) seguem o percentual fixo
    da propria regra."""
    if regra in REGRAS_ESCADA_GIRO_ALTO:
        # desconto_referencia: referencia NAO mista - um desconto atual so pra
        # referencia inteira (o maior entre as cores), pra todas as cores
        # terem o mesmo percentual.
        atual = round(
            desconto_referencia if desconto_referencia is not None else _desconto_atual_canal(preco_cadastro, promo_canal, fallback), 2
        )
        # Regras 4/5 (mais de 12 meses como FL): minimo de 50%, nunca 30%.
        if atual <= 10.99 and regra == REGRA_GIRO_MAIOR_6:
            return 30
        if atual <= 30:
            return 50
    return PERCENTUAL_POR_REGRA[regra]


def _arredondar_preco_campanha(preco: float) -> float:
    if preco < 3.01:
        return preco
    faixa = math.floor((preco - 3.01) / 10)
    return faixa * 10 + 9.9


def _calcular_preco_campanha(preco_base: Optional[float], percentual: float) -> Optional[float]:
    if preco_base is None or percentual <= 0:
        return None
    preco_com_desconto = preco_base * (1 - percentual / 100)
    return _arredondar_preco_campanha(preco_com_desconto)


def _variacao_percentual(preco_base: Optional[float], preco: Optional[float]) -> Optional[float]:
    if preco_base is None or preco is None or preco_base == 0:
        return None
    return ((preco - preco_base) / preco_base) * 100


def _preco_cheio_canal(preco_cadastro: Optional[float], promo_canal: Optional[dict], fallback: Optional[float] = None) -> Optional[float]:
    """Preco cheio que serve de base pra campanha num canal: o preco de
    cadastro, se for > 0; senao o "preco anterior" gravado na promocao ativa
    daquele canal (o preco de antes da promo), se for > 0; senao nenhum.
    Preco cheio zerado no cadastro gerava campanha de R$ 0,00 e um "ganho"
    falso contra a promocao atual (ex: ref 601037, atacado R$ 0,00 com promo
    R$ 11,90 entrava no filtro "pode ganhar desconto" sem ganho nenhum)."""
    if preco_cadastro is not None and preco_cadastro > 0:
        return preco_cadastro
    anterior = (promo_canal or {}).get("precoAnterior")
    if anterior is not None and anterior > 0:
        return anterior
    # Sem preco cheio proprio (cadastro zerado e sem "preco anterior"): usa o
    # MAIOR preco do canal entre as outras cores da mesma referencia (pedido
    # explicito do usuario) - ver _fallback_preco_cheio_por_referencia.
    if fallback is not None and fallback > 0:
        return fallback
    return None


def _ganho_desconto_canal(preco_cheio: Optional[float], promo_canal: Optional[dict], percentual: float, fallback: Optional[float] = None) -> float:
    """Quanto, em R$ por peca, o preco sugerido melhora o que o canal
    (atacado OU varejo) pratica hoje. Zero = nao ha ganho nenhum.

    Compara PRECO JA ARREDONDADO, nao percentual: a regra de
    arredondamento (faixas de R$ 10 terminando em 9,90) pode empurrar o
    preco sugerido PRA CIMA e deixa-lo igual ou pior que a promocao atual.
    Ex: R$ 30,90 com 50% = R$ 15,45, que arredonda pra R$ 19,90 - se a
    promo de hoje ja esta em R$ 15,90, nao ha ganho, mesmo o percentual
    sugerido (50%) sendo maior que o praticado (48,5%). Essa e exatamente
    a conta que os cards usam pro valor do desconto, entao filtro e valor
    nunca discordam (pedido explicito do usuario)."""
    preco_cheio = _preco_cheio_canal(preco_cheio, promo_canal, fallback)
    if preco_cheio is None:
        return 0.0
    preco_campanha = _calcular_preco_campanha(preco_cheio, percentual)
    if preco_campanha is None:
        return 0.0
    base = promo_canal["precoPromo"] if promo_canal else preco_cheio
    if base is None:
        return 0.0
    return max(0.0, base - preco_campanha)


def _acrescimo_canal(preco_cheio: Optional[float], promo_canal: Optional[dict], percentual: float, fallback: Optional[float] = None) -> float:
    """O oposto de _ganho_desconto_canal: quanto, em R$ por peca, o preco
    sugerido PIORA (aumenta) o que o canal pratica hoje. So acontece quando
    ja existe promocao ativa MAIS AGRESSIVA que a sugestao da campanha (sem
    promo ativa, a base e o preco cheio, que a campanha so pode reduzir -
    nunca aumentar). Zero = nao ha acrescimo nenhum (campanha mantem ou
    melhora o preco atual).

    Quando a campanha nao sugere NENHUM desconto (percentual <= 0 - ex: a
    cor nao bate mais na regra, ou caiu na regra das familias KISS ME/KISS
    ME PLUS que da 0%), a promocao atual seria removida por completo - o
    preco volta pro CHEIO, nao pra um "preco de campanha" (que nem existe
    nesse caso). Usar preco_cheio como referencia aqui, em vez de sair
    cedo com 0, e o que faz esse card capturar o caso real: cor que esta
    com desconto hoje mas deixaria de ter desconto nenhum (pedido
    explicito do usuario - esse caso estava saindo do card antes)."""
    preco_cheio = _preco_cheio_canal(preco_cheio, promo_canal, fallback)
    if preco_cheio is None or not promo_canal:
        return 0.0
    base = promo_canal["precoPromo"]
    if base is None:
        return 0.0
    preco_resultante = _calcular_preco_campanha(preco_cheio, percentual) if percentual > 0 else preco_cheio
    return max(0.0, preco_resultante - base)


CANAIS_DESCONTO = ("atacado", "varejo")


def _parse_canais_desconto(canais: Optional[str]) -> tuple:
    """Canais dos flags "pode ganhar desconto no Atacado/Varejo" da tela -
    sem parametro (ou invalido) = os dois, comportamento de antes."""
    if not canais:
        return CANAIS_DESCONTO
    escolhidos = tuple(c for c in CANAIS_DESCONTO if c in {v.strip().lower() for v in canais.split(",")})
    return escolhidos or CANAIS_DESCONTO


def _contexto_regra_referencia(giro_referencia, meses_cores: list, cores_preco_promo: list, fallback: Optional[dict] = None) -> dict:
    """O que decide a regra de uma referencia NAO mista (todas as cores ja com
    Meses FL), igual pra todas as cores (pedido explicito do usuario):
      - giro da referencia inteira;
      - MENOR Meses FL entre as cores;
      - tem_promo: alguma cor da referencia com promocao Atacado/Varejo ativa
        (regra 6);
      - desconto atual por canal = o MAIOR entre as cores (regras 3/4/5).
    cores_preco_promo: [(preco, promo)] de cada cor. Na referencia mista
    continua valendo o giro/Meses FL de cada cor (regras 7/8)."""
    fb = fallback or {}
    validos = [m for m in meses_cores if m is not None]
    return {
        "giro": giro_referencia,
        "meses": min(validos) if validos else None,
        "tem_promo": any(bool((promo or {}).get("atacado") or (promo or {}).get("varejo")) for _, promo in cores_preco_promo),
        "desc_atacado": max(
            (_desconto_atual_canal((preco or {}).get("precoAtacado"), (promo or {}).get("atacado"), fb.get("atacado")) for preco, promo in cores_preco_promo),
            default=0.0,
        ),
        "desc_varejo": max(
            (_desconto_atual_canal((preco or {}).get("precoVarejo"), (promo or {}).get("varejo"), fb.get("varejo")) for preco, promo in cores_preco_promo),
            default=0.0,
        ),
    }


def _ctx_referencia_do_item(item: dict, primeiras_por_cor: dict, hoje, precos_cor: dict, promocoes_cor: dict, fallback: Optional[dict]) -> dict:
    return _contexto_regra_referencia(
        item["giroTotal"],
        [_meses_desde(primeiras_por_cor.get((item["referencia"], c["cor"])), hoje) for c in item["porCor"]],
        [(precos_cor.get(c["cdProdutoPreco"]), promocoes_cor.get(c["cdProdutoPreco"])) for c in item["porCor"]],
        fallback,
    )


def _tem_oportunidade_desconto(
    giro_total, meses_oportunidade, promo: dict, preco_atacado, preco_varejo,
    familia: Optional[str] = None, tem_cor_sem_meses_fl: bool = False, linha: Optional[str] = None,
    canais: tuple = CANAIS_DESCONTO, fallback: Optional[dict] = None, ctx_referencia: Optional[dict] = None,
) -> bool:
    fb = fallback or {}
    tem_promo = bool(promo.get("atacado") or promo.get("varejo"))
    desc_ref_atacado = desc_ref_varejo = None
    if ctx_referencia is not None and not tem_cor_sem_meses_fl:
        giro_total, meses_oportunidade, tem_promo = ctx_referencia["giro"], ctx_referencia["meses"], ctx_referencia["tem_promo"]
        desc_ref_atacado, desc_ref_varejo = ctx_referencia["desc_atacado"], ctx_referencia["desc_varejo"]
    regra = _identificar_regra_campanha(giro_total, meses_oportunidade, tem_promo, familia, tem_cor_sem_meses_fl, linha)
    # Percentual por canal (nas regras 3/4/5 depende do desconto atual de cada canal).
    pct_atacado = _percentual_campanha_atacado(regra, preco_atacado, promo.get("atacado"), fb.get("atacado"), desc_ref_atacado)
    pct_varejo = _percentual_campanha_varejo(regra, preco_varejo, promo.get("varejo"), fb.get("varejo"), desc_ref_varejo)
    if pct_atacado <= 0 and pct_varejo <= 0:
        return False
    # Atacado e Varejo avaliados SEPARADAMENTE: basta um dos dois ter ganho
    # real. Antes usava o MAIOR desconto entre os dois canais como
    # referencia unica, o que barrava o canal sem promocao quando o outro
    # ja estava com desconto alto (ex: varejo ja com 50%, atacado sem promo
    # nenhuma, e a referencia inteira ficava de fora).
    # Com os flags separados da tela, so os canais marcados contam.
    return (
        ("atacado" in canais and _ganho_desconto_canal(preco_atacado, promo.get("atacado"), pct_atacado, fb.get("atacado")) > 0)
        or ("varejo" in canais and _ganho_desconto_canal(preco_varejo, promo.get("varejo"), pct_varejo, fb.get("varejo")) > 0)
    )


def _cor_bate_filtros(
    giro_cor: Optional[float], meses_cor: Optional[int], preco_cor: dict, promo_cor: dict,
    giro_minimo: Optional[float] = None, meses_fl_minimo: Optional[int] = None,
    oportunidade_desconto: bool = False, familia: Optional[str] = None, tem_cor_sem_meses_fl: bool = False,
    linha: Optional[str] = None, canais: tuple = CANAIS_DESCONTO, fallback: Optional[dict] = None,
    ctx_referencia: Optional[dict] = None,
) -> bool:
    """Se UMA cor, sozinha, bate em TODOS os filtros ativos da tela ao mesmo
    tempo. O "ao mesmo tempo" e o ponto: avaliar cada filtro de forma
    independente (maior giro entre as cores x maior Meses FL entre as cores)
    deixava passar referencia onde o giro vem de uma cor e o Meses FL de
    outra - ex: ACQUA com 19 meses FL mas sem venda nenhuma, e DUSK com giro
    17 mas so 7 meses FL: nenhuma das duas atende "giro > 2 E Meses FL > 18",
    mas a referencia passava (pedido explicito do usuario: filtro por ref
    COR, nao por referencia)."""
    if giro_minimo is not None and not (giro_cor is not None and giro_cor > giro_minimo):
        return False
    if meses_fl_minimo is not None and not (meses_cor is not None and meses_cor > meses_fl_minimo):
        return False
    if oportunidade_desconto and not _tem_oportunidade_desconto(
        giro_cor, meses_cor, promo_cor, preco_cor.get("precoAtacado"), preco_cor.get("precoVarejo"), familia, tem_cor_sem_meses_fl, linha,
        canais, fallback, ctx_referencia,
    ):
        return False
    return True


def _referencia_tem_cor_sem_meses_fl(item: dict, primeiras_por_cor: dict) -> bool:
    """Pelo menos uma cor da referencia SEM Meses FL (ainda em linha, nunca
    virou oportunidade) - usado na regra especial KISS ME/KISS ME PLUS: so
    se aplica quando a referencia e MISTA (tem cor parada convivendo com
    cor ainda em linha). Se a referencia INTEIRA ja virou oportunidade
    (toda cor tem Meses FL), devolve False - nesse caso usa a escada normal
    mesmo sendo KISS ME (pedido explicito do usuario).

    CUIDADO: so da o resultado certo quando item["porCor"]/primeiras_por_
    cor vieram de uma consulta SEM filtro de status - se a tela tiver um
    filtro de status ativo (ex: so "OPORTUNIDADE..."), a query de origem
    ja exclui as cores em linha ANTES de chegar aqui, entao essa funcao
    nunca as veria e sempre devolveria False (referencia "nao mista") por
    engano. Ver _mista_por_referencia, que corrige isso reconsultando sem
    o filtro de status quando necessario - usar essa em vez de chamar esta
    funcao direto sempre que houver filtro de status na tela."""
    return any(
        primeiras_por_cor.get((item["referencia"], cor_item["cor"])) is None
        for cor_item in item["porCor"]
    )


STATUS_REFERENCIA_MISTA = ("EM LINHA", "EM LINHA NAO COMPRAR MP", "EM LINHA NAO PRODUZ", "NOVA COLECAO")


def _referencias_mistas(referencias: list, mes_referencia: str, cd_empresas: list) -> set:
    """De uma lista de referencias, quais sao MISTAS: tem pelo menos um
    produto com status EM LINHA / EM LINHA NAO COMPRAR MP / EM LINHA NAO
    PRODUZ / NOVA COLECAO (STATUS_REFERENCIA_MISTA) JUNTO com produto em
    OPORTUNIDADE, ambos com estoque ou venda nas lojas/mes filtrados (pedido
    explicito do usuario - outros status, como LEVE DEFEITO, nao contam).
    SEMPRE ignora qualquer
    filtro de status da tela: o contexto da decisao e a referencia INTEIRA,
    nao o que o filtro de status esta escondendo agora."""
    if not referencias:
        return set()
    return _todas_referencias_mistas(mes_referencia, tuple(sorted(cd_empresas))) & set(referencias)


_cache_referencias_mistas: dict = {}


def _todas_referencias_mistas(mes_referencia: str, cd_empresas: tuple) -> set:
    """Todas as referencias mistas do mes/lojas - uma consulta so, cacheada e
    com trava (nao roda em paralelo, nao segura varias conexoes do pool)."""
    chave = (mes_referencia, cd_empresas)
    if chave in _cache_referencias_mistas:
        return _cache_referencias_mistas[chave]
    with _trava_da_chave(("mistas", chave)):
        if chave in _cache_referencias_mistas:
            return _cache_referencias_mistas[chave]
        placeholders_emp = ",".join(["%s"] * len(cd_empresas))
        # MISTA = pelo menos uma cor INTEIRA em FL (todos os SKUs ativos da cor em
        # oportunidade) e pelo menos uma cor que NAO e FL inteira (tem SKU em
        # linha) - cor com so alguns tamanhos em FL conta como cor em linha.
        rows = execute_query(f"""
            SELECT referencia FROM (
                SELECT p.referencia, p.ds_cor, bool_and(p.status ILIKE 'OPORTUNIDADE%%') AS toda_fl
                FROM giro_prd_referencia p
                JOIN giro_produto_snapshot g ON g.cd_produto = p.cd_produto
                WHERE (p.status = ANY(%s) OR p.status ILIKE 'OPORTUNIDADE%%')
                  AND g.mes_referencia = %s AND g.cd_empresa IN ({placeholders_emp})
                  AND (g.estoque_atual > 0 OR g.venda_media_3m > 0)
                GROUP BY p.referencia, p.ds_cor
            ) c
            GROUP BY referencia
            HAVING bool_or(toda_fl) AND bool_or(NOT toda_fl)
        """, (list(STATUS_REFERENCIA_MISTA), mes_referencia, *cd_empresas)) or []
        _cache_referencias_mistas[chave] = {r["referencia"] for r in rows}
        return _cache_referencias_mistas[chave]


def _mista_por_referencia(
    dados: list, primeiras_por_cor: dict, mes_referencia: str, cd_empresas: list, status_filtro: Optional[list],
) -> dict:
    """{referencia: bool} se e mista (ver _referencias_mistas) - sempre pelo
    status dos produtos da referencia inteira, com ou sem filtro de status
    na tela."""
    mistas = _referencias_mistas([item["referencia"] for item in dados], mes_referencia, cd_empresas)
    return {item["referencia"]: item["referencia"] in mistas for item in dados}


def _fallback_preco_cheio_por_referencia(itens: list, precos_cor: dict, promocoes_cor: dict) -> dict:
    """{referencia: {"atacado": maior preco, "varejo": maior preco}} - preco
    cheio de reserva, pras cores que ficaram SEM preco cheio num canal
    (cadastro zerado e sem "preco anterior" de promocao): usa o MAIOR preco
    daquele canal entre as outras cores da MESMA referencia (pedido
    explicito do usuario). So busca o preco de todas as cores das
    referencias que realmente tem alguma cor sem preco cheio (o resto da
    base nao precisa - e o preco fica em cache por cd_produto)."""
    precisam = {}
    for item in itens:
        for cor_item in item.get("porCor") or []:
            preco = precos_cor.get(cor_item["cdProdutoPreco"])
            if preco is None:
                continue
            promo = promocoes_cor.get(cor_item["cdProdutoPreco"]) or {}
            if (
                _preco_cheio_canal(preco.get("precoAtacado"), promo.get("atacado")) is None
                or _preco_cheio_canal(preco.get("precoVarejo"), promo.get("varejo")) is None
            ):
                precisam[item["referencia"]] = item
                break
    if not precisam:
        return {}
    todos = _obter_precos_produtos([c["cdProdutoPreco"] for it in precisam.values() for c in it["porCor"]])
    resultado = {}
    for ref, it in precisam.items():
        precos = [todos.get(c["cdProdutoPreco"]) for c in it["porCor"]]
        maior_atac = max([(p or {}).get("precoAtacado") or 0 for p in precos], default=0)
        maior_var = max([(p or {}).get("precoVarejo") or 0 for p in precos], default=0)
        resultado[ref] = {"atacado": maior_atac or None, "varejo": maior_var or None}
    return resultado


def _meses_desde(dt, hoje) -> Optional[int]:
    if not dt:
        return None
    return (hoje.year - dt.year) * 12 + (hoje.month - dt.month)


def _cores_no_filtro(
    item: dict, precos_cor: dict, promocoes_cor: dict, primeiras_por_cor: dict, hoje,
    giro_minimo: Optional[float] = None, meses_fl_minimo: Optional[int] = None,
    oportunidade_desconto: bool = False, tem_cor_sem_meses_fl: Optional[bool] = None,
    canais: tuple = CANAIS_DESCONTO, fallback: Optional[dict] = None,
) -> list:
    """Cores da referencia que batem em todos os filtros ativos. Lista vazia
    = a referencia inteira fica de fora. Sem nenhum filtro ativo, devolve
    todas as cores (comportamento normal da tela sem filtro).

    tem_cor_sem_meses_fl: se nao informado, calcula na hora (so correto
    quando NAO ha filtro de status ativo - ver _mista_por_referencia pro
    caso com filtro de status, que precisa reconsultar sem ele)."""
    familia = (item.get("categorias") or {}).get("familia")
    linha = (item.get("categorias") or {}).get("linha")
    if tem_cor_sem_meses_fl is None:
        tem_cor_sem_meses_fl = _referencia_tem_cor_sem_meses_fl(item, primeiras_por_cor)
    cores_ok = []
    ctx_referencia = _ctx_referencia_do_item(item, primeiras_por_cor, hoje, precos_cor, promocoes_cor, fallback)
    for cor_item in item["porCor"]:
        preco_cor = precos_cor.get(cor_item["cdProdutoPreco"]) or {"precoAtacado": None, "precoVarejo": None}
        promo_cor = promocoes_cor.get(cor_item["cdProdutoPreco"]) or {"fabrica": None, "atacado": None, "varejo": None}
        dt_primeira_cor = primeiras_por_cor.get((item["referencia"], cor_item["cor"]))
        meses_cor = None
        if dt_primeira_cor:
            meses_cor = (hoje.year - dt_primeira_cor.year) * 12 + (hoje.month - dt_primeira_cor.month)
        if _cor_bate_filtros(
            cor_item["giroTotal"], meses_cor, preco_cor, promo_cor,
            giro_minimo, meses_fl_minimo, oportunidade_desconto, familia, tem_cor_sem_meses_fl, linha, canais, fallback,
            ctx_referencia,
        ):
            cores_ok.append(cor_item)
    return cores_ok


@router.get("/api/giro/totais-desconto")
def totais_desconto_giro(
    mesReferencia: Optional[str] = Query(None, description="Mes de referencia YYYY-MM (default: mes atual)"),
    empresas: Optional[str] = Query(None, description="Lista de cd_empresa separados por virgula (default: todas)"),
    giroMinimo: Optional[float] = Query(None, description="Mesmo filtro 'Giro maior que' da tabela"),
    status: Optional[str] = Query(None, description="Mesmo filtro de status da tabela"),
    dimensaoFiltro: Optional[str] = Query(None, description="grupo, linha, familia, colecao ou status"),
    categoriaFiltro: Optional[str] = Query(None, description="Valor da categoria - exige dimensaoFiltro junto"),
    oportunidadeDesconto: bool = Query(False, description="Quando true, so soma quem bate na regra 'pode ganhar ou aumentar desconto' (mesmo checkbox da tela)"),
    canaisDesconto: Optional[str] = Query(None, description="Canais dos flags de oportunidade: atacado, varejo ou atacado,varejo (default: os dois)"),
    linha: Optional[str] = Query(None, description="Mesmo filtro de linha da tabela"),
    familia: Optional[str] = Query(None, description="Mesmo filtro de familia da tabela"),
    grupo: Optional[str] = Query(None, description="Mesmo filtro de grupo da tabela"),
    tipoReferencia: Optional[str] = Query(None, description="Mesmo filtro mistas/naoMistas da tabela"),
    colecao: Optional[str] = Query(None, description="Mesmo filtro de colecao da tabela"),
    referenciaBusca: Optional[str] = Query(None, description="Mesma busca por referencia da tabela"),
    mesesFLMinimo: Optional[int] = Query(None, description="Mesmo filtro 'Meses FL maior que' da tabela"),
    manterDescontoAlto: bool = Query(False, description="Varejo: referencias nao mistas, apos 12 meses como FL, com desconto atual >= 50% mantem o desconto que ja tem"),
    manterDescontoAltoAtacado: bool = Query(False, description="Atacado: referencias nao mistas, apos 12 meses como FL, com desconto atual >= 50% mantem o desconto que ja tem"),
    simularMesesFL13: bool = Query(False, description="Simulacao: referencias com Meses FL de 9 a 12 entram na regra como se tivessem 13 meses"),
    detalheLoja: Optional[int] = Query(None, description="Com detalheFaixa: devolve tambem as referencias/cores que formam a quantidade dessa loja nessa faixa (tabela por loja)"),
    detalheFaixa: Optional[int] = Query(None, description="Faixa de campanha (0 = sem promocao, 10, 20 ... 100) do detalhe pedido"),
):
    """
    Totais pros 2 cards acima da tabela "Giro por referencia e loja"
    (Estoque total e Valor do desconto sugerido Atacado/Varejo) - em cima do
    FILTRO INTEIRO (todas as paginas), nao so da pagina carregada. Busca
    preco/promo de TODAS as referencias que batem no filtro (nao so as da
    pagina atual) - mais pesado que o resto da tela por isso, entao e um
    endpoint proprio, chamado so quando a tela realmente precisa atualizar
    os cards (filtro mudou), nao em todo clique de pagina/ordenacao.
    """
    try:
        _MANTER_DESCONTO_ALTO_VAREJO.set(manterDescontoAlto)
        _MANTER_DESCONTO_ALTO_ATACADO.set(manterDescontoAltoAtacado)
        _SIMULAR_MESES_FL_13.set(simularMesesFL13)
        mes_ref = mesReferencia or _mes_atual()
        cd_empresas = _parse_empresas_giro(empresas)
        status_filtro = [s.strip() for s in status.split(",") if s.strip()] if status else None
        _COLECAO_SKU.set(tuple(v.strip() for v in colecao.split(',') if v.strip()) if colecao else ())
        dados_completos = _obter_matriz_agregada(mes_ref, cd_empresas, status_filtro)

        DIMENSOES_FILTRAVEIS = {"grupo", "linha", "familia", "colecao", "status"}
        if dimensaoFiltro is not None:
            if dimensaoFiltro not in DIMENSOES_FILTRAVEIS:
                raise HTTPException(status_code=400, detail=f"dimensaoFiltro invalida: {dimensaoFiltro}. Use uma de: {sorted(DIMENSOES_FILTRAVEIS)}")
            if categoriaFiltro is None:
                raise HTTPException(status_code=400, detail="categoriaFiltro e obrigatorio junto com dimensaoFiltro")
            dados_completos = [i for i in dados_completos if i["categorias"].get(dimensaoFiltro) == categoriaFiltro]

        linha_filtro = [v.strip() for v in linha.split(",") if v.strip()] if linha else None
        familia_filtro = [v.strip() for v in familia.split(",") if v.strip()] if familia else None
        grupo_filtro = [v.strip() for v in grupo.split(",") if v.strip()] if grupo else None
        colecao_filtro = [v.strip() for v in colecao.split(",") if v.strip()] if colecao else None
        dados_completos = _aplicar_filtros_categoria(
            dados_completos, linha_filtro, familia_filtro, grupo_filtro, None, referenciaBusca
        )
        dados_completos = _filtrar_tipo_referencia(dados_completos, tipoReferencia, mes_ref, cd_empresas)

        total_estoque = 0.0
        total_estoque_atacado = 0.0
        total_estoque_varejo = 0.0
        total_desconto_atacado = 0.0
        total_desconto_varejo = 0.0
        # Mesmo desconto sugerido, separado entre referencias mistas e nao mistas.
        desconto_por_grupo = {
            "mistas": {"atacado": 0.0, "varejo": 0.0, "estoqueAtacado": 0.0, "estoqueVarejo": 0.0},
            "naoMistas": {"atacado": 0.0, "varejo": 0.0, "estoqueAtacado": 0.0, "estoqueVarejo": 0.0},
        }
        total_acrescimo_atacado = 0.0
        total_acrescimo_varejo = 0.0
        # Pecas em estoque cujo percentual de campanha (colunas Camp Atac /
        # Camp Var da tabela) e maior que zero - Maraponga pro atacado, o
        # resto das lojas pro varejo (mesma separacao do estoque acima).
        estoque_com_campanha_atacado = 0.0
        estoque_com_campanha_varejo = 0.0
        # Valor do desconto APLICADO pela campanha (R$) nas pecas com Camp > 0%: estoque x (preco
        # cheio - preco de campanha ja arredondado) - desconto total contra o preco cheio (nao o
        # ganho sobre a promocao atual, que e o card "Valor do desconto sugerido"). "base" = o mesmo
        # estoque a preco cheio, pra mostrar o % do valor.
        desconto_aplicado = {"atacado": 0.0, "varejo": 0.0}
        base_cheio_campanha = {"atacado": 0.0, "varejo": 0.0}
        # Estoque do VAREJO por faixa de promocao (arredondada pra dezena): "atual" =
        # desconto que a cor ja tem ativo; "novo" = percentual sugerido pela campanha.
        faixas_varejo = {"atual": {}, "novo": {}}
        faixas_atacado = {"atual": {}, "novo": {}}
        # Mesmo "novo" (campanha) POR LOJA: {cd_empresa: {faixa: estoque}}. Maraponga usa a
        # campanha do Atacado (so vende atacado); as demais, a do Varejo. Fabrica fica de fora.
        faixas_por_loja = {}
        # Estoque por loja em cada FAIXA DE PRECO da promocao ATUAL (mesmas faixas do arredondamento
        # da campanha: 9,90 / 19,90 / 29,90...). Maraponga olha a promo do atacado; as demais, a do
        # varejo. "0" = sem promocao ativa. {cd_empresa: {"19.90": estoque}}
        faixas_preco_por_loja = {}
        # Mesma coisa separada por GRUPO (classificacao "grupo" do filtro): {grupo: {cd_empresa: {faixa: estoque}}}
        faixas_preco_por_grupo = {}
        # Referencias/cores ja "enviadas para 70%" (marcadas no modal): na tabela por loja a quantidade delas
        # passa pra faixa de 70%. Chave = (referencia, cor, canal); o desconto vale pra rede toda do canal.
        try:
            marcadas_70 = {(r["referencia"], r["cor"] or "", r["canal"]) for r in (execute_query("SELECT referencia, cor, canal FROM giro_enviadas_70", ()) or [])}
        except Exception:
            marcadas_70 = set()
        enviadas_70_por_loja = {}  # cd_loja -> pecas que mudaram de faixa (de outra faixa para 70%)
        detalhe_celula = []  # referencias/cores da celula (detalheLoja x detalheFaixa)

        def _faixa_dezena(pct: float) -> int:
            return 0 if pct < 5 else min(100, int(round(pct / 10.0)) * 10)
        hoje = date.today()

        # Mesmos filtros da tabela, avaliados JUNTOS e POR COR (ver
        # _cor_bate_filtros): a referencia entra se tiver pelo menos uma cor
        # que atende todos, e os totais somam SO essas cores - e exatamente
        # o que a tabela mostra ao expandir a linha, entao card e tabela
        # falam do mesmo conjunto de ref+cor (pedido explicito do usuario).
        primeiras_por_cor = _obter_primeira_oportunidade_por_referencia_e_cor(
            [item["referencia"] for item in dados_completos], status_filtro, mes_ref, cd_empresas
        )
        mista_dict = _mista_por_referencia(dados_completos, primeiras_por_cor, mes_ref, cd_empresas, status_filtro)
        cd_produtos_cor = _cd_produtos_cor_com_oportunidade(dados_completos, primeiras_por_cor)
        precos_cor = _obter_precos_produtos(cd_produtos_cor)
        promocoes_cor = _obter_promocoes_produtos(cd_produtos_cor, cd_empresas)

        fallback_cheio = _fallback_preco_cheio_por_referencia(dados_completos, precos_cor, promocoes_cor)
        cores_por_referencia = {}
        for item in dados_completos:
            cores_ok = _cores_no_filtro(
                item, precos_cor, promocoes_cor, primeiras_por_cor, hoje,
                giroMinimo, mesesFLMinimo, oportunidadeDesconto, mista_dict.get(item["referencia"]),
                _parse_canais_desconto(canaisDesconto), fallback_cheio.get(item["referencia"]),
            )
            if cores_ok:
                cores_por_referencia[item["referencia"]] = cores_ok

        dados_incluidos = [item for item in dados_completos if item["referencia"] in cores_por_referencia]
        total_referencias = len(dados_incluidos)
        total_estoque = sum(
            cor_item["estoqueTotal"]
            for item in dados_incluidos for cor_item in cores_por_referencia[item["referencia"]]
        )

        for item in dados_incluidos:
            familia_item = (item.get("categorias") or {}).get("familia")
            linha_item = (item.get("categorias") or {}).get("linha")
            tem_cor_sem_meses_fl_item = mista_dict.get(item["referencia"], False)
            fb_ref = fallback_cheio.get(item["referencia"]) or {}
            ctx_ref_item = _ctx_referencia_do_item(item, primeiras_por_cor, hoje, precos_cor, promocoes_cor, fb_ref)
            for cor_item in cores_por_referencia[item["referencia"]]:
                preco_cor = precos_cor.get(cor_item["cdProdutoPreco"]) or {"precoAtacado": None, "precoVarejo": None}
                promo_cor = promocoes_cor.get(cor_item["cdProdutoPreco"]) or {"fabrica": None, "atacado": None, "varejo": None}
                dt_primeira_cor = primeiras_por_cor.get((item["referencia"], cor_item["cor"]))
                meses_cor = None
                if dt_primeira_cor:
                    meses_cor = (hoje.year - dt_primeira_cor.year) * 12 + (hoje.month - dt_primeira_cor.month)

                # Maraponga so vende no atacado (nao tem venda de varejo la) -
                # o estoque dela so pode entrar na conta do Atacado (estoque
                # e desconto). O resto das lojas (e fabrica) so vende no
                # varejo pro consumidor final - o estoque delas so pode
                # entrar na conta do Varejo. Sem essa separacao, a mesma
                # peca contava nos dois totais ao mesmo tempo (pedido
                # explicito do usuario).
                estoque_maraponga_cor = (cor_item["porLoja"].get(CD_EMPRESA_MARAPONGA) or {}).get("estoque", 0.0)
                estoque_resto_cor = cor_item["estoqueTotal"] - estoque_maraponga_cor
                total_estoque_atacado += estoque_maraponga_cor
                total_estoque_varejo += estoque_resto_cor

                # Mesma conta que o filtro usa (_ganho_desconto_canal): se a
                # cor JA esta em promocao, o "custo" do desconto novo e so a
                # diferenca entre o preco da promo atual e o preco sugerido
                # (quanto o desconto vai AUMENTAR) - nao a diferenca com o
                # preco cheio, que contaria de novo um desconto ja praticado
                # hoje. Sem promo ativa, a base e o preco cheio.
                tem_promo_cor = bool(promo_cor.get("atacado") or promo_cor.get("varejo"))
                desc_ref_atac = desc_ref_var = None
                giro_regra, meses_regra = cor_item["giroTotal"], meses_cor
                if not tem_cor_sem_meses_fl_item:
                    giro_regra, meses_regra, tem_promo_cor = ctx_ref_item["giro"], ctx_ref_item["meses"], ctx_ref_item["tem_promo"]
                    desc_ref_atac, desc_ref_var = ctx_ref_item["desc_atacado"], ctx_ref_item["desc_varejo"]
                regra_cor = _identificar_regra_campanha(giro_regra, meses_regra, tem_promo_cor, familia_item, tem_cor_sem_meses_fl_item, linha_item)
                # Percentual por canal (regras 3/4/5 dependem do desconto atual de cada canal).
                pct_atacado_cor = _percentual_campanha_atacado(regra_cor, preco_cor.get("precoAtacado"), promo_cor.get("atacado"), fb_ref.get("atacado"), desc_ref_atac)
                pct_varejo_cor = _percentual_campanha_varejo(regra_cor, preco_cor.get("precoVarejo"), promo_cor.get("varejo"), fb_ref.get("varejo"), desc_ref_var)
                ganho_atacado_cor = _ganho_desconto_canal(
                    preco_cor.get("precoAtacado"), promo_cor.get("atacado"), pct_atacado_cor, fb_ref.get("atacado")
                )
                ganho_varejo_cor = _ganho_desconto_canal(
                    preco_cor.get("precoVarejo"), promo_cor.get("varejo"), pct_varejo_cor, fb_ref.get("varejo")
                )
                desconto_atacado_cor = estoque_maraponga_cor * ganho_atacado_cor
                desconto_varejo_cor = estoque_resto_cor * ganho_varejo_cor
                total_desconto_atacado += desconto_atacado_cor
                total_desconto_varejo += desconto_varejo_cor
                if pct_atacado_cor > 0:
                    estoque_com_campanha_atacado += estoque_maraponga_cor
                if pct_varejo_cor > 0:
                    estoque_com_campanha_varejo += estoque_resto_cor
                for canal, est_canal, pct_canal, chave_preco in (
                    ("atacado", estoque_maraponga_cor, pct_atacado_cor, "precoAtacado"),
                    ("varejo", estoque_resto_cor, pct_varejo_cor, "precoVarejo"),
                ):
                    cheio_canal = _preco_cheio_canal(preco_cor.get(chave_preco), promo_cor.get(canal), fb_ref.get(canal))
                    preco_camp = _calcular_preco_campanha(cheio_canal, pct_canal) if cheio_canal else None
                    if preco_camp is not None:
                        desconto_aplicado[canal] += est_canal * max(0.0, cheio_canal - preco_camp)
                        base_cheio_campanha[canal] += est_canal * cheio_canal
                fa_atac = str(_faixa_dezena(_desconto_atual_canal(preco_cor.get("precoAtacado"), promo_cor.get("atacado"), fb_ref.get("atacado"))))
                fn_atac = str(_faixa_dezena(pct_atacado_cor))
                faixas_atacado["atual"][fa_atac] = faixas_atacado["atual"].get(fa_atac, 0.0) + estoque_maraponga_cor
                faixas_atacado["novo"][fn_atac] = faixas_atacado["novo"].get(fn_atac, 0.0) + estoque_maraponga_cor
                faixa_atual = _faixa_dezena(_desconto_atual_canal(preco_cor.get("precoVarejo"), promo_cor.get("varejo"), fb_ref.get("varejo")))
                faixa_novo = _faixa_dezena(pct_varejo_cor)
                faixas_varejo["atual"][str(faixa_atual)] = faixas_varejo["atual"].get(str(faixa_atual), 0.0) + estoque_resto_cor
                faixas_varejo["novo"][str(faixa_novo)] = faixas_varejo["novo"].get(str(faixa_novo), 0.0) + estoque_resto_cor
                for cd_loja, dados_loja in cor_item["porLoja"].items():
                    est_loja = float((dados_loja or {}).get("estoque") or 0)
                    if est_loja <= 0 or int(cd_loja) == 1:
                        continue
                    atac_loja = int(cd_loja) == CD_EMPRESA_MARAPONGA
                    faixa_nat = fn_atac if atac_loja else str(faixa_novo)
                    canal_loja = "atacado" if atac_loja else "varejo"
                    marcada = (item["referencia"], cor_item.get("cor") or "", canal_loja) in marcadas_70
                    faixa_loja = "70" if marcada else faixa_nat
                    por_faixa = faixas_por_loja.setdefault(str(cd_loja), {})
                    por_faixa[faixa_loja] = por_faixa.get(faixa_loja, 0.0) + est_loja
                    preco_promo_loja = ((promo_cor.get("atacado") if atac_loja else promo_cor.get("varejo")) or {}).get("precoPromo")
                    faixa_preco = "0" if not preco_promo_loja or preco_promo_loja <= 0 else f"{_arredondar_preco_campanha(float(preco_promo_loja)):.2f}"
                    por_faixa_preco = faixas_preco_por_loja.setdefault(str(cd_loja), {})
                    por_faixa_preco[faixa_preco] = por_faixa_preco.get(faixa_preco, 0.0) + est_loja
                    grupo_item = (item.get("categorias") or {}).get("grupo") or "SEM CLASSIFICACAO"
                    por_grupo_loja = faixas_preco_por_grupo.setdefault(grupo_item, {}).setdefault(str(cd_loja), {})
                    por_grupo_loja[faixa_preco] = por_grupo_loja.get(faixa_preco, 0.0) + est_loja
                    if marcada and faixa_nat != "70":
                        enviadas_70_por_loja[str(cd_loja)] = enviadas_70_por_loja.get(str(cd_loja), 0.0) + est_loja
                    if detalheLoja is not None and detalheFaixa is not None and int(cd_loja) == detalheLoja and (
                        int(faixa_nat) == detalheFaixa or (marcada and detalheFaixa == 70)
                    ):
                        detalhe_celula.append({
                            "referencia": item["referencia"], "nome": item.get("nome") or item.get("descricao") or "",
                            "cor": cor_item.get("cor"), "estoque": est_loja,
                            "pctCampanha": pct_atacado_cor if atac_loja else pct_varejo_cor,
                            "descontoAtual": round(_desconto_atual_canal(
                                preco_cor.get("precoAtacado" if atac_loja else "precoVarejo"),
                                promo_cor.get("atacado" if atac_loja else "varejo"), fb_ref.get("atacado" if atac_loja else "varejo")), 1),
                            "giro": giro_regra, "mesesFL": meses_regra, "regra": regra_cor,
                            "mista": bool(tem_cor_sem_meses_fl_item),
                            "enviada70": marcada, "faixaOriginal": int(faixa_nat),
                        })
                        # Simulacao "campanha a 70% fixo": preco cheio do canal, preco da campanha atual e
                        # preco a 70%, os dois ja com o arredondamento psicologico (_calcular_preco_campanha).
                        canal_det = canal_loja
                        cheio_det = _preco_cheio_canal(preco_cor.get("precoAtacado" if atac_loja else "precoVarejo"), promo_cor.get(canal_det), fb_ref.get(canal_det))
                        pct_det = pct_atacado_cor if atac_loja else pct_varejo_cor
                        promo_det = promo_cor.get(canal_det)
                        # O desconto vale pra REDE toda do canal: varejo = todas as lojas (menos Maraponga e
                        # Fabrica); atacado = Maraponga. O impacto de subir pra 70% usa esse estoque.
                        estoque_rede = est_loja if atac_loja else sum(
                            float((d or {}).get("estoque") or 0) for c, d in cor_item["porLoja"].items()
                            if int(c) not in (1, CD_EMPRESA_MARAPONGA)
                        )
                        detalhe_celula[-1].update({
                            "estoqueRede": estoque_rede,
                            "precoCheio": cheio_det,
                            "precoPromoAtual": (promo_det or {}).get("precoPromo"),
                            "precoCampanha": _calcular_preco_campanha(cheio_det, pct_det) if cheio_det else None,
                            "preco70": _calcular_preco_campanha(cheio_det, 70) if cheio_det else None,
                        })
                grupo_desconto = desconto_por_grupo["mistas" if tem_cor_sem_meses_fl_item else "naoMistas"]
                grupo_desconto["atacado"] += desconto_atacado_cor
                grupo_desconto["varejo"] += desconto_varejo_cor
                # Estoque so das cores que tem desconto (ganho > 0) no canal.
                if ganho_atacado_cor > 0:
                    grupo_desconto["estoqueAtacado"] += estoque_maraponga_cor
                if ganho_varejo_cor > 0:
                    grupo_desconto["estoqueVarejo"] += estoque_resto_cor
                # Caso oposto: cor ja esta em promocao MAIS AGRESSIVA que a
                # sugestao da campanha - aplicar a campanha ali subiria o
                # preco (diminuiria o desconto). Mostrado em cards separados
                # pra nao esconder esse "custo" dentro do card de ganho
                # (pedido explicito do usuario).
                total_acrescimo_atacado += estoque_maraponga_cor * _acrescimo_canal(
                    preco_cor.get("precoAtacado"), promo_cor.get("atacado"), pct_atacado_cor, fb_ref.get("atacado")
                )
                total_acrescimo_varejo += estoque_resto_cor * _acrescimo_canal(
                    preco_cor.get("precoVarejo"), promo_cor.get("varejo"), pct_varejo_cor, fb_ref.get("varejo")
                )

        return {
            "totalEstoque": total_estoque,
            "totalEstoqueAtacado": total_estoque_atacado,
            "totalEstoqueVarejo": total_estoque_varejo,
            "totalDescontoAtacado": total_desconto_atacado,
            "totalDescontoVarejo": total_desconto_varejo,
            "totalDescontoAtacadoMistas": desconto_por_grupo["mistas"]["atacado"],
            "totalDescontoVarejoMistas": desconto_por_grupo["mistas"]["varejo"],
            "totalDescontoAtacadoNaoMistas": desconto_por_grupo["naoMistas"]["atacado"],
            "totalDescontoVarejoNaoMistas": desconto_por_grupo["naoMistas"]["varejo"],
            "totalEstoqueAtacadoMistas": desconto_por_grupo["mistas"]["estoqueAtacado"],
            "totalEstoqueVarejoMistas": desconto_por_grupo["mistas"]["estoqueVarejo"],
            "totalEstoqueAtacadoNaoMistas": desconto_por_grupo["naoMistas"]["estoqueAtacado"],
            "totalEstoqueVarejoNaoMistas": desconto_por_grupo["naoMistas"]["estoqueVarejo"],
            "totalAcrescimoAtacado": total_acrescimo_atacado,
            "totalAcrescimoVarejo": total_acrescimo_varejo,
            "totalEstoqueAtacadoComCampanha": estoque_com_campanha_atacado,
            "totalEstoqueVarejoComCampanha": estoque_com_campanha_varejo,
            "totalDescontoAplicadoAtacado": desconto_aplicado["atacado"],
            "totalDescontoAplicadoVarejo": desconto_aplicado["varejo"],
            "baseCheioCampanhaAtacado": base_cheio_campanha["atacado"],
            "baseCheioCampanhaVarejo": base_cheio_campanha["varejo"],
            "faixasPromoVarejo": faixas_varejo,
            "faixasPromoAtacado": faixas_atacado,
            "faixasPromoPorLoja": faixas_por_loja,
            "faixasPrecoPorLoja": faixas_preco_por_loja,
            "faixasPrecoPorGrupo": faixas_preco_por_grupo,
            "enviadas70PorLoja": enviadas_70_por_loja,
            "detalheCelula": sorted(detalhe_celula, key=lambda x: -x["estoque"]) if detalheLoja is not None else None,
            "totalReferencias": total_referencias,
            "totalReferenciasMistas": sum(1 for i in dados_incluidos if mista_dict.get(i["referencia"], False)),
            "totalReferenciasNaoMistas": sum(1 for i in dados_incluidos if not mista_dict.get(i["referencia"], False)),
            "mesReferencia": mes_ref,
        }
    except HTTPException:
        raise
    except Exception as e:
        print(f"[ERROR] Erro ao calcular totais de desconto do giro: {e}")
        import traceback
        traceback.print_exc()
        raise HTTPException(status_code=500, detail=f"Erro ao calcular totais de desconto do giro: {str(e)}")
