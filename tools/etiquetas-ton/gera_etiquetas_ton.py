# -*- coding: utf-8 -*-
"""
Gerador das etiquetas das TONs (arte para gráfica).

Saídas em ../grafica/ :
  A_identidade/fundo/Etiqueta_A_<TONx>-<Vx>_fundo.pdf   arte fixa (8 versões)
  A_identidade/Etiqueta_A_exemplo_preenchido.pdf        exemplo com dados
  A_identidade/Etiqueta_A_lote_<csv>.pdf                 lote completo a partir do CSV
  A_identidade/Etiqueta_A_guia_campos_variaveis.pdf      guia ampliado com posição dos campos
  SN_placa/...  B_instalacao/...  Regua_bornes_V2/...

Todo texto é convertido em curvas (contornos dos glifos), sem dependência de fonte.
Cores em CMYK. Unidade interna: mm. Origem: canto inferior esquerdo da linha de corte.

Uso:  python3 gera_etiquetas_ton.py [arquivo.csv]
"""
import csv, os, re, sys
from reportlab.pdfgen import canvas
from reportlab.lib.colors import CMYKColor
from reportlab.lib.units import mm
from fontTools.ttLib import TTFont
from fontTools.pens.basePen import BasePen
import qrcode
from svglib.svglib import svg2rlg
from reportlab.graphics import renderPDF
from reportlab.graphics.shapes import Group

AQUI = os.path.dirname(os.path.abspath(__file__))
SAIDA = os.path.normpath(os.path.join(AQUI, '..', 'grafica'))

# ------------------------------------------------------------------ cores (CMYK, 0..1)
def cmyk(c, m, y, k): return CMYKColor(c / 100, m / 100, y / 100, k / 100)
PRETO   = cmyk(0, 0, 0, 100)
BRANCO  = cmyk(0, 0, 0, 0)
AZUL    = cmyk(95, 90, 35, 55)   # azul NexON #161633
VERDE   = cmyk(60, 0, 90, 0)     # verde NexON #70C04B
AMARELO = cmyk(0, 10, 100, 0)    # tarja de alimentação
CINZA_T = cmyk(0, 0, 0, 60)      # rótulos pequenos
CINZA_L = cmyk(0, 0, 0, 25)      # linhas de preenchimento
REG     = CMYKColor(1, 1, 1, 1)  # registro (marcas de corte)
MAGENTA = cmyk(0, 100, 0, 0)     # só no guia (não imprime)

VARIANTES = {
    # cor da faixa, cor do texto na faixa, LoRa, relés
    'TON1': dict(faixa=cmyk(0, 0, 0, 40),   txt=PRETO,  lora=False, reles=False, desc='base'),
    'TON2': dict(faixa=cmyk(90, 70, 0, 0),  txt=BRANCO, lora=True,  reles=False, desc='+ LoRa'),
    'TON3': dict(faixa=cmyk(0, 55, 95, 0),  txt=PRETO,  lora=False, reles=True,  desc='+ relés'),
    'TON4': dict(faixa=VERDE,               txt=PRETO,  lora=True,  reles=True,  desc='+ LoRa + relés'),
}
VERSOES = {'V1': dict(n=6, ssu=None), 'V2': dict(n=8, ssu=True)}  # SSU na V1 não confirmado: não imprime

# ------------------------------------------------------------------ texto em curvas
PT = 25.4 / 72  # mm por ponto

class _Pen(BasePen):
    def __init__(self, gs, path, s, x0, y0):
        super().__init__(gs); self.p, self.s, self.x0, self.y0 = path, s, x0, y0
    def _t(self, pt): return self.x0 + pt[0] * self.s, self.y0 + pt[1] * self.s
    def _moveTo(self, pt): self.p.moveTo(*self._t(pt))
    def _lineTo(self, pt): self.p.lineTo(*self._t(pt))
    def _curveToOne(self, a, b, c): self.p.curveTo(*self._t(a), *self._t(b), *self._t(c))
    def _closePath(self): self.p.close()

class Fonte:
    def __init__(self, caminho, reserva=None):
        self.f = TTFont(caminho); self.gs = self.f.getGlyphSet(); self.cmap = self.f.getBestCmap()
        self.upm = self.f['head'].unitsPerEm; self.hmtx = self.f['hmtx']; self.reserva = reserva
    def _glifo(self, ch):
        if ord(ch) in self.cmap: return self, self.cmap[ord(ch)]
        if self.reserva: return self.reserva._glifo(ch)
        raise KeyError(ch)
    def largura(self, txt, pt):
        w = 0
        for ch in txt:
            f, g = self._glifo(ch); w += f.hmtx[g][0] / f.upm * pt * PT
        return w

