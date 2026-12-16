# -*- coding: utf-8 -*-
"""
Etiquetas da Smart TON para impressão na Elgin i8 (térmica direta, 203 dpi, bobina adesiva contínua de 80 mm).

Usa os mesmos desenhos de gera_etiquetas_ton.py, mas:
  - só preto (térmica direta não tem cor): cinzas de texto e linhas viram preto, fundos claros viram branco;
  - sem sangria e sem marcas de gráfica; cantos de corte finos em volta da etiqueta;
  - página de 80 mm de largura com a etiqueta centralizada (largura útil da i8 a confirmar, tipicamente 72 mm);
  - etiqueta B (90x65) e régua (90x42) giradas 90° para caber na largura;
  - cada etiqueta vira uma página: com "cortar após cada página" no driver, a guilhotina separa.
Saídas em ../elgin-i8/ : PDF vetorial (Etiquetas_i8_*.pdf) e PNG 1 bit a 203 dpi (png/), para conferir o que a cabeça imprime.
Mini SN 15x8 fica de fora: texto de 4,4 pt não é legível a 203 dpi.

Uso:  python3 gera_i8.py [arquivo.csv]   (CSV: fundo,variante,versao,sn,mac)
Folhas de 6 (80 x 148,5 mm), 8 (80 x 198 mm) e 12 (80 x 297 mm) etiquetas A em coluna: o CSV é dividido em folhas na ordem das linhas.
"""
import os, subprocess, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import gera_etiquetas_ton as g
from reportlab.pdfgen import canvas
from reportlab.lib.units import mm

SAIDA = os.path.normpath(os.path.join(g.AQUI, '..', 'elgin-i8'))
PAPEL = 80.0      # largura da bobina
FOLGA = 3.0       # papel em branco antes e depois de cada etiqueta (mm)
DPI = 203

# ------------------------------------------------------------------ paleta da térmica (só preto)
g.CINZA_T = g.PRETO
g.CINZA_L = g.PRETO
g.AMARELO = g.BRANCO
g.VERDE = g.PRETO      # logo NexON: a parte verde sumiria no limiar de 50%
for _v in g.VARIANTES.values(): _v['faixa'] = g.BRANCO   # quadrado da cor da família fica só no contorno
_cmyk_orig = g.cmyk
def _cmyk_termica(c, m, y, k):
    # fundo cinza claro das linhas alternadas da régua (0,0,0,7) some na térmica
    if (c, m, y) == (0, 0, 0) and 0 < k < 20: return g.BRANCO
    # (Dev, 16/12/2026) sem cor na térmica: tira o quadrado da cor da família (contorno 0,0,0,50)
    if (c, m, y, k) == (0, 0, 0, 50): return g.BRANCO
    return _cmyk_orig(c, m, y, k)
g.cmyk = _cmyk_termica

_logo_orig = g.logo
def _logo_termica(*a, **k):
    # logo negativo (sobre a faixa preta): a parte verde vira branca
    g.VERDE = g.BRANCO
    try: return _logo_orig(*a, **k)
    finally: g.VERDE = g.PRETO
g.logo = _logo_termica

def cantos(c, w, h, l=2.0):
    c.setStrokeColor(g.PRETO); c.setLineWidth(0.15)
    for x, y, dx, dy in ((0, 0, 1, 1), (w, 0, -1, 1), (0, h, 1, -1), (w, h, -1, -1)):
        c.line(x, y, x + dx * l, y); c.line(x, y, x, y + dy * l)

