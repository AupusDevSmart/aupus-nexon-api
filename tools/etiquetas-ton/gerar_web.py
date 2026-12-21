# -*- coding: utf-8 -*-
"""
Ponte NexON -> gerador das etiquetas A da Smart TON (Elgin i8), sem mexer nos scripts de origem.

Entrada (stdin, JSON): {"itens":[{"tipo":3,"versao":"V1","seq":15,"mac":"28:37:2F:9D:8E:08","defeito":"texto opcional"}, ...],
                        "por_folha": 12, "manual_url": "https://..." | null}
Saída: PDF 1 bit (203 dpi) no caminho de argv[1], folhas 72 x 210 mm, 3 por linha, na ordem dos itens.
Mesmo desenho e mesmo raster de gera_i8.py --lote (o que já foi testado na impressora).
"""
import json, os, sys, tempfile

AQUI = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, AQUI)
import gera_etiquetas_ton as g  # noqa: E402
import gera_i8 as i8            # noqa: E402


def main():
    destino = sys.argv[1]
    req = json.load(sys.stdin)
    n = int(req.get('por_folha') or 12)
    if n not in (9, 12):
        raise SystemExit('por_folha deve ser 9 ou 12')
    g.MANUAL_URL = req.get('manual_url') or None
    dados = []
    for it in req['itens']:
        var, ver = f"TON{int(it['tipo'])}", str(it['versao']).upper()
        dados.append(dict(variante=var, versao=ver, sn=g.sn_texto(var, ver, it['seq']), mac=str(it['mac']).upper(),
                         defeito=(str(it.get('defeito') or '').strip() or None)))
    if not dados:
        raise SystemExit('nenhuma TON')
    with tempfile.TemporaryDirectory() as tmp:
        i8.SAIDA = tmp                      # prévias PNG vão para o temporário
        os.makedirs(os.path.join(tmp, 'png'), exist_ok=True)
        vet = os.path.join(tmp, 'vetor.pdf')
        i8.grade_a(vet, dados, n, alt=210.0)
        i8.raster_1bit(vet, destino)


if __name__ == '__main__':
    main()