FD = '/usr/share/fonts/truetype/'
SIMB = Fonte(FD + 'dejavu/DejaVuSans-Bold.ttf')
LEX4 = Fonte(os.path.join(AQUI, 'Lexend-400.ttf'), SIMB)
LEX5 = Fonte(os.path.join(AQUI, 'Lexend-500.ttf'), SIMB)
LEX7 = Fonte(os.path.join(AQUI, 'Lexend-700.ttf'), SIMB)
MONO = Fonte(FD + 'jetbrains-mono/JetBrainsMono-Medium.ttf', SIMB)

def texto(c, txt, x, y, pt, fonte, cor, alinh='e', track=0.0):
    """Desenha txt como contornos. alinh: e=esquerda, c=centro, d=direita. Retorna largura."""
    w = fonte.largura(txt, pt) + track * max(len(txt) - 1, 0)
    if alinh == 'c': x -= w / 2
    elif alinh == 'd': x -= w
    p = c.beginPath()
    for ch in txt:
        f, g = fonte._glifo(ch); s = pt * PT / f.upm
        f.gs[g].draw(_Pen(f.gs, p, s, x, y))
        x += f.hmtx[g][0] * s + track
    c.setFillColor(cor); c.drawPath(p, stroke=0, fill=1, fillMode=1)  # nonzero
    return w

# ------------------------------------------------------------------ QR
def qr(c, conteudo, x, y, lado, cor=PRETO):
    q = qrcode.QRCode(version=None, error_correction=qrcode.constants.ERROR_CORRECT_M, border=0)
    q.add_data(conteudo); q.make(fit=True)
    mtx = q.get_matrix(); n = len(mtx); m = lado / n
    c.setFillColor(cor)
    p = c.beginPath()
    for i, linha in enumerate(mtx):
        j = 0
        while j < n:
            if linha[j]:
                k = j
                while k < n and linha[k]: k += 1
                p.rect(x + j * m, y + (n - 1 - i) * m, (k - j) * m, m)
                j = k
            else: j += 1
    c.drawPath(p, stroke=0, fill=1)
    return q.version, n, m

# ------------------------------------------------------------------ logo (vetor do arquivo oficial, recolorido em CMYK)
def _recolor(no):
    from reportlab.lib.colors import Color
    def conv(col):
        if col is None: return None
        h = (round(col.red * 255), round(col.green * 255), round(col.blue * 255))
        return {(0x70, 0xC0, 0x4B): VERDE, (255, 255, 255): BRANCO, (0x16, 0x16, 0x33): AZUL}.get(h, col)
    for attr in ('fillColor', 'strokeColor'):
        if hasattr(no, attr): setattr(no, attr, conv(getattr(no, attr)))
    for ch in getattr(no, 'contents', []) or []: _recolor(ch)

def logo(c, x, y, larg):
    d = svg2rlg(os.path.join(AQUI, 'smart-nexon-compacto-negativo.svg'))
    _recolor(d)
    s = larg / d.width
    c.saveState(); c.translate(x, y); c.scale(s, s); renderPDF.draw(d, c, 0, 0); c.restoreState()
    return d.height * s

def simbolo_nexon(c, x_dir, y_base, alt):
    """Logo NexON compacto colorido (arquivo oficial), sem a palavra SMART: no tamanho da
    etiqueta A o traço do SMART ficaria com ~0,04 mm e não imprime. Alinhado pela direita."""
    d = svg2rlg(os.path.join(AQUI, 'smart-nexon-compacto-colorido.svg'))
    _recolor(d)
    def tira_smart(no):
        if not hasattr(no, 'contents'): return
        no.contents = [ch for ch in no.contents
                       if not (hasattr(ch, 'contents') and ch.contents and
                               all(getattr(k, 'strokeWidth', 0) == 3.5 for k in ch.contents))]
        for ch in no.contents: tira_smart(ch)
    tira_smart(d)
    x0, y0, x1, y1 = d.getBounds()
    k = alt / (y1 - y0)
    c.saveState(); c.translate(x_dir - x1 * k, y_base - y0 * k); c.scale(k, k)
    renderPDF.draw(d, c, 0, 0); c.restoreState()
    return (x1 - x0) * k

# ------------------------------------------------------------------ página com sangria e marcas de corte
SANGRIA = 2.0
MARGEM = 12.0  # área de marcas fora do corte