class PaginaI8:
    """Uma etiqueta por página, página com 80 mm de largura."""
    def __init__(self, arq, titulo):
        os.makedirs(os.path.dirname(arq), exist_ok=True)
        self.arq = arq
        self.c = canvas.Canvas(arq, pagesize=(PAPEL * mm, 50 * mm))
        self.c._preamble = '1 0 0 1 0 0 cm'
        self.c.setTitle(titulo); self.c.setAuthor('Aupus Energia')
    def etiqueta(self, w, h, desenha, girar=False):
        """w x h é o tamanho da etiqueta como desenhada; girar=True gira 90° (largura no papel = h)."""
        wl, hl = (h, w) if girar else (w, h)
        assert wl <= 72.0, f'etiqueta com {wl} mm não cabe na largura útil'
        c = self.c
        c.setPageSize((PAPEL * mm, (hl + 2 * FOLGA) * mm))
        c.saveState(); c.scale(mm, mm)
        c.translate((PAPEL - wl) / 2, FOLGA)
        if girar:  # gira 90° no sentido anti-horário: topo da etiqueta fica à esquerda
            c.translate(wl, 0); c.rotate(90)
        cantos(c, w, h)
        desenha(c)
        c.restoreState(); c.showPage()
    def salvar(self):
        self.c.save()
        base = os.path.splitext(os.path.basename(self.arq))[0]
        pasta = os.path.join(SAIDA, 'png'); os.makedirs(pasta, exist_ok=True)
        cinza = os.path.join(pasta, base)
        subprocess.run(['pdftoppm', '-r', str(DPI), '-gray', '-png', self.arq, cinza], check=True)
        from PIL import Image
        for n in sorted(os.listdir(pasta)):
            if n.startswith(base) and n.endswith('.png'):
                p = os.path.join(pasta, n)
                Image.open(p).convert('L').point(lambda v: 0 if v < 128 else 255).convert('1').save(p, dpi=(DPI, DPI))

# ------------------------------------------------------------------ folhas com várias etiquetas A em coluna
# (Dev, 16/12/2026) driver da i8 no Chrome: papel "80(72.1) x 297 mm" = largura útil 72,1 mm.
# Uma etiqueta por página gastava uma folha de 297 mm: folhas com 6 e 12 etiquetas A em coluna.
FOLHA_L = 72.0                       # largura da página = largura útil
PASSO = 24.0                         # 20 mm de etiqueta + 4 mm entre etiquetas
FOLHAS = {6: 148.5, 8: 198.0, 12: 297.0}   # 12 = papel 297 mm do driver; 6 = meia folha; 8 = 2/3 da folha

def folha_a(arq, dados, n):
    alt = FOLHAS[n]
    c = canvas.Canvas(arq, pagesize=(FOLHA_L * mm, alt * mm))
    c._preamble = '1 0 0 1 0 0 cm'
    c.setTitle(f'Etiqueta A Smart TON, {n} por folha (Elgin i8)'); c.setAuthor('Aupus Energia')
    topo = (alt - n * PASSO) / 2 + 2.0          # 2 mm = metade do espaço entre etiquetas
    x0 = (FOLHA_L - g.AW) / 2
    for i in range(0, len(dados), n):
        c.saveState(); c.scale(mm, mm)
        for k, d in enumerate(dados[i:i + n]):
            y = alt - topo - k * PASSO - g.AH   # de cima para baixo: primeira etiqueta sai primeiro
            c.saveState(); c.translate(x0, y)
            cantos(c, g.AW, g.AH); g.a_fundo(c, d['variante'], d['versao']); g.a_dados(c, d)
            c.restoreState()
            if k < n - 1:  # traço de corte no meio do espaço, nas duas margens
                yc = y - (PASSO - g.AH) / 2
                c.setStrokeColor(g.PRETO); c.setLineWidth(0.15)
                c.line(1.0, yc, x0 - 2.0, yc); c.line(x0 + g.AW + 2.0, yc, FOLHA_L - 1.0, yc)
        c.restoreState(); c.showPage()
    c.save()
    # prévia 1 bit
    base = os.path.splitext(os.path.basename(arq))[0]
    pasta = os.path.join(SAIDA, 'png'); os.makedirs(pasta, exist_ok=True)
    subprocess.run(['pdftoppm', '-r', str(DPI), '-gray', '-png', arq, os.path.join(pasta, base)], check=True)
    from PIL import Image
    for nm in sorted(os.listdir(pasta)):
        if nm.startswith(base) and nm.endswith('.png'):
            pp = os.path.join(pasta, nm)
            Image.open(pp).convert('L').point(lambda v: 0 if v < 128 else 255).convert('1').save(pp, dpi=(DPI, DPI))

