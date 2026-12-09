"""Acompanhamento de resultado ano a ano: lucro liquido da DRE e resultado
operacional do DFC (receita + despesas operacionais, sem investimentos nem
financiamento), mes a mes, lidos dos mesmos caches das telas de DRE e DFC.
Um ano por chamada, para a tela carregar os anos aos poucos."""
import re
import traceback
from datetime import date
from fastapi import APIRouter, HTTPException, Query
import dre_cache
from routers import dre as dre_mod

router = APIRouter()

_MES = re.compile(r"\d{4}-\d{2}")


def _serie(valores: dict, codigo: str, ano: int) -> list:
    """12 valores (jan..dez) da conta; mes sem dado = 0."""
    d = valores.get(codigo) or {}
    return [float(d.get(f"{ano}-{m:02d}") or 0) for m in range(1, 13)]


@router.get("/api/acompanhamento-resultado")
def get_acompanhamento_resultado(
    ano: int = Query(..., ge=2018, le=2100),
    forcar: bool = Query(False, description="Ignora o cache e recalcula"),
):
    try:
        ini, fim = f"{ano}-01-01", f"{ano}-12-31"
        dre = dre_cache.obter(
            "analitica", ini, fim, "consolidado", forcar,
            lambda: dre_mod._calcular_valores_unificada(ini, fim, "consolidado", campo_data_despesa="dt_emissao"),
        )
        dfc = dre_cache.obter(
            "dfc-mensal", ini, fim, "consolidado", forcar,
            lambda: dre_mod._calcular_valores_dfc(ini, fim, "consolidado", sem_antecipacao=False),
        )
        v_dre, v_dfc = dre.get("valores") or {}, dfc.get("valores") or {}
        rec, op = _serie(v_dfc, "REC", ano), _serie(v_dfc, "OP", ano)
        hoje = date.today()
        # Meses fechados: o mes corrente (e os futuros) ainda estao abertos.
        meses_fechados = 12 if ano < hoje.year else (hoje.month - 1 if ano == hoje.year else 0)
        return {
            "ano": ano,
            "mesesFechados": meses_fechados,
            "dre": {"receitaLiquida": _serie(v_dre, "03", ano), "lucroLiquido": _serie(v_dre, "14", ano)},
            "dfc": {"receita": rec, "resultadoOperacional": [r + o for r, o in zip(rec, op)]},
        }
    except Exception as e:
        traceback.print_exc()
        raise HTTPException(status_code=500, detail=str(e))