class Pagina:
    def __init__(self, arq, w, h, titulo):
        os.makedirs(os.path.dirname(arq), exist_ok=True)
        self.w, self.h = w, h
        self.c = canvas.Canvas(arq, pagesize=((w + 2 * MARGEM) * mm, (h + 2 * MARGEM) * mm))
        self.c._preamble = '1 0 0 1 0 0 cm'  # sem a fonte Helvetica padrão do reportlab
        self.c.setTitle(titulo); self.c.setAuthor('Aupus Energia'); self.c.setSubject('Etiqueta TON - arte final')
        self.titulo = titulo
    def nova(self, slug=''):
        c, w, h, M, B = self.c, self.w, self.h, MARGEM, SANGRIA
        c.setTrimBox(((M) * mm, (M) * mm, (M + w) * mm, (M + h) * mm))
        c.setBleedBox(((M - B) * mm, (M - B) * mm, (M + w + B) * mm, (M + h + B) * mm))
        c.saveState(); c.scale(mm, mm)
        # marcas de corte (cor de registro), afastadas 3 mm do corte, 5 mm de comprimento
        c.setStrokeColor(REG); c.setLineWidth(0.1)
        for x in (M, M + w):
            for y0, y1 in ((M - 3 - 5, M - 3), (M + h + 3, M + h + 3 + 5)): c.line(x, y0, x, y1)
        for y in (M, M + h):
            for x0, x1 in ((M - 3 - 5, M - 3), (M + w + 3, M + w + 3 + 5)): c.line(x0, y, x1, y)
        rot = f'{self.titulo}  |  corte {w:g} x {h:g} mm  |  sangria {B:g} mm  |  CMYK  |  {slug}'
        texto(c, rot, M - 8, M + h + 9.3, 3.2, LEX4, PRETO)
        c.translate(M, M)
        c.restoreState(); c.saveState(); c.translate(M * mm, M * mm); c.scale(mm, mm)
        return c
    def fim(self): self.c.restoreState(); self.c.showPage()
    def salvar(self): self.c.save()

# ================================================================== ETIQUETA A (50 x 20 mm)
# (Dev, 01/12/2026) reduzida de 50x25 para 50x20 depois de tirar data e linha de recursos
AW, AH = 50.0, 20.0
MAC_Y = 6.0
QR_LADO = 12.0
QR_X, QR_Y = AW - 1.5 - QR_LADO, 1.6

def numero(var, ver):
    # nomenclatura comercial (Dev, 01/12/2026): placa V1 = TON 1..4, placa V2 = TON 100..400
    return var[3] + ('00' if ver == 'V2' else '')

def modelo(var, ver): return 'TON' + numero(var, ver)   # para nome de arquivo: TON4, TON400

def a_fundo(c, var, ver):
    V, R = VARIANTES[var], VERSOES[ver]
    B = SANGRIA
    # (Dev, 01/12/2026) sem faixa colorida: só um quadrado pequeno com a cor da família
    # nome do produto: SMART TON
    ws = texto(c, 'SMART', 2.0, AH - 3.25, 4.6, LEX5, PRETO, track=0.15)
    texto(c, 'TON', 2.0 + ws + 1.0, AH - 3.65, 9.5, LEX7, PRETO)
    # caixa do modelo (número): preta com contorno branco. TON 4 = placa V1, TON 400 = placa V2
    num = numero(var, ver)
    bw = max(7.0, LEX7.largura(num, 9.0) + 3.0)
    bx, by, bh = AW - 1.5 - bw, AH - 4.55, 3.5
    c.setFillColor(PRETO); c.setStrokeColor(BRANCO); c.setLineWidth(0.35)
    c.roundRect(bx, by, bw, bh, 0.5, stroke=1, fill=1)
    texto(c, num, bx + bw / 2, by + 0.72, 9.0, LEX7, BRANCO, "c")
    q = 3.0  # quadrado da cor da família, à esquerda da caixa do modelo
    c.setFillColor(V['faixa']); c.setStrokeColor(cmyk(0, 0, 0, 50)); c.setLineWidth(0.12)
    c.roundRect(bx - 1.2 - q, by + (bh - q) / 2, q, q, 0.4, stroke=1, fill=1)
    # (Dev, 01/12/2026) símbolo do NexON no cabeçalho, entre SMART TON e o quadrado
    simbolo_nexon(c, bx - 1.2 - q - 2.2, by + 0.45, 2.6)
    # rótulos fixos
    texto(c, 'SN', 2.0, SN_Y, 5.5, LEX5, CINZA_T)
    texto(c, 'MAC', 2.0, MAC_Y, 4.6, LEX5, CINZA_T)
    # (Dev, 01/12/2026) sem linha de recursos (LoRa, relés, BI, SSU)
    qr_fixo(c)
    # alimentação (Dev, 01/12/2026): sem tarja, só 5 V e 5 A
    # (Dev, 01/12/2026) cada valor com o seu rótulo, no mesmo estilo de SN e MAC
    x = 2.0
    x += texto(c, 'TENSÃO', x, 1.9, 4.6, LEX5, CINZA_T) + 0.8
    x += texto(c, '5 Vcc', x, 1.9, 7.5, LEX7, PRETO) + 2.6
    x += texto(c, 'CORRENTE', x, 1.9, 4.6, LEX5, CINZA_T) + 0.8
    x += texto(c, '5 A', x, 1.9, 7.5, LEX7, PRETO)
    assert x < QR_X - 1.4, 'linha de alimentação invade o QR'