# (Dev, 16/12/2026) versões "na horizontal": etiqueta A girada 90°, 3 lado a lado na largura da bobina.
# Cada etiqueta ocupa 20 mm de largura x 50 mm de altura; 3 x 20 + 2 x 4 = 68 mm < 72,1 mm úteis.
COLS, GAP, MARG = 3, 4.0, 2.0

def _previa(arq):
    base = os.path.splitext(os.path.basename(arq))[0]
    pasta = os.path.join(SAIDA, 'png'); os.makedirs(pasta, exist_ok=True)
    subprocess.run(['pdftoppm', '-r', str(DPI), '-gray', '-png', arq, os.path.join(pasta, base)], check=True)
    from PIL import Image
    for nm in sorted(os.listdir(pasta)):
        if nm.startswith(base) and nm.endswith('.png'):
            pp = os.path.join(pasta, nm)
            Image.open(pp).convert('L').point(lambda v: 0 if v < 128 else 255).convert('1').save(pp, dpi=(DPI, DPI))

def grade_a(arq, dados, n, alt=None):
    """alt=None: página do tamanho da grade. alt dado (ex.: 210 = papel fixo do driver): linhas espalhadas na altura."""
    linhas = -(-n // COLS)
    if alt is None:
        gap_v = GAP; alt = 2 * MARG + linhas * g.AW + (linhas - 1) * GAP
    else:
        gap_v = (alt - 2 * MARG - linhas * g.AW) / max(linhas - 1, 1)
        assert gap_v >= 2.0, f'{n} etiquetas não cabem em {alt} mm'

    larg_grade = COLS * g.AH + (COLS - 1) * GAP
    x_ini = (FOLHA_L - larg_grade) / 2
    c = canvas.Canvas(arq, pagesize=(FOLHA_L * mm, alt * mm))
    c._preamble = '1 0 0 1 0 0 cm'
    c.setTitle(f'Etiqueta A Smart TON, {n} por folha, horizontal (Elgin i8)'); c.setAuthor('Aupus Energia')
    for i in range(0, len(dados), n):
        c.saveState(); c.scale(mm, mm)
        for k, d in enumerate(dados[i:i + n]):
            lin, col = divmod(k, COLS)
            x = x_ini + col * (g.AH + GAP)
            y = alt - MARG - (lin + 1) * g.AW - lin * gap_v
            c.saveState(); c.translate(x + g.AH, y); c.rotate(90)   # base da etiqueta fica à direita
            cantos(c, g.AW, g.AH); g.a_fundo(c, d['variante'], d['versao']); g.a_dados(c, d)
            c.restoreState()
        c.restoreState(); c.showPage()
    c.save(); _previa(arq)
    return alt

# (Dev, 16/12/2026) uma etiqueta A por página, página já no tamanho final:
# altura de 8 por folha de 297 mm (297 / 8 = 37,1 mm -> 37 mm), largura = largura útil 72 mm.
# No Windows, criar o papel 80 x 37 mm (Formulários) e escolhê-lo no Chrome; senão cada página sai numa folha de 297 mm.
PAG1 = (72.0, 37.0)

def uma_por_pagina(arq, dados):
    w, h = PAG1
    c = canvas.Canvas(arq, pagesize=(w * mm, h * mm))
    c._preamble = '1 0 0 1 0 0 cm'
    c.setTitle('Etiqueta A Smart TON, 1 por página 72 x 37 mm (Elgin i8)'); c.setAuthor('Aupus Energia')
    for d in dados:
        c.saveState(); c.scale(mm, mm); c.translate((w - g.AW) / 2, (h - g.AH) / 2)
        cantos(c, g.AW, g.AH); g.a_fundo(c, d['variante'], d['versao']); g.a_dados(c, d)
        c.restoreState(); c.showPage()
    c.save(); _previa(arq)

# (Dev, 16/12/2026) impressão pelo Chrome saiu falhada: PDF vetorial é rasterizado em cinza e o driver
# aplica meio-tom. Versão "_1bit": já rasterizada a 203 dpi (1 ponto = 1 pixel), sem cinza, com traço mais grosso.
REFORCO = 0.30   # pixel fica preto se >= 30 % da área estiver coberta (50 % seria o normal): engrossa ~1/2 ponto

def raster_1bit(src, dst):
    import numpy as np, tempfile
    from PIL import Image
    k = 4
    with tempfile.TemporaryDirectory() as tmp:
        subprocess.run(['pdftoppm', '-r', str(DPI * k), '-gray', '-png', src, os.path.join(tmp, 'p')], check=True)
        pags = []
        for nm in sorted(os.listdir(tmp)):
            a = np.asarray(Image.open(os.path.join(tmp, nm)).convert('L'), dtype=np.uint8)
            h, w = (a.shape[0] // k) * k, (a.shape[1] // k) * k
            cob = (255 - a[:h, :w].astype(np.uint16)).reshape(h // k, k, w // k, k).mean(axis=(1, 3)) / 255.0
            pags.append(Image.fromarray(np.where(cob >= REFORCO, 0, 255).astype(np.uint8)).convert('1'))
    pags[0].save(dst, save_all=True, append_images=pags[1:], resolution=DPI)
    base = os.path.splitext(os.path.basename(dst))[0]
    for i, im in enumerate(pags, 1): im.save(os.path.join(SAIDA, 'png', f'{base}-{i}.png'), dpi=(DPI, DPI))

def unica(arq, d, alt=210.0):
    """Uma etiqueta A girada, centralizada no topo da página 72 x alt (papel fixo do driver)."""
    c = canvas.Canvas(arq, pagesize=(FOLHA_L * mm, alt * mm))
    c._preamble = '1 0 0 1 0 0 cm'
    c.setTitle(f"Etiqueta A {d['sn']} (Elgin i8)"); c.setAuthor('Aupus Energia')
    c.saveState(); c.scale(mm, mm)
    x = (FOLHA_L - g.AH) / 2; y = alt - MARG - g.AW
    c.translate(x + g.AH, y); c.rotate(90)
    cantos(c, g.AW, g.AH); g.a_fundo(c, d['variante'], d['versao']); g.a_dados(c, d)
    c.restoreState(); c.showPage(); c.save()
    raster_1bit(arq, arq.replace('.pdf', '_1bit.pdf'))

def main():
    csv_arq = sys.argv[1] if len(sys.argv) > 1 else os.path.join(g.SAIDA, 'dados_variaveis_modelo.csv')
    dados = g.ler_csv(csv_arq)
    nome = os.path.splitext(os.path.basename(csv_arq))[0]
    p = PaginaI8(os.path.join(SAIDA, f'Etiquetas_i8_A_lote_{nome}.pdf'), 'Etiqueta A Smart TON (Elgin i8)')
    for d in dados:
        p.etiqueta(g.AW, g.AH, lambda c, d=d: (g.a_fundo(c, d['variante'], d['versao']), g.a_dados(c, d)))
    p.salvar()
    for n in FOLHAS:
        folha_a(os.path.join(SAIDA, f'Etiquetas_i8_A_{n}_por_folha_{nome}.pdf'), dados, n)
    # (Dev, 16/12/2026) driver da i8 só tem papéis fixos (80x210, 80x297, 80x3276): versões que enchem 72 x 210 mm
    for n in (9, 12):
        arq = os.path.join(SAIDA, f'Etiquetas_i8_A_{n}_horizontal_papel_210_{nome}.pdf')
        grade_a(arq, dados, n, alt=210.0)
        raster_1bit(arq, arq.replace('.pdf', '_1bit.pdf'))
    uma_por_pagina(os.path.join(SAIDA, f'Etiquetas_i8_A_1_por_pagina_72x37_{nome}.pdf'), dados)
    for n in (6, 8, 12):
        alt = grade_a(os.path.join(SAIDA, f'Etiquetas_i8_A_{n}_horizontal_{nome}.pdf'), dados, n)
        print(f'{n} horizontal: página {FOLHA_L:g} x {alt:g} mm')
    p = PaginaI8(os.path.join(SAIDA, 'Etiquetas_i8_B_instalacao.pdf'), 'Etiqueta B instalação (Elgin i8)')
    p.etiqueta(g.BW, g.BH, g.b_arte, girar=True); p.salvar()
    p = PaginaI8(os.path.join(SAIDA, 'Etiquetas_i8_regua_bornes_TON100-400.pdf'), 'Régua de bornes (Elgin i8)')
    p.etiqueta(g.RW, g.RH, g.regua_arte, girar=True); p.salvar()
    print('ok', len(dados), 'etiquetas A')

# ------------------------------------------------------------------ geração em massa a partir da lista de TONs
# (Dev, 16/12/2026) a página interna de cadastro lista SEQ, TIPO, VERSÃO, MAC e SN COMPLETO
# ("3 - V1 - 00015 - 28:37:2F:9D:8E:08"). Aceita: texto copiado da página (.txt) ou CSV do gerador.
import re
_RE_SN = re.compile(r'\b([1-4])\s*-\s*(V[12])\s*-\s*(\d{1,6})\s*-\s*((?:[0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2})')
_RE_LINHA = re.compile(r'^\s*(\d{1,6})\s+TON\s*([1-4])\s+(V[12])\s+((?:[0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2})', re.M)

def ler_lista(arq):
    if arq.lower().endswith('.csv'):
        return g.ler_csv(arq)
    txt = open(arq, encoding='utf-8-sig').read()
    achados = [(t, v, q, m) for t, v, q, m in _RE_SN.findall(txt)]
    if not achados:   # sem a coluna SN COMPLETO: usa SEQ, TIPO, VERSÃO, MAC
        achados = [(t, v, q, m) for q, t, v, m in _RE_LINHA.findall(txt)]
    dados, vistos = [], set()
    for t, v, q, m in achados:
        var = 'TON' + t
        d = dict(variante=var, versao=v.upper(), sn=g.sn_texto(var, v.upper(), q), mac=m.upper())
        if d['sn'] in vistos: continue          # a mesma TON aparece em duas colunas da linha
        vistos.add(d['sn']); dados.append(d)
    return dados

def lote(arq, n=12):
    import tempfile
    dados = ler_lista(arq)
    assert dados, 'nenhuma TON encontrada no arquivo'
    nome = os.path.splitext(os.path.basename(arq))[0]
    os.makedirs(SAIDA, exist_ok=True)
    # CSV do que foi lido, para conferência
    with open(os.path.join(SAIDA, f'lote_{nome}.csv'), 'w', encoding='utf-8', newline='') as f:
        f.write('fundo,variante,versao,sn,mac\n')
        for d in dados: f.write(f"Etiqueta_A_{g.modelo(d['variante'], d['versao'])}_fundo.pdf,{d['variante']},{d['versao']},{d['sn']},{d['mac']}\n")
    with tempfile.TemporaryDirectory() as tmp:
        vet = os.path.join(tmp, 'vetor.pdf')
        grade_a(vet, dados, n, alt=210.0)
        dst = os.path.join(SAIDA, f'Etiquetas_i8_A_{n}_papel_210_{nome}_1bit.pdf')
        raster_1bit(vet, dst)
    for nm in os.listdir(os.path.join(SAIDA, 'png')):   # prévias do vetor temporário
        if nm.startswith('vetor'): os.remove(os.path.join(SAIDA, 'png', nm))
    print(f'{len(dados)} etiquetas, {-(-len(dados) // n)} folha(s) de {n}: {dst}')
    for d in dados: print('  ', d['sn'], d['mac'])

if __name__ == '__main__':
    if len(sys.argv) > 2 and sys.argv[1] == '--lote':   # gera_i8.py --lote lista.txt [9|12]
        lote(sys.argv[2], int(sys.argv[3]) if len(sys.argv) > 3 else 12)
        sys.exit()
    if len(sys.argv) > 2 and sys.argv[1] == '--unica':   # gera_i8.py --unica TON3 V1 15 28:37:2F:9D:8E:08
        var, ver, seq, mac = sys.argv[2:6]
        d = dict(variante=var, versao=ver, sn=g.sn_texto(var, ver, seq), mac=mac.upper())
        unica(os.path.join(SAIDA, f"Etiqueta_i8_A_unica_{d['sn'].replace(' ', '_')}.pdf"), d)
    else:
        main()