# SN (Dev, 01/12/2026): "TS <modelo>-<sequencial 6 dígitos>", ex. TS 400-000042 ou TS 4-000042. Aparece uma vez só.
SN_Y = 10.4
def sn_texto(var, ver, seq): return f'TS {numero(var, ver)}-{int(seq):06d}'
def _sn_pt():
    disp = QR_X - 1.6 - (2.0 + LEX5.largura('SN', 5.5) + 0.9)
    return min(12.0, disp / LEX7.largura('TS 400-000000', 1.0))
SN_PT = None

# QR (Dev, 01/12/2026): fixo, igual em todas as etiquetas, leva ao manual de uso da Smart TON.
# O manual ainda não existe: enquanto MANUAL_URL for None, a arte sai com um marcador "QR PENDENTE".
MANUAL_URL = None

def qr_fixo(c):
    if MANUAL_URL:
        qr(c, MANUAL_URL, QR_X, QR_Y, QR_LADO); return
    c.setStrokeColor(PRETO); c.setLineWidth(0.25); c.setDash(0.8, 0.5)
    c.rect(QR_X, QR_Y, QR_LADO, QR_LADO, stroke=1, fill=0); c.setDash()
    for i, t in enumerate(('QR DO', 'MANUAL', 'LINK', 'PENDENTE')):
        texto(c, t, QR_X + QR_LADO / 2, QR_Y + 8.4 - i * 2.4, 4.6, LEX7, PRETO, 'c')

def a_dados(c, d):
    wl = LEX5.largura('SN', 5.5)
    texto(c, d['sn'], 2.0 + wl + 0.9, SN_Y, _sn_pt(), LEX7, PRETO)
    wm = LEX5.largura('MAC', 4.6)
    texto(c, d['mac'], 2.0 + wm + 0.7, MAC_Y, 8, MONO, PRETO)
    if d.get('defeito'):
        tarja_defeito(c, d['defeito'])

# (21/12/2026) TON com defeito: tarja preta "DEFEITO: <texto>" no lugar da linha de alimentação.
def tarja_defeito(c, txt):
    x0, x1, y0, h = 1.5, QR_X - 1.0, 0.9, 3.4
    c.setFillColor(BRANCO); c.rect(x0 - 0.2, y0 - 0.3, x1 - x0 + 0.4, h + 0.8, stroke=0, fill=1)  # apaga 5 Vcc / 5 A
    c.setFillColor(PRETO); c.roundRect(x0, y0, x1 - x0, h, 0.5, stroke=0, fill=1)
    disp = x1 - x0 - 1.4
    rot = 'DEFEITO: '
    t = ' '.join(str(txt).split()).upper()
    pt = 6.5
    while pt > 4.2 and LEX7.largura(rot + t, pt) > disp: pt -= 0.1
    if LEX7.largura(rot + t, pt) > disp:
        while t and LEX7.largura(rot + t + '…', pt) > disp: t = t[:-1]
        t = t.rstrip() + '…'
    texto(c, rot + t, x0 + 0.7, y0 + (h - pt * 0.3528 * 0.72) / 2, pt, LEX7, BRANCO)

# ================================================================== MINI ETIQUETA SN (15 x 8 mm)
SW, SH = 15.0, 8.0
def sn_fundo(c):
    pass  # mini SN é toda variável
def sn_dados(c, d):
    mod, seq = d['sn'].rsplit('-', 1)          # "TS 400", "000042"
    texto(c, 'SN ' + mod, SW / 2, 5.4, 4.4, LEX5, PRETO, 'c')
    texto(c, seq, SW / 2, 1.55, 9.5, LEX7, PRETO, 'c')

# ================================================================== ETIQUETA B (90 x 60 mm)
BW, BH = 90.0, 65.0
def b_arte(c):
    B = SANGRIA
    c.setFillColor(AZUL); c.rect(-B, BH - 8.5, BW + 2 * B, 8.5 + B, stroke=0, fill=1)
    logo(c, 3.0, BH - 6.9, 21.0)
    texto(c, 'SMART TON · ETIQUETA DE INSTALAÇÃO', BW - 3.0, BH - 5.3, 7.2, LEX7, BRANCO, 'd')
    c.setLineWidth(0.2); c.setStrokeColor(CINZA_L)
    linhas = [  # (rótulo, x0, x1)
        [('Nome da TON', 3, 40), ('SN', 41, 60), ('Modelo (ex.: TON 400)', 61, 87)],
        [('Cliente', 3, 32), ('Planta', 33, 60), ('Instalação', 61, 87)],
        [('Função (o que lê / comanda)', 3, 87)],
        [('Tópico MQTT', 3, 87)],
        [('Rede (SSID e modo WiFi/cabo, nunca a senha)', 3, 60), ('IP', 61, 87)],
        [('Alimentação (fonte, disjuntor, nobreak)', 3, 87)],
        [('Comissionada em', 3, 32), ('Suporte Aupus (telefone)', 33, 87)],
    ]
    y = BH - 8.5 - 4.6
    for ln in linhas:
        for rot, x0, x1 in ln:
            texto(c, rot, x0, y + 1.5, 4.6, LEX5, CINZA_T)
            c.line(x0, y - 2.2, x1, y - 2.2)
        y -= 5.6
    # avisos
    y -= 0.2
    texto(c, 'AVISOS (marcar os que valem)', 3.0, y, 4.6, LEX7, PRETO)
    avisos = ['⚠ COMANDO REMOTO: pode ligar/desligar sem aviso',
              'Sem comunicação: vai a P estático em 90 s',
              'BI = contato seco ao GND da placa (não aplicar tensão)']
    y -= 3.6
    for a in avisos:
        c.setStrokeColor(PRETO); c.setLineWidth(0.25); c.rect(3.0, y - 0.35, 2.4, 2.4, stroke=1, fill=0)
        texto(c, a, 6.6, y, 5.6, LEX5, PRETO)
        y -= 3.4

def b_exemplo(c):
    d = [(3, 'TON-UFV-A'), (41, 'TS 100-000041'), (61, 'TON 100')]
    y0 = BH - 8.5 - 4.6 - 1.7
    vals = [[(3, 'TON-UFV-A'), (41, 'TS 100-000041'), (61, 'TON 100')],
            [(3, 'RUBENS'), (33, 'PONTAL'), (61, 'UFV A')],
            [(3, 'leitura INV-01 (RS485) · comando limite/Q')],
            [(3, 'RUBENS/GO/PONTAL/UFV_A')],
            [(3, 'WiFi "xxxx"'), (61, '192.168.1.101 (DHCP)')],
            [(3, 'fonte 24→5 V CC 2 A · disjuntor F3')],
            [(3, '18/11/2026'), (33, '(xx) xxxx-xxxx')]]
    y = y0
    for ln in vals:
        for x, v in ln: texto(c, v, x + 0.3, y, 7, LEX5, cmyk(100, 60, 0, 10))
        y -= 5.6

# ================================================================== RÉGUA DE BORNES V2 (90 x 42 mm)
RW, RH = 90.0, 42.0
REGUA = [('J1 (+ / –)', 'ALIMENTAÇÃO 5 V CC · NÃO ligar 12/24 V', True),
         ('X1 a X8', 'Relés RL1 a RL8', False),
         ('X12-1 a X12-8', 'Entradas BI1 a BI8 (contato seco ao GND)', False),
         ('X77', 'AN1/AN2 tensão · AN_C1/AN_C2 4-20 mA (\u26A0 sem ADC)', False),
         ('X88-1 a X88-8', 'PWM1 a PWM8 (open-drain)', False),
         ('X11', 'Transistores TR1 a TR4', False),
         ('X14', 'SU+ (SSU)', False),
         ('RS485 A / B', 'Modbus RTU (1 porta)', False)]
def regua_arte(c):
    B = SANGRIA
    c.setFillColor(AZUL); c.rect(-B, RH - 7.0, RW + 2 * B, 7.0 + B, stroke=0, fill=1)
    logo(c, 3.0, RH - 5.6, 16.0)
    texto(c, 'BORNES · SOMENTE TON 100 / 200 / 300 / 400', RW - 3.0, RH - 4.55, 6.2, LEX7, BRANCO, 'd')
    y = RH - 7.0 - 1.2
    lh = 3.75
    for i, (b, f, dest) in enumerate(REGUA):
        y0 = y - lh
        if dest:
            c.setFillColor(AMARELO); c.setStrokeColor(PRETO); c.setLineWidth(0.3)
            c.rect(2.0, y0 + 0.15, RW - 4.0, lh - 0.3, stroke=1, fill=1)
        elif i % 2 == 0:
            c.setFillColor(cmyk(0, 0, 0, 7)); c.rect(2.0, y0 + 0.15, RW - 4.0, lh - 0.3, stroke=0, fill=1)
        texto(c, b, 3.2, y0 + 1.15, 6.2, MONO if not dest else LEX7, PRETO)
        texto(c, ('⚡ ' if dest else '') + f, 27.0, y0 + 1.15, 6.2, LEX7 if dest else LEX5, PRETO)
        y = y0
    texto(c, 'TON 1, 2, 3 e 4 têm bornes com o mesmo nome e outra função: não usar esta tabela nelas.',
          RW / 2, 1.5, 4.6, LEX5, CINZA_T, 'c')

# ================================================================== GUIA (A4 paisagem)
def guia(arq, exemplo):
    from reportlab.lib.pagesizes import A4, landscape
    W, H = landscape(A4)
    c = canvas.Canvas(arq, pagesize=(W, H)); c._preamble = '1 0 0 1 0 0 cm'; c.setTitle('Etiqueta A - guia dos campos variáveis')
    c.saveState(); c.scale(mm, mm)
    texto(c, 'Etiqueta A · identidade da Smart TON · guia dos campos variáveis (escala 4:1)', 12, 196, 13, LEX7, AZUL)
    texto(c, 'Tudo em preto é arte fixa (vem no arquivo de fundo de cada variante). Os retângulos magenta são os campos '
             'variáveis: não imprimem, só mostram a posição. Cotas em mm a partir do canto inferior esquerdo do corte.',
          12, 189.5, 7.5, LEX4, PRETO)
    S, ox, oy = 4.0, 14, 62
    c.saveState(); c.translate(ox, oy); c.scale(S, S)
    a_fundo(c, 'TON4', 'V2')
    # sangria e corte
    c.setStrokeColor(cmyk(0, 0, 0, 50)); c.setLineWidth(0.08); c.setDash(0.6, 0.4)
    c.rect(-SANGRIA, -SANGRIA, AW + 2 * SANGRIA, AH + 2 * SANGRIA, stroke=1, fill=0)
    c.setDash(); c.setStrokeColor(PRETO); c.setLineWidth(0.1); c.rect(0, 0, AW, AH, stroke=1, fill=0)
    c.setStrokeColor(cmyk(60, 0, 0, 0)); c.setDash(0.3, 0.3); c.rect(1.0, 1.0, AW - 2, AH - 2, stroke=1, fill=0); c.setDash()
    wl = LEX5.largura('SN', 5.5); wm = LEX5.largura('MAC', 4.6)
    campos = [  # nome, x, y(linha de base), w, h, info
        ('{SN}', 2.0 + wl + 0.9, SN_Y, QR_X - 1.6 - (2.0 + wl + 0.9), 3.0, f'Lexend Bold {_sn_pt():.1f} pt'),
        ('{MAC}', 2.0 + wm + 0.7, MAC_Y, 29.0, 2.2, 'JetBrains Mono Medium 8 pt'),
    ]
    c.setStrokeColor(MAGENTA); c.setLineWidth(0.12)
    for n, x, y, w, h, info in campos:
        c.rect(x, y - 0.25, w, h + 0.25, stroke=1, fill=0)
        texto(c, n, x + 0.3, y + 0.25, 3.2, LEX7, MAGENTA)
    c.restoreState()
    # legenda de linhas
    y = 50
    for cor, dash, t in ((PRETO, None, 'linha de corte (50 x 20 mm)'), (cmyk(0, 0, 0, 50), (2, 1), 'sangria 2 mm (fundo colorido vai até aqui)'),
                         (cmyk(60, 0, 0, 0), (1, 1), 'margem de segurança 1 mm (texto não passa daqui)')):
        c.setStrokeColor(cor); c.setLineWidth(0.3)
        if dash: c.setDash(*dash)
        c.line(14, y + 1, 24, y + 1); c.setDash(); texto(c, t, 26, y, 7, LEX4, PRETO); y -= 5
    # tabela de campos
    tx, ty = 230, 172
    texto(c, 'Campos variáveis', tx, ty, 9, LEX7, AZUL); ty -= 6
    linhas = [('Campo', 'Posição (x ; linha de base)', 'Fonte / tamanho', 'Exemplo'),
              ('{SN}', f'{2.0 + wl + 0.9:.1f} ; {SN_Y:.1f}', f'Lexend Bold {_sn_pt():.1f} pt', exemplo['sn']),
              ('{MAC}', f'{2.0 + wm + 0.7:.1f} ; {MAC_Y:.1f}', 'JetBrains Mono Med. 8 pt', exemplo['mac']),
              ]
    ty2 = ty
    for i, ln in enumerate(linhas):
        f = LEX7 if i == 0 else LEX4
        texto(c, ln[0], tx, ty2, 6.5, f, PRETO); texto(c, ln[1], tx + 14, ty2, 6.5, f, PRETO)
        ty2 -= 3.4
        texto(c, ln[2] + ('' if i == 0 else '   ·   ' + ln[3]) if i else 'Fonte / tamanho  ·  exemplo', tx + 14, ty2, 6.0, f, CINZA_T)
        ty2 -= 5.0
    ty2 -= 2
    notas = ['Cor dos dados variáveis: preto 100% K.',
             'QR: zona branca de 1,5 mm em volta já reservada na arte.',
             'QR é FIXO (link do manual), faz parte do fundo.',
             'Link do manual ainda pendente.',
             'Fundo correto: coluna "fundo" do CSV.',
             'Mini SN (15 x 8 mm): "SN TS 400" 4,4 pt e',
             'sequencial em Lexend Bold 9,5 pt, centralizados.']
    for n in notas:
        texto(c, n, tx, ty2, 6.5, MONO if n.startswith('AUPUS') else LEX4, PRETO); ty2 -= 4.2
    c.restoreState(); c.showPage()
    # página 2: as 8 versões em tamanho real
    c.saveState(); c.scale(mm, mm)
    texto(c, 'As 8 versões da arte fixa (tamanho real) e o exemplo preenchido', 12, 196, 13, LEX7, AZUL)
    texto(c, 'Quadrado de cor = família (1/100 cinza, 2/200 azul, 3/300 laranja, 4/400 verde). Caixa preta = modelo (TON 1 a 4 = placa V1; TON 100 a 400 = placa V2). '
             'A cor é apoio: o número do modelo está sempre escrito.', 12, 189.5, 7.5, LEX4, PRETO)
    for i, var in enumerate(VARIANTES):
        for j, ver in enumerate(VERSOES):
            x, y = 14 + j * 62, 150 - i * 36
            c.saveState(); c.translate(x, y); a_fundo(c, var, ver)
            c.setStrokeColor(cmyk(0, 0, 0, 30)); c.setLineWidth(0.1); c.rect(0, 0, AW, AH, stroke=1, fill=0)
            c.restoreState()
            texto(c, f'Etiqueta_A_{modelo(var, ver)}_fundo.pdf', x, y - 3.2, 5.5, LEX4, CINZA_T)
    c.saveState(); c.translate(150, 132); c.scale(2, 2); a_fundo(c, 'TON4', 'V2'); a_dados(c, exemplo)
    c.setStrokeColor(cmyk(0, 0, 0, 30)); c.setLineWidth(0.05); c.rect(0, 0, AW, AH, stroke=1, fill=0); c.restoreState()
    texto(c, 'Exemplo preenchido (ampliado 2x)', 150, 127.5, 7, LEX5, PRETO)
    c.saveState(); c.translate(150, 98); a_fundo(c, 'TON4', 'V2'); a_dados(c, exemplo)
    c.setStrokeColor(cmyk(0, 0, 0, 30)); c.setLineWidth(0.1); c.rect(0, 0, AW, AH, stroke=1, fill=0); c.restoreState()
    texto(c, 'Mesmo exemplo em tamanho real', 150, 94.8, 7, LEX5, PRETO)
    c.saveState(); c.translate(210, 108); sn_fundo(c); sn_dados(c, exemplo)
    c.setStrokeColor(cmyk(0, 0, 0, 30)); c.setLineWidth(0.1); c.rect(0, 0, SW, SH, stroke=1, fill=0); c.restoreState()
    texto(c, 'Mini SN 15 x 8 mm', 210, 104.8, 7, LEX5, PRETO)
    c.restoreState(); c.showPage(); c.save()

# ================================================================== principal
def ler_csv(arq):
    with open(arq, encoding='utf-8-sig', newline='') as f:
        return [{k.strip(): (v or '').strip() for k, v in r.items()} for r in csv.DictReader(f)]

def main():
    csv_arq = sys.argv[1] if len(sys.argv) > 1 else os.path.join(SAIDA, 'dados_variaveis_modelo.csv')
    A = os.path.join(SAIDA, 'A_identidade')
    for var in VARIANTES:
        for ver in VERSOES:
            p = Pagina(os.path.join(A, 'fundo', f'Etiqueta_A_{modelo(var, ver)}_fundo.pdf'), AW, AH, f'Etiqueta A Smart TON {numero(var, ver)} (fundo fixo)')
            a_fundo(p.nova('arte fixa, sem dados variáveis'), var, ver); p.fim(); p.salvar()
    dados = ler_csv(csv_arq)
    ex = dados[0]
    p = Pagina(os.path.join(A, 'Etiqueta_A_exemplo_preenchido.pdf'), AW, AH, 'Etiqueta A exemplo preenchido')
    c = p.nova(f"exemplo TON {numero(ex['variante'], ex['versao'])} SN {ex['sn']}"); a_fundo(c, ex['variante'], ex['versao']); a_dados(c, ex); p.fim(); p.salvar()
    nome = os.path.splitext(os.path.basename(csv_arq))[0]
    p = Pagina(os.path.join(A, f'Etiqueta_A_lote_{nome}.pdf'), AW, AH, 'Etiqueta A lote')
    ps = Pagina(os.path.join(SAIDA, 'SN_placa', f'Etiqueta_SN_lote_{nome}.pdf'), SW, SH, 'Mini etiqueta SN lote')
    for d in dados:
        c = p.nova(f"SN {d['sn']}"); a_fundo(c, d['variante'], d['versao']); a_dados(c, d); p.fim()
        c = ps.nova(f"SN {d['sn']}"); sn_fundo(c); sn_dados(c, d); ps.fim()
    p.salvar(); ps.salvar()
    p = Pagina(os.path.join(SAIDA, 'SN_placa', 'Etiqueta_SN_fundo.pdf'), SW, SH, 'Mini etiqueta SN (fundo fixo)')
    sn_fundo(p.nova('arte fixa')); p.fim(); p.salvar()
    p = Pagina(os.path.join(SAIDA, 'B_instalacao', 'Etiqueta_B_instalacao.pdf'), BW, BH, 'Etiqueta B instalação')
    b_arte(p.nova('formulário para preencher em campo')); p.fim(); p.salvar()
    p = Pagina(os.path.join(SAIDA, 'B_instalacao', 'Etiqueta_B_exemplo_preenchido_NAO_IMPRIMIR.pdf'), BW, BH, 'Etiqueta B exemplo')
    c = p.nova('só exemplo de preenchimento'); b_arte(c); b_exemplo(c); p.fim(); p.salvar()
    p = Pagina(os.path.join(SAIDA, 'Regua_bornes', 'Etiqueta_regua_bornes_TON100-400.pdf'), RW, RH, 'Régua de bornes Smart TON 100 a 400')
    regua_arte(p.nova('opcional, TON 100 a 400')); p.fim(); p.salvar()
    guia(os.path.join(A, 'Etiqueta_A_guia_campos_variaveis.pdf'), ex)
    print('ok', len(dados), 'etiquetas no lote')

def limpar_fontes(raiz):
    # o reportlab declara Helvetica nos recursos mesmo sem uso; remove para o preflight não acusar fonte não embutida
    from pypdf import PdfReader, PdfWriter
    from pypdf.generic import NameObject
    for d, _, fs in os.walk(raiz):
        for n in fs:
            if not n.endswith('.pdf') or n.startswith('Especificacao'): continue
            arq = os.path.join(d, n); r = PdfReader(arq); w = PdfWriter(clone_from=r)
            for pg in w.pages:
                dado = pg.get_contents().get_data().decode('latin1')
                assert not re.search(r'\bTj\b|\bTJ\b', dado), 'há texto vivo no PDF'
                novo = re.sub(r'BT /F\d+ [\d.]+ Tf [\d.]+ TL ET', '', dado)
                cs = pg.get_contents(); cs.set_data(novo.encode('latin1')); pg.replace_contents(cs)
                res = pg.get('/Resources')
                if res is not None:
                    res = res.get_object()
                    if NameObject('/Font') in res: del res[NameObject('/Font')]
            w.write(arq)

if __name__ == '__main__':
    main()
    limpar_fontes(SAIDA)
