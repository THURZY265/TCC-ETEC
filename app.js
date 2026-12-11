/* =====================================================================
   Caixa AO VIVO da Feira do TCC — Etec de Cotia · versão 2
   - Todos os aparelhos falam com o mesmo banco (Supabase).
   - A cada 3 segundos o caixa busca o que mudou: vendas, produtos, turmas.
   - Se a internet cair, as vendas ficam numa "fila" no aparelho e sobem
     sozinhas quando ela voltar (sem duplicar).
   - Código de VENDEDOR: vende e vê o relatório.
     Código de GESTOR: também cadastra, cancela qualquer venda, ajusta Pix e meta.
   - Versão 2: combos que baixam o estoque dos itens, venda com várias
     turmas, telão, fechamento de caixa e painel de estoque.
   - Versão 3: combo com etapas ("escolha o lanche", "escolha a bebida"),
     com montagem das fotos e baixa só do item escolhido.
   ===================================================================== */
'use strict';
(() => {
const VERSAO_APP = 3;
const CHAVE = 'tccAoVivo:v1';
const FORA = 'De fora';
const INTERVALO = 3000;

/* ---------- utilidades ---------- */
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const brl = n => (+n || 0).toLocaleString('pt-BR', {style:'currency', currency:'BRL'});
const norm = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
const num = v => { let s = String(v ?? '').replace(/R\$|\s/g, ''); if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.'); const n = parseFloat(s); return isFinite(n) ? Math.round(n * 100) / 100 : NaN; };
const uid = p => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const pad = n => String(n).padStart(2, '0');
const ms = v => Date.parse(v.em) || 0;
const fH = t => new Date(t).toLocaleTimeString('pt-BR', {hour:'2-digit', minute:'2-digit'});
const fD = t => new Date(t).toLocaleDateString('pt-BR');
const hojeISO = () => { const d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); };
const byName = (a, b) => String(a.nome).localeCompare(String(b.nome), 'pt', {numeric:true});
const imgOk = s => typeof s === 'string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(s);
const TAGBG = ['#ffffff', '#ffe9ec', '#f1f1ef', '#fff4c9', '#e8f4ff', '#ffffff', '#f3ffe9'];
const ROT = [-1.8, 1.2, -.7, 1.6, -1.2, .8, -1.5, 1];
const hash = s => { let h = 0; for (const c of String(s)) h = (h * 31 + c.charCodeAt(0)) | 0; return Math.abs(h); };
const coarse = () => matchMedia('(pointer:coarse)').matches;
const nv = c => c + (c === 1 ? ' venda' : ' vendas');
const r2 = n => Math.round(n * 100) / 100;

/* ---------- dados guardados no aparelho ---------- */
const novo = () => ({versao:1, sessao:null, cursor:null, config:{}, produtos:{}, turmas:{}, vendas:{}, fila:[], contador:0, som:true, ultimaSync:0});
let memoriaOk = true;
function carregar() { try { const t = localStorage.getItem(CHAVE); if (t) return {...novo(), ...JSON.parse(t)}; } catch (e) { memoriaOk = false; } return novo(); }
let L = carregar();
function salvar() { try { localStorage.setItem(CHAVE, JSON.stringify(L)); memoriaOk = true; } catch (e) { memoriaOk = false; } }

/* ---------- conversa com o Supabase ---------- */
const CFG = window.CAIXA_SUPABASE || {};
const configurado = () => /^https:\/\/.+/.test(CFG.url || '') && CFG.chave && !/COLE-AQUI/.test(CFG.chave) && !/SEU-PROJETO/.test(CFG.url) || /^http:\/\/(localhost|127\.0\.0\.1)/.test(CFG.url || '');
class ErroRede extends Error {}
class ErroServidor extends Error {}
async function api(fn, args) {
  const headers = {'Content-Type':'application/json', apikey:CFG.chave};
  if (String(CFG.chave).startsWith('eyJ')) headers.Authorization = 'Bearer ' + CFG.chave; // chave "anon" antiga
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 15000);
  let r;
  try { r = await fetch(CFG.url.replace(/\/$/, '') + '/rest/v1/rpc/' + fn, {method:'POST', headers, body:JSON.stringify(args), signal:ctl.signal, cache:'no-store'}); }
  catch (e) { throw new ErroRede('sem conexão'); }
  finally { clearTimeout(t); }
  const txt = await r.text(); let j = null; try { j = txt ? JSON.parse(txt) : null; } catch (e) {}
  if (!r.ok) { if (r.status >= 500 || r.status === 0) throw new ErroRede('servidor indisponível'); throw new ErroServidor((j && (j.message || j.msg)) || ('erro ' + r.status)); }
  return j;
}
const MSG = {CODIGO_INVALIDO:'Código inválido.', SO_GESTOR:'Só o gestor pode fazer isso.', VENDA_INCOMPLETA:'Venda incompleta.', VENDA_NAO_ENCONTRADA:'Venda não encontrada.', FOTO_GRANDE:'Foto grande demais.', PRODUTO_INCOMPLETO:'Produto sem nome.'};
const msgErro = e => e instanceof ErroRede ? 'Sem internet no momento.' : (MSG[e.message] || e.message || 'Erro desconhecido.');

/* ---------- sincronização ---------- */
let estado = 'conectando', ultimoErro = '', rodando = false, timer = null;
const fixaVenda = v => ({...v, total:+v.total || 0});
function aplicarSync(r) {
  if (!r) return;
  let mudou = false;
  if (r.config) { L.config = r.config; mudou = true; }
  for (const p of r.produtos || []) { if (p.removido) delete L.produtos[p.id]; else L.produtos[p.id] = {...p, preco:+p.preco || 0}; mudou = true; }
  for (const t of r.turmas || []) { if (t.removido) delete L.turmas[t.id]; else L.turmas[t.id] = t; mudou = true; }
  const naFila = new Set(L.fila.filter(o => o.tipo === 'cancelar').map(o => o.id));
  for (const v of r.vendas || []) { if (naFila.has(v.id)) continue; L.vendas[v.id] = fixaVenda(v); mudou = true; }
  if (r.papel && L.sessao && r.papel !== L.sessao.papel) { L.sessao.papel = r.papel; mudou = true; }
  L.cursor = r.agora; L.ultimaSync = Date.now();
  return mudou;
}
async function enviarFila() {
  while (L.fila.length) {
    const op = L.fila[0];
    try {
      if (op.tipo === 'venda') { const v = await api('tcc_registrar_venda', {p_codigo:L.sessao.codigo, p_venda:op.venda}); if (v) L.vendas[v.id] = fixaVenda(v); }
      else if (op.tipo === 'cancelar') { const v = await api('tcc_cancelar_venda', {p_codigo:L.sessao.codigo, p_id:op.id, p_caixa:op.caixa}); if (v) L.vendas[v.id] = fixaVenda(v); }
    } catch (e) {
      if (e instanceof ErroRede) throw e;
      if (e.message === 'CODIGO_INVALIDO') throw e;
      // o servidor recusou (ex.: vendedor tentando cancelar venda antiga): desfaz no aparelho e avisa
      if (op.tipo === 'cancelar' && L.vendas[op.id]) { L.vendas[op.id].cancelada = false; delete L.vendas[op.id].pendente; }
      if (op.tipo === 'venda' && L.vendas[op.venda.id]) delete L.vendas[op.venda.id];
      toast((op.tipo === 'venda' ? 'Uma venda foi recusada: ' : 'Cancelamento recusado: ') + msgErro(e));
    }
    L.fila.shift(); salvar();
  }
}
async function ciclo(completo) {
  if (!L.sessao || !configurado()) return;
  if (rodando) { ciclo.denovo = true; return; }
  rodando = true;
  try {
    if (L.fila.length) { estado = 'enviando'; renderStatus(); }
    await enviarFila();
    const desde = completo || !L.cursor ? null : new Date(Date.parse(L.cursor) - 15000).toISOString();
    const r = await api('tcc_sincronizar', {p_codigo:L.sessao.codigo, p_desde:desde});
    if (completo) { L.produtos = {}; L.turmas = {}; const pend = Object.values(L.vendas).filter(v => v.pendente); L.vendas = {}; pend.forEach(v => L.vendas[v.id] = v); }
    const mudou = aplicarSync(r) || completo;
    estado = 'ok'; ultimoErro = ''; salvar();
    if (mudou) render(); else renderStatus();
  } catch (e) {
    if (e instanceof ErroRede) estado = 'offline';
    else if (e.message === 'CODIGO_INVALIDO') { estado = 'erro'; ultimoErro = 'O código da feira mudou. Entre de novo.'; sair(true); }
    else { estado = 'erro'; ultimoErro = msgErro(e); }
    renderStatus();
  } finally {
    rodando = false;
    if (ciclo.denovo) { ciclo.denovo = false; setTimeout(() => ciclo(), 50); }
  }
}
function agendar() {
  clearTimeout(timer);
  const espera = document.hidden ? 15000 : estado === 'offline' ? 5000 : INTERVALO;
  timer = setTimeout(async () => { await ciclo(); agendar(); }, espera);
}
addEventListener('online', () => ciclo());
document.addEventListener('visibilitychange', () => { if (!document.hidden) ciclo(); agendar(); });
addEventListener('beforeunload', e => { if (L.fila.length) { e.preventDefault(); e.returnValue = ''; } });

/* ---------- dados prontos para a tela ---------- */
const produtos = () => Object.values(L.produtos);
const turmasL = () => Object.values(L.turmas);
const vendasL = () => Object.values(L.vendas);
const ativas = vs => vs.filter(v => !v.cancelada);
const soma = vs => r2(vs.reduce((s, v) => s + (+v.total || 0), 0));
const gestor = () => L.sessao && L.sessao.papel === 'gestor';
// Combo: produto que tem "componentes". Cada componente é uma ETAPA:
//   formato novo: {nome:'Bebida', qtd:1, opcoes:[id_guarana, id_agua, ...]}  (o vendedor escolhe)
//   formato antigo: {id:id_cachorro, qtd:1}                                  (item fixo)
const isCombo = p => !!p && Array.isArray(p.componentes) && p.componentes.length > 0;
const nomeDe = id => (L.produtos[id] || {}).nome || 'item removido';
function etapas(p) {
  if (!isCombo(p)) return [];
  return p.componentes.map(c => {
    if (c && Array.isArray(c.opcoes)) return {nome:String(c.nome || 'Item'), qtd:Math.max(1, +c.qtd || 1), opcoes:c.opcoes.filter(id => L.produtos[id] && !isCombo(L.produtos[id]))};
    if (c && c.id) return {nome:nomeDe(c.id), qtd:Math.max(1, +c.qtd || 1), opcoes:L.produtos[c.id] ? [c.id] : []};
    return {nome:'Item', qtd:1, opcoes:[]};
  });
}
const comboQuebrado = p => etapas(p).some(e => !e.opcoes.length);
const precisaEscolher = p => etapas(p).some(e => e.opcoes.length > 1);
// Itens fixos de um combo sem escolha (ex.: sempre 1 cachorro-quente + 1 refrigerante)
const fixos = p => precisaEscolher(p) || comboQuebrado(p) ? [] : etapas(p).map(e => ({id:e.opcoes[0], qtd:e.qtd}));
// Turmas de uma venda (vendas antigas só têm o texto "turma")
const turmasDe = v => Array.isArray(v.turmas) && v.turmas.length ? v.turmas : [v.turma || '—'];
let cart = {}, turmasSel = [], pag = 'Pix', cat = '', editing = null, tipoProd = 'simples', etapasEd = [], fotoTmp = '', wz = null, filtroCx = '', limite = 60, popId = null, sold = {}, vendidosQtd = {};

/* Estoque: quantas unidades de cada produto já saíram (contando as que saíram dentro de combos) */
function calcularSaidas() {
  const saida = {}, qtd = {};
  for (const v of ativas(vendasL())) for (const x of v.itens || []) {
    const q = +x.qtd || 0; qtd[x.id] = (qtd[x.id] || 0) + q;
    const cs = Array.isArray(x.componentes) && x.componentes.length ? x.componentes : fixos(L.produtos[x.id]);
    if (cs.length) for (const c of cs) saida[c.id] = (saida[c.id] || 0) + q * (+c.qtd || 0);
    else saida[x.id] = (saida[x.id] || 0) + q;
  }
  sold = saida; vendidosQtd = qtd;
}
// Carrinho: cada linha tem o produto, a quantidade e, no combo, os itens escolhidos
//   cart[chave] = {pid, q, esc:[{id,qtd}] ou null}
function chaveCart(pid, esc) { return pid + (esc && esc.length ? '|' + esc.map(c => c.id + 'x' + c.qtd).join(',') : ''); }
function addCart(pid, esc) { const k = chaveCart(pid, esc); cart[k] = cart[k] ? {...cart[k], q:cart[k].q + 1} : {pid, q:1, esc:esc && esc.length ? esc : null}; popId = pid; }
const qtdNoCarrinho = pid => Object.values(cart).filter(c => c.pid === pid).reduce((s, c) => s + c.q, 0);
// Unidades de cada produto que a venda em montagem vai usar
function usoCarrinho(extra) {
  const u = {};
  const soma1 = (id, n) => { u[id] = (u[id] || 0) + n; };
  for (const c of Object.values(cart)) {
    if (!L.produtos[c.pid]) continue;
    if (c.esc) c.esc.forEach(x => soma1(x.id, c.q * x.qtd)); else soma1(c.pid, c.q);
  }
  (extra || []).forEach(x => soma1(x.id, x.qtd));
  return u;
}
// Cabe mais 1 desta linha (produto ou combo com escolhas) no estoque?
function cabe(pid, esc, uso) {
  uso = uso || usoCarrinho();
  if (esc && esc.length) return esc.every(x => { const d = disponivel(L.produtos[x.id], uso); return d === null || d >= x.qtd; });
  const d = disponivel(L.produtos[pid], uso); return d === null || d >= 1;
}
const temEstoque = p => p && p.estoque !== null && p.estoque !== undefined && p.estoque !== '';
// Quantos ainda dá para vender (null = sem controle de estoque)
function disponivel(p, uso) {
  uso = uso || {};
  if (!p) return 0;
  if (isCombo(p)) {
    if (comboQuebrado(p)) return 0;
    let m = null;
    for (const e of etapas(p)) {
      let s = 0, livre = false;
      for (const id of e.opcoes) { const d = disponivel(L.produtos[id], uso); if (d === null) { livre = true; break; } s += Math.floor(d / e.qtd); }
      if (!livre) m = m === null ? s : Math.min(m, s);
    }
    return m === null ? null : Math.max(m, 0);
  }
  if (!temEstoque(p)) return null;
  return Math.max(p.estoque - (sold[p.id] || 0) - (uso[p.id] || 0), 0);
}
function cartItems() { return Object.entries(cart).map(([k, c]) => { const p = L.produtos[c.pid]; return p && c.q > 0 ? {k, p, q:c.q, esc:c.esc} : null; }).filter(Boolean); }
const txtEsc = esc => (esc || []).map(x => (x.qtd > 1 ? x.qtd + '× ' : '') + nomeDe(x.id)).join(' + ');
const txtItem = x => `${x.qtd}× ${x.nome}${x.escolha ? ' (' + x.escolha + ')' : ''}`;
function cartTotal() { return r2(cartItems().reduce((s, {p, q}) => s + p.preco * q, 0)); }
const tagUma = t => `<span class="tg${t === FORA ? ' f' : ''}">${esc(t)}</span>`;
const tagT = v => turmasDe(v).map(tagUma).join(' ');
function podeCancelar(v) { if (v.cancelada || !L.sessao) return false; if (gestor()) return true; return v.caixa === L.sessao.caixa && (v.pendente || Date.now() - ms(v) < 9 * 60000); }
const descComp = p => etapas(p).map(e => (e.qtd > 1 ? e.qtd + '× ' : '') + (e.opcoes.length > 1 ? e.nome + ' à escolha' : e.opcoes.length ? nomeDe(e.opcoes[0]) : 'item removido')).join(' + ');
// Foto (ou montagem de fotos) de um produto
const fotoHtml = (id, cls) => { const p = L.produtos[id]; return imgOk(p && p.foto) ? `<img src="${p.foto}" alt=""${cls ? ' class="' + cls + '"' : ''}>` : `<span class="semfoto">${esc((nomeDe(id).trim()[0] || '?').toUpperCase())}</span>`; };
function montagemCombo(p) {
  const es = etapas(p).filter(e => e.opcoes.length);
  if (!es.length || !es.some(e => e.opcoes.some(id => imgOk((L.produtos[id] || {}).foto)))) return '';
  return '<span class="foto mont">' + es.map(e => e.opcoes.length === 1 ? `<span class="mt">${fotoHtml(e.opcoes[0])}</span>` : `<span class="mt multi">${e.opcoes.slice(0, 4).map(id => fotoHtml(id)).join('')}</span>`).join('<i>+</i>') + '</span>';
}

/* ---------- Pix (QR Code estático com valor, padrão do Banco Central) ---------- */
const asc = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9 ]/g, '').toUpperCase().replace(/\s+/g, ' ').trim();
function pixChaveFmt(c) {
  c = c || L.config; const k = String(c.pixChave || '').trim();
  if (!k) return '';
  if ((c.pixTipo || 'cel') === 'cel') { let d = k.replace(/\D/g, ''); if (d.length === 13 && d.startsWith('55')) d = d.slice(2); return d.length === 10 || d.length === 11 ? '+55' + d : ''; }
  if (c.pixTipo === 'cpf') { const d = k.replace(/\D/g, ''); return d.length === 11 || d.length === 14 ? d : ''; }
  if (c.pixTipo === 'email') return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(k) && /^[\x20-\x7e]+$/.test(k) ? k.toLowerCase() : '';
  return /^[0-9a-f-]{32,36}$/i.test(k) ? k.toLowerCase() : '';
}
function crc16(s) { let c = 0xFFFF; for (let i = 0; i < s.length; i++) { c ^= s.charCodeAt(i) << 8; for (let j = 0; j < 8; j++) c = (c & 0x8000) ? ((c << 1) ^ 0x1021) : (c << 1); c &= 0xFFFF; } return c.toString(16).toUpperCase().padStart(4, '0'); }
function pixPayload(valor, c) {
  c = c || L.config;
  const k = pixChaveFmt(c), nome = asc(c.pixNome).slice(0, 25), cid = asc(c.pixCidade || 'Cotia').slice(0, 15);
  if (!k || !nome || !cid) return '';
  const f = (id, v) => id + pad(v.length) + v;
  const p = f('00', '01') + f('26', f('00', 'br.gov.bcb.pix') + f('01', k)) + f('52', '0000') + f('53', '986') + (valor > 0 ? f('54', valor.toFixed(2)) : '') + f('58', 'BR') + f('59', nome) + f('60', cid) + f('62', f('05', '***')) + '6304';
  return p + crc16(p);
}
function qrSvg(t) { try { const q = qrcode(0, 'M'); q.addData(t); q.make(); return q.createSvgTag({cellSize:4, margin:2, scalable:true}); } catch (e) { return ''; } }

/* ---------- som ---------- */
let actx;
function plim() {
  if (!L.som) return;
  try {
    actx = actx || new (window.AudioContext || window.webkitAudioContext)();
    const t = actx.currentTime;
    [[1318.5, 0], [1760, .09], [2637, .18]].forEach(([f, d], i) => {
      const o = actx.createOscillator(), g = actx.createGain();
      o.type = i === 2 ? 'sine' : 'triangle'; o.frequency.value = f;
      g.gain.setValueAtTime(0, t + d); g.gain.linearRampToValueAtTime(i === 2 ? .12 : .22, t + d + .01); g.gain.exponentialRampToValueAtTime(.001, t + d + .5);
      o.connect(g).connect(actx.destination); o.start(t + d); o.stop(t + d + .55);
    });
  } catch (e) {}
}

/* ---------- toast e diálogo ---------- */
let tT;
function toast(msg, act, label) {
  $('#tMsg').textContent = msg; const a = $('#tAct');
  a.hidden = !act; a.textContent = label || 'Desfazer'; a.onclick = act ? () => { act(); $('#toast').hidden = true; } : null;
  $('#toast').hidden = false; clearTimeout(tT); tT = setTimeout(() => $('#toast').hidden = true, act ? 8000 : 3800);
}
function dialogo(titulo, corpoHtml, acoes) {
  $('#dlgT').textContent = titulo; $('#dlgB').innerHTML = corpoHtml;
  const box = $('#dlgA'); box.innerHTML = '';
  (acoes || [{t:'OK'}]).forEach(a => {
    const b = document.createElement('button'); b.type = 'button'; b.className = a.cls || 'btn'; b.textContent = a.t;
    b.onclick = () => { $('#dlg').hidden = true; if (a.fn && a.fn() === false) $('#dlg').hidden = false; };
    box.append(b);
  });
  $('#dlg').hidden = false; setTimeout(() => box.firstChild && box.firstChild.focus(), 50);
}
function baixar(nome, blob) { const u = URL.createObjectURL(blob), a = document.createElement('a'); a.href = u; a.download = nome; document.body.append(a); a.click(); setTimeout(() => { URL.revokeObjectURL(u); a.remove(); }, 5000); }

/* ---------- desenho da tela ---------- */
function renderStatus() {
  const st = $('#st'), n = L.fila.length;
  st.className = 'st' + ({ok:'', enviando:' env', offline:' off', erro:' err', conectando:' env'}[estado] || '');
  let t;
  if (!configurado()) t = 'Falta configurar o Supabase';
  else if (estado === 'offline') t = n ? `Sem internet · ${n} ${n === 1 ? 'venda guardada' : 'vendas guardadas'} aqui, sobem sozinhas` : 'Sem internet · as vendas ficam guardadas aqui';
  else if (estado === 'enviando') t = `Enviando ${nv(n)}…`;
  else if (estado === 'erro') t = 'Erro: ' + ultimoErro;
  else if (estado === 'conectando') t = 'Conectando…';
  else t = 'Ao vivo · todos os caixas';
  $('#stTxt').textContent = t;
  const av = [];
  if (n && estado === 'offline') av.push(`<div class="aviso"><span><b>${nv(n)} esperando internet.</b> Pode continuar vendendo normalmente; não feche esta aba nem limpe o navegador.</span></div>`);
  if (!memoriaOk) av.push('<div class="aviso"><span>Este navegador não está guardando dados (aba anônima?). Use uma aba normal para não perder vendas se a internet cair.</span></div>');
  $('#avisos').innerHTML = av.join('');
  if ($('#conInfo')) $('#conInfo').innerHTML = `${esc(t)}.<br><span class="note">${L.ultimaSync ? 'Última atualização: ' + fH(L.ultimaSync) + ':' + pad(new Date(L.ultimaSync).getSeconds()) : 'Ainda não sincronizou.'}${n ? ' · ' + nv(n) + ' na fila deste aparelho.' : ''}</span>`;
}

function renderTopo() {
  const c = L.config || {}, todas = ativas(vendasL()), tot = soma(todas);
  const meu = L.sessao ? todas.filter(v => v.caixa === L.sessao.caixa) : [];
  $('#evT').textContent = c.titulo || 'Feira do TCC'; $('#evS').textContent = c.sub || '';
  document.title = (c.titulo || 'Feira do TCC') + ' · Etec de Cotia';
  $('#hTotal').textContent = brl(tot);
  $('#hSub').textContent = `${nv(todas.length)}` + (L.sessao ? ` · ${L.sessao.caixa}: ${brl(soma(meu))}` : '');
  const meta = +c.meta || 0; $('#metaBox').hidden = !meta;
  if (meta) {
    const pct = Math.min(100, tot / meta * 100);
    $('#metaTxt').textContent = `Meta da feira: ${brl(meta)}`;
    $('#metaPct').textContent = pct >= 100 ? 'Meta batida!' : Math.floor(pct) + '%';
    $('#metaBar').style.width = pct.toFixed(1) + '%'; $('#metaBox').classList.toggle('ok', pct >= 100);
  }
  document.body.classList.toggle('sem-sessao', !L.sessao);
  document.body.classList.toggle('papel-vendedor', !!L.sessao && !gestor());
  document.body.classList.toggle('papel-gestor', gestor());
}

function renderGrid() {
  const g = $('#grid'), ativosP = produtos().filter(p => p.ativo !== false);
  const cats = [...new Set(ativosP.map(p => (p.categoria || '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'pt'));
  if (cat && !cats.some(c => norm(c) === norm(cat))) cat = '';
  $('#cats').hidden = cats.length < 2;
  $('#cats').innerHTML = cats.length < 2 ? '' : `<button type="button" data-c="" class="${cat ? '' : 'sel'}">Todos</button>` + cats.map(c => `<button type="button" data-c="${esc(c)}" class="${norm(c) === norm(cat) ? 'sel' : ''}">${esc(c)}</button>`).join('');
  if (!ativosP.length) {
    g.innerHTML = L.ultimaSync ? (gestor() ? '<div class="vazio"><b>Mural vazio!</b><p>Cadastre o que vai ser vendido para abrir o caixa.</p><a class="btn" href="#cadastros">Cadastrar produtos</a></div>' : '<div class="vazio"><b>Mural vazio</b><p>O gestor ainda não cadastrou os produtos. Eles aparecem aqui sozinhos assim que forem cadastrados.</p></div>') : '<div class="vazio"><b>Carregando…</b></div>';
    return;
  }
  const q = norm($('#busca').value), uso = usoCarrinho();
  const list = ativosP.filter(p => (!q || norm(p.nome).includes(q)) && (!cat || norm(p.categoria) === norm(cat))).sort((a, b) => (isCombo(b) - isCombo(a)) || byName(a, b));
  g.innerHTML = list.map((p, i) => {
    const n = qtdNoCarrinho(p.id), d = disponivel(p, uso), esgot = d !== null && d <= 0 && !n, total0 = disponivel(p);
    const pouco = d !== null && d > 0 && d <= 5;
    return `<button type="button" class="tag${n ? ' on' : ''}${popId === p.id ? ' pop' : ''}" data-id="${esc(p.id)}" style="--tb:${TAGBG[hash(p.id) % TAGBG.length]};--r:${ROT[i % ROT.length]}deg" ${esgot ? 'disabled' : ''} aria-label="${esc(p.nome)}, ${brl(p.preco)}">`
      + (imgOk(p.foto) ? `<span class="foto"><img src="${p.foto}" alt=""></span>` : isCombo(p) ? montagemCombo(p) : '')
      + (isCombo(p) ? '<span class="cmb">COMBO</span>' : '')
      + `<span class="nm">${esc(p.nome)}</span>`
      + (isCombo(p) ? `<span class="stq">${esc(descComp(p))}</span>` : '')
      + (d !== null && !(total0 !== null && total0 <= 0) ? `<span class="stq${pouco ? ' pouco' : ''}">${pouco ? 'últimas ' + d : 'restam ' + d}</span>` : '')
      + `<span class="pr">${brl(p.preco)}</span>`
      + (total0 !== null && total0 <= 0 && !n ? '<span class="esg">ESGOTADO</span>' : '') + (n ? `<span class="qty">${n}</span>` : '') + '</button>';
  }).join('') || '<div class="vazio"><b>Nada encontrado</b><p>Tente outro nome ou categoria.</p></div>';
  popId = null;
}

function renderTurmasChips() {
  const ts = turmasL(), box = $('#turmas'), many = ts.length > 8; $('#tbusca').hidden = !many;
  turmasSel = turmasSel.filter(t => t === FORA || ts.some(x => x.nome === t));
  const q = many ? norm($('#tbusca').value) : '';
  const list = [...ts].sort(byName).filter(t => !q || norm(t.nome).includes(q) || turmasSel.includes(t.nome));
  box.innerHTML = list.map(t => `<button type="button" data-t="${esc(t.nome)}" class="${turmasSel.includes(t.nome) ? 'sel' : ''}" aria-pressed="${turmasSel.includes(t.nome)}">${esc(t.nome)}</button>`).join('')
    + `<button type="button" data-t="${FORA}" class="fora${turmasSel.includes(FORA) ? ' sel' : ''}" aria-pressed="${turmasSel.includes(FORA)}">De fora / visitante</button>`
    + (!ts.length && gestor() ? '<span class="none">Nenhuma turma ainda. <a href="#cadastros">Cadastrar turmas</a></span>' : '');
}

function renderCart() {
  for (const k in cart) if (!L.produtos[cart[k].pid]) delete cart[k];
  const it = cartItems(), tot = cartTotal();
  $('#fdata').textContent = `nº ${L.contador + 1} · ${L.sessao ? L.sessao.caixa : ''} · ${new Date().toLocaleDateString('pt-BR', {weekday:'short', day:'2-digit', month:'2-digit'})}`;
  $('#itens').innerHTML = it.length ? it.map(({k, p, q, esc:e}) => `<div class="li"><span class="ln">${esc(p.nome)}<small>${e ? '<b>' + esc(txtEsc(e)) + '</b> · ' : ''}${brl(p.preco)} cada</small></span><span class="qc"><button type="button" data-m="${esc(k)}" aria-label="Tirar um ${esc(p.nome)}">−</button><b>${q}</b><button type="button" data-a="${esc(k)}" aria-label="Mais um ${esc(p.nome)}">+</button></span><span class="sub">${brl(p.preco * q)}</span></div>`).join('') : '<p class="emptyc">toque nas etiquetas do mural…</p>';
  $('#total').textContent = brl(tot);
  renderTurmasChips();
  $$('#pag button').forEach(b => b.classList.toggle('sel', b.dataset.p === pag));
  const pb = $('#pixBox'); pb.hidden = pag !== 'Pix';
  if (pag === 'Pix') {
    if (!pixChaveFmt() || !asc(L.config.pixNome)) pb.innerHTML = gestor() ? '<p class="pixcfg">Para mostrar um QR Code com o valor, cadastre a chave Pix em <a href="#ajustes">Ajustes</a>. Usando maquininha, pode ignorar.</p>' : '<p class="pixcfg">Pix pela maquininha: é só registrar a venda.</p>';
    else if (!tot) pb.innerHTML = '<p class="pixcfg">O QR Code do Pix aparece aqui quando houver produtos na venda.</p>';
    else pb.innerHTML = `<div class="pixbox"><button type="button" class="qr" id="qrMini" aria-label="Ampliar QR Code">${qrSvg(pixPayload(tot))}</button><div><p>O cliente lê no app do banco e paga <b>${brl(tot)}</b>. Registre só depois de ver o “Pix realizado”.</p><div class="row"><button type="button" class="ghost" id="qrAmp">Ampliar</button><button type="button" class="ghost" id="qrCop">Copia e cola</button></div></div></div>`;
  }
  $('#trocoBox').hidden = pag !== 'Dinheiro';
  if (pag === 'Dinheiro') {
    const notas = [2, 5, 10, 20, 50, 100].filter(n => n >= tot && tot > 0).slice(0, 4);
    $('#notas').innerHTML = tot > 0 ? `<button type="button" data-n="${tot}">Exato</button>` + notas.filter(n => n !== tot).map(n => `<button type="button" data-n="${n}">R$ ${n}</button>`).join('') : '';
    const rc = num($('#recebido').value);
    $('#troco').textContent = isFinite(rc) && tot ? (rc >= tot ? brl(rc - tot) : 'falta ' + brl(tot - rc)) : '—';
  }
  const falta = []; if (!$('#cliente').value.trim()) falta.push('nome'); if (!turmasSel.length) falta.push('turma'); if (!it.length) falta.push('produtos');
  $('#hint').textContent = falta.length ? 'Falta: ' + falta.join(', ') : 'Tudo certo! Enter ou o botão registram.';
  $('#fin').disabled = !!falta.length;
  const n = it.reduce((s, x) => s + x.q, 0);
  $('#mbTxt').textContent = n ? `${n} ${n > 1 ? 'itens' : 'item'} · ver ficha` : 'Nenhum item'; $('#mbTot').textContent = brl(tot);
}

function renderComboEditor() {
  $$('#ptipo button').forEach(b => b.classList.toggle('sel', b.dataset.tp === tipoProd));
  $('#comboBox').hidden = tipoProd !== 'combo';
  const est = $('#pest'); est.disabled = tipoProd === 'combo'; est.placeholder = tipoProd === 'combo' ? 'vem dos itens' : 'opcional';
  if (tipoProd === 'combo') est.value = '';
  if (tipoProd !== 'combo') return;
  const simples = produtos().filter(p => !isCombo(p) && p.id !== editing).sort(byName);
  if (!simples.length) { $('#comboItens').innerHTML = '<p class="note">Cadastre primeiro os produtos que vão no combo (ex.: cachorro-quente e as bebidas).</p>'; return; }
  $('#comboItens').innerHTML = etapasEd.map((e, i) => `<div class="et"><div class="eth"><span class="etn">${i + 1}.</span><input class="lin" data-en="${i}" value="${esc(e.nome)}" maxlength="20" aria-label="Nome da etapa ${i + 1}" placeholder="ex.: Bebida"><span class="qc" title="Quantidade nesta etapa"><button type="button" data-eq="${i}" data-d="-1" aria-label="Menos">−</button><b>${e.qtd}</b><button type="button" data-eq="${i}" data-d="1" aria-label="Mais">+</button></span>${etapasEd.length > 1 ? `<button type="button" class="ghost" data-er="${i}" aria-label="Remover etapa">×</button>` : ''}</div>
      <div class="etop">${simples.map(p => `<button type="button" data-eo="${i}" data-id="${esc(p.id)}" class="${e.opcoes.includes(p.id) ? 'sel' : ''}" aria-pressed="${e.opcoes.includes(p.id)}">${imgOk(p.foto) ? `<img src="${p.foto}" alt="">` : ''}${esc(p.nome)}</button>`).join('')}</div>
      <p class="note">${e.opcoes.length === 0 ? 'Toque nos produtos que podem ir nesta etapa.' : e.opcoes.length === 1 ? 'Item fixo: vai sempre ' + esc(nomeDe(e.opcoes[0])) + '.' : 'O vendedor vai escolher 1 entre ' + e.opcoes.length + ' opções.'}</p></div>`).join('')
    + '<button type="button" class="ghost" id="etAdd">+ Adicionar etapa</button>';
}

function renderCadastros() {
  const l = produtos().sort((a, b) => (isCombo(a) - isCombo(b)) || byName(a, b));
  $('#plist').innerHTML = l.length ? l.map(p => {
    const d = disponivel(p), info = isCombo(p) ? `Combo: ${esc(descComp(p))}${d !== null ? ' · dá para vender ' + d : ''}` : `${sold[p.id] || 0} saíram${temEstoque(p) ? ' · restam ' + Math.max(p.estoque - (sold[p.id] || 0), 0) + ' de ' + esc(p.estoque) : ''}`;
    return `<div class="prow${p.ativo === false ? ' off' : ''}"><span class="th${isCombo(p) ? ' cb' : ''}">${imgOk(p.foto) ? `<img src="${p.foto}" alt="">` : isCombo(p) ? 'COMBO' : esc((p.nome || '?').trim()[0] || '?')}</span><div class="pinfo"><b>${esc(p.nome)}</b><small>${brl(p.preco)}${p.categoria ? ' · ' + esc(p.categoria) : ''} · ${info}${p.ativo === false ? ' · pausado' : ''}</small></div><div class="acts"><button type="button" class="ghost" data-ed="${esc(p.id)}">Editar</button><button type="button" class="ghost" data-tg="${esc(p.id)}">${p.ativo === false ? 'Ativar' : 'Pausar'}</button><button type="button" class="ghost" data-dp="${esc(p.id)}">Excluir</button></div></div>`;
  }).join('') : '<p class="note" style="padding-top:10px">Nenhum produto cadastrado ainda.</p>';
  $('#catlist').innerHTML = [...new Set(produtos().map(p => p.categoria).filter(Boolean))].map(c => `<option value="${esc(c)}">`).join('');
  const cnt = {}; for (const v of ativas(vendasL())) for (const t of turmasDe(v)) cnt[t] = (cnt[t] || 0) + 1;
  $('#tlist').innerHTML = turmasL().sort(byName).map((t, i) => `<div class="pt" style="--r:${ROT[(i + 3) % ROT.length]}deg"><b>${esc(t.nome)}</b><small>${nv(cnt[t.nome] || 0)}</small><button type="button" data-dt="${esc(t.id)}" aria-label="Remover ${esc(t.nome)}">×</button></div>`).join('')
    + `<div class="pt fx" style="--r:1deg"><b>De fora</b><small>${nv(cnt[FORA] || 0)} · visitantes</small></div>`;
  renderComboEditor();
}

function bars(el, rows, cls) {
  const mx = Math.max(1, ...rows.map(r => r.v));
  el.innerHTML = rows.length ? rows.map(r => `<div class="bar ${cls || ''}"><div class="bl"><span>${esc(r.k)} <span style="color:#666">· ${esc(r.s)}</span></span><b>${brl(r.v)}</b></div><div class="tr"><div class="fl2" style="width:${(r.v / mx * 100).toFixed(1)}%"></div></div></div>`).join('') : '<p class="note">Sem vendas ainda.</p>';
}
const agrupar = (vs, f) => { const m = {}; for (const v of vs) { const k = f(v); m[k] = m[k] || {v:0, c:0}; m[k].v += +v.total || 0; m[k].c++; } return Object.entries(m).sort((a, b) => b[1].v - a[1].v); };
// Por turma: venda com várias turmas é dividida igualmente entre elas
function porTurma(vs) {
  const m = {};
  for (const v of vs) { const ts = turmasDe(v), parte = (+v.total || 0) / ts.length; for (const t of ts) { m[t] = m[t] || {v:0, c:0}; m[t].v += parte; m[t].c++; } }
  return Object.entries(m).map(([k, x]) => [k, {v:r2(x.v), c:x.c}]).sort((a, b) => b[1].v - a[1].v);
}
function porProduto(vs) {
  const pm = {};
  for (const v of vs) for (const x of v.itens || []) { pm[x.nome] = pm[x.nome] || {q:0, v:0}; pm[x.nome].q += +x.qtd || 0; pm[x.nome].v += (+x.qtd || 0) * (+x.preco || 0); }
  return Object.entries(pm).sort((a, b) => b[1].q - a[1].q);
}
function fechamento(vs) {
  const m = {};
  for (const v of vs) { const k = v.caixa || 'sem nome'; m[k] = m[k] || {n:0, Dinheiro:0, Pix:0, 'Cartão':0, total:0}; m[k].n++; m[k][v.pagamento] = (m[k][v.pagamento] || 0) + (+v.total || 0); m[k].total += +v.total || 0; }
  return Object.entries(m).sort((a, b) => a[0].localeCompare(b[0], 'pt', {numeric:true}));
}

function renderRelatorio() {
  const todasCx = vendasL(), caixas = [...new Set(todasCx.map(v => v.caixa).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'pt', {numeric:true}));
  if (filtroCx && !caixas.includes(filtroCx)) filtroCx = '';
  $('#escopo').innerHTML = '<span>Mostrar:</span>' + `<button type="button" data-e="" class="${filtroCx ? '' : 'sel'}">Todos os caixas${caixas.length ? ' (' + caixas.length + ')' : ''}</button>` + caixas.map(c => `<button type="button" data-e="${esc(c)}" class="${filtroCx === c ? 'sel' : ''}">${esc(c)}</button>`).join('') + '<a class="btn cinza" href="#telao" style="margin-left:auto">Abrir telão</a><button class="btn so-gestor" type="button" id="bXls" style="margin-left:0">Exportar Excel</button>';
  const todas = filtroCx ? todasCx.filter(v => v.caixa === filtroCx) : todasCx, vs = ativas(todas), tot = soma(vs), n = vs.length;
  const itn = vs.reduce((s, v) => s + (v.itens || []).reduce((a, x) => a + (+x.qtd || 0), 0), 0);
  $('#lousaT').textContent = filtroCx ? 'Resumo de ' + filtroCx : 'Resumo da feira, ao vivo';
  $('#kTot').textContent = brl(tot); $('#kN').textContent = n; $('#kI').textContent = itn; $('#kM').textContent = brl(n ? tot / n : 0);
  const hm = {}; for (const v of vs) { const h = new Date(ms(v)).getHours(); hm[h] = hm[h] || {v:0, c:0}; hm[h].v += +v.total || 0; hm[h].c++; }
  const hs = Object.keys(hm).map(Number);
  if (!hs.length) $('#hb').innerHTML = '<p style="font-family:var(--mk);opacity:.7;margin:auto">as vendas aparecem aqui, hora a hora…</p>';
  else {
    let a = Math.min(...hs), b = Math.max(...hs); while (b - a < 4) { if (a > 7) a--; else b++; }
    const mx = Math.max(...Object.values(hm).map(x => x.v), 1), cols = [];
    for (let h = a; h <= b; h++) { const x = hm[h] || {v:0, c:0}; cols.push(`<div title="${h}h: ${nv(x.c)}, ${brl(x.v)}"><em>${x.c || ''}</em><i style="height:${(x.v / mx * 100).toFixed(1)}%"></i><span>${h}h</span></div>`); }
    $('#hb').innerHTML = cols.join('');
  }
  const tr = porTurma(vs);
  if (!tr.length) $('#cT').innerHTML = '<p class="note">Sem vendas ainda.</p>';
  else {
    const top = [tr[1], tr[0], tr[2]], cls = ['p2', 'p1', 'p3'], pos = [2, 1, 3];
    $('#cT').innerHTML = '<div class="podio">' + top.map((x, i) => x ? `<div class="pd ${cls[i]}"><span class="md">${pos[i]}º</span><b>${esc(x[0])}</b><small>${brl(x[1].v)}</small><span class="bl3">${pos[i]}</span></div>` : '<div></div>').join('') + '</div><div id="cTr"></div>' + (vs.some(v => turmasDe(v).length > 1) ? '<p class="note">Compras feitas por mais de uma turma são divididas igualmente entre elas.</p>' : '');
    if (tr.length > 3) bars($('#cTr'), tr.slice(3, 10).map(([k, x]) => ({k, v:x.v, s:nv(x.c)})));
  }
  bars($('#cP'), porProduto(vs).slice(0, 8).map(([k, x]) => ({k, v:x.v, s:x.q + ' un.'})));
  bars($('#cG'), agrupar(vs, v => v.pagamento || '—').map(([k, x]) => ({k, v:x.v, s:nv(x.c)})), 'g');
  $('#cXwrap').hidden = !!filtroCx || caixas.length < 2;
  if (!filtroCx && caixas.length > 1) bars($('#cX'), agrupar(vs, v => v.caixa || 'sem nome').map(([k, x]) => ({k, v:x.v, s:nv(x.c)})), 'g');
  // fechamento de caixa
  const fc = fechamento(vs), sm = {n:0, Dinheiro:0, Pix:0, 'Cartão':0, total:0};
  fc.forEach(([, x]) => { for (const k in sm) sm[k] += x[k] || 0; });
  $('#fech').innerHTML = fc.length ? fc.map(([k, x]) => `<tr><td>${esc(k)}</td><td>${x.n}</td><td>${brl(x.Dinheiro)}</td><td>${brl(x.Pix)}</td><td>${brl(x['Cartão'])}</td><td><b>${brl(x.total)}</b></td></tr>`).join('') + (fc.length > 1 ? `<tr class="soma"><td>Total</td><td>${sm.n}</td><td>${brl(sm.Dinheiro)}</td><td>${brl(sm.Pix)}</td><td>${brl(sm['Cartão'])}</td><td>${brl(sm.total)}</td></tr>` : '') : '<tr><td colspan="6" style="text-align:left">Sem vendas ainda.</td></tr>';
  // estoque agora
  const comEst = produtos().filter(p => p.ativo !== false && (temEstoque(p) || (isCombo(p) && disponivel(p) !== null))).sort((a, b) => (isCombo(a) - isCombo(b)) || byName(a, b));
  $('#estq').innerHTML = comEst.length ? comEst.map(p => {
    const d = disponivel(p), totalE = isCombo(p) ? null : +p.estoque, baixo = d !== null && (d <= 5 || (totalE && d / totalE <= .15));
    return `<div class="eq${baixo ? ' baixo' : ''}"><b>${esc(p.nome)}</b><span>${isCombo(p) ? 'dá para vender ' + d : d + ' de ' + totalE}</span>${totalE ? `<div class="tr"><i style="width:${Math.min(100, d / totalE * 100).toFixed(1)}%"></i></div>` : ''}</div>`;
  }).join('') : '<p class="note">Nenhum produto com estoque controlado. Para controlar, preencha o estoque no cadastro do produto.</p>';
  // lista
  const sel = $('#ft'), cur = sel.value, opts = [...new Set([...turmasL().map(x => x.nome), ...todas.flatMap(turmasDe)].filter(Boolean))].sort((a, b) => a.localeCompare(b, 'pt', {numeric:true}));
  sel.innerHTML = '<option value="">Todas as turmas</option>' + opts.map(o => `<option${o === cur ? ' selected' : ''}>${esc(o)}</option>`).join('');
  const q = norm($('#fq').value), ft = sel.value;
  const l = [...todas].sort((a, b) => ms(b) - ms(a)).filter(v => (!ft || turmasDe(v).includes(ft)) && (!q || norm(v.cliente + ' ' + (v.obs || '') + ' ' + (v.caixa || '') + ' ' + (v.itens || []).map(x => x.nome).join(' ')).includes(q)));
  $('#tb').innerHTML = l.length ? l.slice(0, limite).map(v => `<tr class="${v.cancelada ? 'canc' : ''}"><td class="h" data-l="Nº">${esc(v.num || '')}<small class="cx">${esc(v.caixa || '')}</small></td><td class="h" data-l="Hora">${fH(ms(v))}${v.pendente ? '<small class="cx" style="color:#b07a00">enviando…</small>' : ''}</td><td class="cl" data-l="Comprador"><b>${esc(v.cliente)}</b>${v.obs ? `<small>${esc(v.obs)}</small>` : ''}</td><td data-l="Turma">${tagT(v)}</td><td data-l="Itens">${(v.itens || []).map(x => esc(txtItem(x))).join(', ')}</td><td data-l="Pagamento">${esc(v.pagamento)}</td><td class="n" data-l="Total">${brl(v.total)}</td><td>${v.cancelada ? '<small>cancelada</small>' : podeCancelar(v) ? `<button type="button" class="ghost" data-dv="${esc(v.id)}">Cancelar</button>` : ''}</td></tr>`).join('') : `<tr><td colspan="8" class="h">${todas.length ? 'Nenhuma venda com esse filtro.' : 'Nenhuma venda registrada ainda.'}</td></tr>`;
  $('#maisBox').hidden = l.length <= limite;
}

/* ---------- telão (para o público) ---------- */
let ultTotTelao = null;
function renderTelao() {
  if ($('#v-telao').hidden) return;
  const c = L.config || {}, vs = ativas(vendasL()), tot = soma(vs);
  $('#tlT').textContent = c.titulo || 'Feira do TCC';
  const b = $('#tlTot'); b.textContent = brl(tot); b.style.setProperty('--n', b.textContent.length);
  if (ultTotTelao !== null && tot > ultTotTelao) { b.classList.remove('bump'); void b.offsetWidth; b.classList.add('bump'); }
  ultTotTelao = tot;
  const itn = vs.reduce((s, v) => s + (v.itens || []).reduce((a, x) => a + (+x.qtd || 0), 0), 0);
  $('#tlSub').textContent = `${nv(vs.length)} · ${itn} ${itn === 1 ? 'item vendido' : 'itens vendidos'}`;
  const meta = +c.meta || 0; $('#tlMetaBox').hidden = !meta;
  if (meta) { const pct = Math.min(100, tot / meta * 100); $('#tlMetaTxt').textContent = 'Meta: ' + brl(meta); $('#tlMetaPct').textContent = pct >= 100 ? 'Batida!' : Math.floor(pct) + '%'; $('#tlMetaBar').style.width = pct.toFixed(1) + '%'; }
  const row = (i, k, v) => `<div class="tl-row n${i + 1}"><span class="pos">${i + 1}º</span><b>${esc(k)}</b><span>${v}</span></div>`;
  const tr = porTurma(vs).slice(0, 6);
  $('#tlTur').innerHTML = tr.length ? tr.map(([k, x], i) => row(i, k, brl(x.v))).join('') : '<p style="opacity:.7">Esperando a primeira venda…</p>';
  const pr = porProduto(vs).slice(0, 6);
  $('#tlProd').innerHTML = pr.length ? pr.map(([k, x], i) => row(i, k, x.q + ' un.')).join('') : '<p style="opacity:.7">—</p>';
  const ult = [...vs].sort((a, b) => ms(b) - ms(a)).slice(0, 6);
  $('#tlUlt').innerHTML = ult.length ? ult.map(v => `<div class="tl-ult" data-k="${esc(v.id)}"><b>${esc(String(v.cliente).trim().split(/\s+/)[0])}</b> <small>· ${esc(turmasDe(v).join(' + '))} · ${fH(ms(v))}</small><br>${(v.itens || []).map(x => esc(txtItem(x))).join(', ')}</div>`).join('') : '<p style="opacity:.7">—</p>';
}
setInterval(() => { if (!$('#v-telao').hidden) $('#tlHora').textContent = fH(Date.now()); }, 1000);
$('#tlFull').addEventListener('click', () => { try { document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen(); } catch (e) {} });

function renderAjustes() {
  if (!L.sessao) return;
  const c = L.config || {}, ae = document.activeElement;
  const put = (id, v) => { if (ae !== $(id)) $(id).value = v ?? ''; };
  $('#quem').innerHTML = `Você entrou como <b>${gestor() ? 'gestor' : 'vendedor'}</b>.` + (gestor() ? ' Pode cadastrar, cancelar qualquer venda e mudar Pix e meta.' : ' Pode vender e cancelar as próprias vendas por alguns minutos.');
  put('#cxNome', L.sessao.caixa); $('#som').checked = !!L.som;
  put('#etit', c.titulo); put('#esub', c.sub); put('#emeta', c.meta ? String(c.meta).replace('.', ',') : '');
  put('#pxTipo', c.pixTipo || 'cel'); put('#pxChave', c.pixChave); put('#pxNome', c.pixNome); put('#pxCid', c.pixCidade || 'Cotia');
  const pl = pixPayload(0);
  $('#pxPrev').innerHTML = pl ? `<span class="qr">${qrSvg(pl)}</span><p class="note" style="max-width:240px">QR de teste, sem valor fixo. Na venda, o QR já sai com o valor da compra.</p>` : (c.pixChave ? '<p class="note" style="color:var(--bor)"><b>Confira a chave:</b> o formato não bate com o tipo escolhido, ou falta o nome de quem recebe.</p>' : '');
}

function render() { calcularSaidas(); renderTopo(); renderStatus(); if (!L.sessao) return; renderGrid(); renderCart(); renderCadastros(); renderRelatorio(); renderAjustes(); renderTelao(); }

/* ---------- abas ---------- */
function rota() {
  let h = location.hash.slice(1); const ok = ['vender', 'cadastros', 'relatorio', 'ajustes', 'telao'];
  if (!ok.includes(h) || (h === 'cadastros' && !gestor())) h = 'vender';
  $$('.view').forEach(s => s.hidden = s.id !== 'v-' + h);
  $$('.fich a').forEach(a => a.classList.toggle('cur', a.getAttribute('href') === '#' + h));
  document.body.classList.toggle('telao-on', h === 'telao' && !!L.sessao);
  if (h === 'telao') { ultTotTelao = null; renderTelao(); $('#tlHora').textContent = fH(Date.now()); }
  else if (document.fullscreenElement) { try { document.exitFullscreen(); } catch (e) {} }
}
addEventListener('hashchange', () => { rota(); scrollTo(0, 0); });

function arm(btn, fn, label) {
  if (btn.dataset.armed) { fn(); return; }
  btn.dataset.armed = 1; const o = btn.textContent; btn.textContent = label || 'Confirmar?'; btn.classList.add('warn');
  setTimeout(() => { delete btn.dataset.armed; btn.textContent = o; btn.classList.remove('warn'); }, 3000);
}

/* ---------- entrar e sair ---------- */
$('#fLogin').addEventListener('submit', async e => {
  e.preventDefault();
  const cod = $('#lgCod').value.trim(), cx = $('#lgCx').value.trim().slice(0, 30);
  if (!configurado()) { $('#lgErro').textContent = 'O arquivo config.js ainda não tem os dados do Supabase.'; return; }
  if (!cod) { $('#lgErro').textContent = 'Digite o código da feira.'; return; }
  if (!cx) { $('#lgErro').textContent = 'Dê um nome a este caixa (ex.: Caixa 2 – Beto).'; return; }
  $('#lgBtn').disabled = true; $('#lgBtn').textContent = 'Entrando…'; $('#lgErro').textContent = '';
  try {
    const r = await api('tcc_entrar', {p_codigo:cod});
    L.sessao = {codigo:cod, papel:r.papel, caixa:cx}; salvar();
    estado = 'conectando'; rota(); render(); await ciclo(true); agendar();
    toast(r.papel === 'gestor' ? 'Entrou como gestor.' : 'Entrou como vendedor. Boas vendas!');
  } catch (er) { $('#lgErro').textContent = er instanceof ErroRede ? 'Sem internet. Para entrar pela primeira vez, precisa de conexão.' : msgErro(er); }
  finally { $('#lgBtn').disabled = false; $('#lgBtn').textContent = 'Entrar'; }
});
function sair(forcado) {
  const cx = L.sessao ? L.sessao.caixa : '';
  L.sessao = null; salvar(); clearTimeout(timer); document.body.classList.remove('telao-on'); render();
  $('#lgCx').value = cx; $('#lgCod').value = '';
  if (forcado) $('#lgErro').textContent = ultimoErro;
}
function pedirSair() {
  if (L.fila.length) { dialogo('Ainda há vendas na fila', `<p>${nv(L.fila.length)} deste aparelho ainda não subiram para a internet. Elas continuam guardadas e sobem quando alguém entrar de novo neste aparelho.</p>`, [{t:'Sair mesmo assim', fn:() => sair()}, {t:'Ficar', cls:'ghost'}]); return; }
  dialogo('Sair deste caixa?', '<p>Para voltar, é só entrar de novo com o código. As vendas feitas continuam salvas.</p>', [{t:'Sair', fn:() => sair()}, {t:'Ficar', cls:'ghost'}]);
}
$('#bSair').addEventListener('click', pedirSair);
$('#bSairTop').addEventListener('click', pedirSair);

/* ---------- caixa ---------- */
$('#grid').addEventListener('click', e => {
  const b = e.target.closest('.tag'); if (!b) return;
  const p = L.produtos[b.dataset.id]; if (!p) return;
  const d = disponivel(p, usoCarrinho());
  if (d !== null && d <= 0) { toast(isCombo(p) ? 'Acabou um dos itens deste combo.' : 'Acabou o estoque de ' + p.nome + '.'); return; }
  if (isCombo(p) && precisaEscolher(p)) { abrirCombo(p); return; }
  addCart(p.id, isCombo(p) ? fixos(p) : null); renderGrid(); renderCart();
});
$('#cats').addEventListener('click', e => { const b = e.target.closest('button'); if (b) { cat = b.dataset.c; renderGrid(); } });
$('#itens').addEventListener('click', e => {
  const a = e.target.closest('[data-a]'), m = e.target.closest('[data-m]');
  if (a) { const c = cart[a.dataset.a]; if (!c) return; if (!cabe(c.pid, c.esc)) { toast('Não há mais em estoque.'); return; } c.q++; }
  if (m) { const c = cart[m.dataset.m]; if (!c) return; c.q--; if (c.q <= 0) delete cart[m.dataset.m]; }
  renderGrid(); renderCart();
});
$('#turmas').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  const t = b.dataset.t; turmasSel = turmasSel.includes(t) ? turmasSel.filter(x => x !== t) : [...turmasSel, t];
  renderCart();
});
$('#tbusca').addEventListener('input', renderTurmasChips);
$('#pag').addEventListener('click', e => { const b = e.target.closest('button'); if (b) { pag = b.dataset.p; renderCart(); if (pag === 'Dinheiro' && !coarse()) $('#recebido').focus(); } });
$('#notas').addEventListener('click', e => { const b = e.target.closest('[data-n]'); if (b) { $('#recebido').value = String(b.dataset.n).replace('.', ','); renderCart(); } });
$('#pixBox').addEventListener('click', e => {
  const t = cartTotal(), pl = pixPayload(t);
  if (e.target.closest('#qrMini,#qrAmp')) { $('#qrVal').textContent = brl(t); $('#qrBig').innerHTML = qrSvg(pl); $('#qrNome').textContent = 'Recebedor: ' + asc(L.config.pixNome); $('#qrOv').hidden = false; $('#qrOk').focus(); }
  if (e.target.closest('#qrCop')) {
    (navigator.clipboard ? navigator.clipboard.writeText(pl) : Promise.reject()).then(() => toast('Código Pix copiado.'))
      .catch(() => dialogo('Pix copia e cola', `<p class="note">Selecione e copie o código:</p><textarea readonly style="width:100%;min-height:120px;font-size:14px">${esc(pl)}</textarea>`));
  }
});
$('#qrOk').addEventListener('click', () => $('#qrOv').hidden = true);
$('#qrOv').addEventListener('click', e => { if (e.target.id === 'qrOv') $('#qrOv').hidden = true; });
['#cliente', '#recebido'].forEach(s => $(s).addEventListener('input', renderCart));
$('#cliente').addEventListener('keydown', e => { if (e.key === 'Enter' && !$('#fin').disabled) finalizar(); });
$('#busca').addEventListener('input', renderGrid);
function limpa() { cart = {}; turmasSel = []; ['#cliente', '#recebido', '#obs', '#tbusca'].forEach(s => $(s).value = ''); }
$('#limpar').addEventListener('click', () => { limpa(); render(); });
$('#mbar').addEventListener('click', () => $('#rec').scrollIntoView({behavior:'smooth'}));
$('#fin').addEventListener('click', finalizar);
addEventListener('keydown', e => {
  if (e.key === 'Escape') { $('#qrOv').hidden = true; if (!$('#cbOv').hidden) { $('#cbOv').hidden = true; wz = null; } else if (!$('#ov').hidden) fecha(); else $('#dlg').hidden = true; }
  if (e.key === '/' && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName) && !$('#v-vender').hidden) { e.preventDefault(); $('#busca').focus(); }
});

let ultima = null;
function finalizar() {
  const it = cartItems(), tot = cartTotal(), cli = $('#cliente').value.trim();
  if (!it.length || !turmasSel.length || !cli || !L.sessao) return;
  const antes = soma(ativas(vendasL())), meta = +(L.config.meta) || 0;
  const rc = num($('#recebido').value), ts = [...turmasSel];
  L.contador++;
  const v = {id:uid('v'), num:L.contador, caixa:L.sessao.caixa, cliente:cli.slice(0, 120), turma:ts.join(' + '), turmas:ts, obs:$('#obs').value.trim().slice(0, 140), pagamento:pag,
    itens:it.map(({p, q, esc:e}) => ({id:p.id, nome:p.nome, preco:p.preco, qtd:q, ...(e ? {componentes:e.map(c => ({id:c.id, qtd:c.qtd})), escolha:txtEsc(e)} : {})})), total:tot,
    recebido:pag === 'Dinheiro' && isFinite(rc) ? rc : null, em:new Date().toISOString(), cancelada:false};
  L.vendas[v.id] = {...v, pendente:true}; L.fila.push({tipo:'venda', venda:v}); salvar(); plim(); ultima = v.id;
  const bateu = meta && antes < meta && antes + tot >= meta;
  $('#tkN').textContent = v.num;
  $('#tkS').textContent = `${fD(Date.now())} às ${fH(Date.now())} · ${v.caixa}`;
  $('#tkB').innerHTML = `<hr><div class="quem"><span class="cli">${esc(v.cliente)}</span><span>${tagT(v)}</span></div>${v.obs ? `<div style="font-size:14px;color:#555">${esc(v.obs)}</div>` : ''}<hr>`
    + v.itens.map(x => `<div class="ln2"><span>${esc(txtItem(x))}</span><span>${brl(x.qtd * x.preco)}</span></div>`).join('')
    + `<hr><div class="ln2"><b>Total · ${esc(pag)}</b><b>${brl(tot)}</b></div>`
    + (v.recebido !== null && v.recebido >= tot ? `<div class="ln2" style="color:#555"><span>Recebido ${brl(v.recebido)} · troco</span><b>${brl(v.recebido - tot)}</b></div>` : '')
    + (bateu ? '<div class="metaok">Meta da feira batida!</div>' : '');
  $('#ov').hidden = false; $('#tkOk').focus();
  limpa(); render(); ciclo();
  const pb = $('#hTotal'); pb.classList.remove('bump'); void pb.offsetWidth; pb.classList.add('bump');
}
function cancelarVenda(id) {
  const v = L.vendas[id]; if (!v || v.cancelada) return false;
  const i = L.fila.findIndex(o => o.tipo === 'venda' && o.venda.id === id);
  if (i >= 0) { L.fila.splice(i, 1); delete L.vendas[id]; }  // ainda não tinha subido: só tira da fila
  else { v.cancelada = true; v.pendente = true; L.fila.push({tipo:'cancelar', id, caixa:L.sessao.caixa}); }
  salvar(); render(); ciclo(); return true;
}
function fecha() {
  if ($('#ov').hidden) return; $('#ov').hidden = true;
  if (!coarse()) $('#cliente').focus({preventScroll:true}); else $('.mural').scrollIntoView({behavior:'smooth'});
  if (ultima) { const id = ultima; toast('Venda registrada.', () => cancelarVenda(id) && toast('Venda desfeita.')); }
}
$('#tkOk').addEventListener('click', fecha);
$('#ov').addEventListener('click', e => { if (e.target.id === 'ov') fecha(); });

/* ---------- janela "monte o combo": escolha o lanche, escolha a bebida ---------- */
function abrirCombo(p) {
  wz = {pid:p.id, esc:etapas(p).map(e => e.opcoes.length === 1 ? e.opcoes[0] : null), passo:0};
  wz.passo = wz.esc.findIndex(x => x === null); if (wz.passo < 0) wz.passo = wz.esc.length;
  renderCombo(); $('#cbOv').hidden = false;
}
function renderCombo() {
  const p = L.produtos[wz.pid]; if (!p) { $('#cbOv').hidden = true; return; }
  const es = etapas(p), interat = es.map((e, i) => i).filter(i => es[i].opcoes.length > 1);
  $('#cbT').textContent = p.nome;
  $('#cbPassos').innerHTML = interat.map((i, n) => `<li class="${i === wz.passo ? 'cur' : wz.esc[i] ? 'ok' : ''}"><button type="button" data-volta="${i}" ${wz.esc[i] || i === wz.passo ? '' : 'disabled'}>${n + 1}. ${esc(es[i].nome)}${wz.esc[i] && i !== wz.passo ? ': ' + esc(nomeDe(wz.esc[i])) : ''}</button></li>`).join('') + `<li class="${wz.passo >= es.length ? 'cur' : ''}"><span>${interat.length + 1}. Confirmar</span></li>`;
  const escolhidos = (ate) => es.map((e, i) => i < ate && wz.esc[i] ? {id:wz.esc[i], qtd:e.qtd} : null).filter(Boolean);
  if (wz.passo < es.length) {
    const e = es[wz.passo], uso = usoCarrinho(escolhidos(wz.passo));
    $('#cbCorpo').innerHTML = `<h3 class="cbq">Qual ${esc(e.nome.toLowerCase())}?</h3><div class="cbops">` + e.opcoes.map(id => {
      const d = disponivel(L.produtos[id], uso), ok = d === null || d >= e.qtd;
      return `<button type="button" class="cbop" data-op="${esc(id)}" ${ok ? '' : 'disabled'}><span class="ph">${fotoHtml(id)}</span><b>${e.qtd > 1 ? e.qtd + '× ' : ''}${esc(nomeDe(id))}</b><small>${!ok ? 'esgotado' : d === null ? '' : d <= 5 ? 'últimas ' + d : 'restam ' + d}</small></button>`;
    }).join('') + '</div>';
    $('#cbAcoes').innerHTML = '<button type="button" class="ghost" data-cbx>Cancelar</button>';
  } else {
    const fin = escolhidos(es.length);
    $('#cbCorpo').innerHTML = `<div class="cbmont">${fin.map(x => `<figure><span class="ph">${fotoHtml(x.id)}</span><figcaption>${x.qtd > 1 ? x.qtd + '× ' : ''}${esc(nomeDe(x.id))}</figcaption></figure>`).join('<i>+</i>')}</div><p class="cbpr">${esc(p.nome)} · <b>${brl(p.preco)}</b></p>`;
    $('#cbAcoes').innerHTML = '<button type="button" class="big" id="cbAdd">Adicionar à venda</button>' + (interat.length ? '<button type="button" class="ghost" data-volta="' + interat[0] + '">Trocar escolhas</button>' : '') + '<button type="button" class="ghost" data-cbx>Cancelar</button>';
    setTimeout(() => $('#cbAdd') && $('#cbAdd').focus(), 30);
  }
}
$('#cbOv').addEventListener('click', e => {
  if (e.target.id === 'cbOv' || e.target.closest('[data-cbx]')) { $('#cbOv').hidden = true; wz = null; return; }
  const op = e.target.closest('[data-op]'), vt = e.target.closest('[data-volta]');
  const p = L.produtos[wz.pid], es = etapas(p);
  if (op) { wz.esc[wz.passo] = op.dataset.op; let n = wz.passo + 1; while (n < es.length && es[n].opcoes.length === 1) n++; wz.passo = n; renderCombo(); return; }
  if (vt) { wz.passo = +vt.dataset.volta; renderCombo(); return; }
  if (e.target.closest('#cbAdd')) {
    const esc_ = es.map((et, i) => ({id:wz.esc[i], qtd:et.qtd}));
    if (!cabe(p.id, esc_)) { toast('Acabou um dos itens escolhidos.'); return; }
    addCart(p.id, esc_); $('#cbOv').hidden = true; wz = null; renderGrid(); renderCart();
    toast('Combo adicionado: ' + txtEsc(esc_) + '.');
  }
});

/* ---------- cadastros (gestor, precisa de internet) ---------- */
async function acaoGestor(fn, args, okMsg) {
  try { const r = await api(fn, {p_codigo:L.sessao.codigo, ...args}); await ciclo(); if (okMsg) toast(okMsg); return r || true; }
  catch (e) { toast(e instanceof ErroRede ? 'Sem internet: cadastros e ajustes só salvam com conexão.' : msgErro(e)); return null; }
}
function lerFoto(file) {
  return new Promise((res, rej) => {
    const u = URL.createObjectURL(file), img = new Image();
    img.onload = () => {
      const s = Math.min(img.naturalWidth, img.naturalHeight), sx = (img.naturalWidth - s) / 2, sy = (img.naturalHeight - s) / 2, D = 360;
      const c = document.createElement('canvas'); c.width = c.height = D;
      c.getContext('2d').drawImage(img, sx, sy, s, s, 0, 0, D, D);
      URL.revokeObjectURL(u); res(c.toDataURL('image/jpeg', .76));
    };
    img.onerror = () => { URL.revokeObjectURL(u); rej(); };
    img.src = u;
  });
}
function mostraFoto() { $('#pprev').innerHTML = imgOk(fotoTmp) ? `<img src="${fotoTmp}" alt="Foto do produto">` : 'sem foto'; $('#pfotoRm').hidden = !imgOk(fotoTmp); }
$('#pfoto').addEventListener('change', async e => { const f = e.target.files[0]; e.target.value = ''; if (!f) return; try { fotoTmp = await lerFoto(f); mostraFoto(); } catch (er) { toast('Não consegui abrir essa imagem.'); } });
$('#pfotoRm').addEventListener('click', () => { fotoTmp = ''; mostraFoto(); });
$('#ptipo').addEventListener('click', e => {
  const b = e.target.closest('[data-tp]'); if (!b) return;
  tipoProd = b.dataset.tp;
  if (tipoProd === 'combo' && !etapasEd.length) etapasEd = [{nome:'Lanche', qtd:1, opcoes:[]}, {nome:'Bebida', qtd:1, opcoes:[]}];
  renderComboEditor();
});
$('#comboItens').addEventListener('input', e => { const i = e.target.dataset.en; if (i !== undefined && etapasEd[i]) etapasEd[i].nome = e.target.value; });
$('#comboItens').addEventListener('click', e => {
  const o = e.target.closest('[data-eo]'), q = e.target.closest('[data-eq]'), r = e.target.closest('[data-er]');
  if (o) { const et = etapasEd[o.dataset.eo], id = o.dataset.id; et.opcoes = et.opcoes.includes(id) ? et.opcoes.filter(x => x !== id) : [...et.opcoes, id]; }
  else if (q) { const et = etapasEd[q.dataset.eq]; et.qtd = Math.min(Math.max(et.qtd + +q.dataset.d, 1), 10); }
  else if (r) etapasEd.splice(+r.dataset.er, 1);
  else if (e.target.closest('#etAdd')) etapasEd.push({nome:'', qtd:1, opcoes:[]});
  else return;
  renderComboEditor();
});
function resetForm() { editing = null; fotoTmp = ''; tipoProd = 'simples'; etapasEd = []; ['#pnome', '#ppreco', '#pest', '#pcat'].forEach(s => $(s).value = ''); mostraFoto(); $('#ptit').textContent = 'Cadastrar produto'; $('#psave').textContent = 'Cadastrar'; $('#pcancel').hidden = true; renderComboEditor(); }
$('#pcancel').addEventListener('click', resetForm);
$('#pform').addEventListener('submit', async e => {
  e.preventDefault();
  const nome = $('#pnome').value.trim(), preco = num($('#ppreco').value), es = $('#pest').value.trim(), est = es === '' || tipoProd === 'combo' ? null : parseInt(es, 10);
  if (!nome) { toast('Escreva o nome do produto.'); return; }
  if (!isFinite(preco) || preco < 0) { toast('Preço inválido. Use algo como 5,00.'); return; }
  if (tipoProd !== 'combo' && es !== '' && !(est >= 0)) { toast('Estoque precisa ser um número inteiro.'); return; }
  let componentes = [];
  if (tipoProd === 'combo') {
    componentes = etapasEd.map(e => ({nome:String(e.nome || '').trim().slice(0, 20), qtd:e.qtd, opcoes:e.opcoes.filter(id => L.produtos[id])})).filter(e => e.opcoes.length);
    if (!componentes.length) { toast('Toque nos produtos que vão no combo, em cada etapa.'); return; }
    if (componentes.length < etapasEd.length) { toast('Tem etapa sem produto. Escolha os produtos ou remova a etapa (×).'); return; }
    componentes.forEach((e, i) => { if (!e.nome) e.nome = e.opcoes.length === 1 ? nomeDe(e.opcoes[0]) : 'Etapa ' + (i + 1); });
  }
  const old = editing && L.produtos[editing];
  const dados = {id:old ? old.id : uid('p'), nome:nome.slice(0, 60), preco, estoque:est, categoria:$('#pcat').value.trim().slice(0, 24), foto:imgOk(fotoTmp) ? fotoTmp : '', ativo:old ? old.ativo !== false : true, componentes};
  $('#psave').disabled = true;
  const r = await acaoGestor('tcc_salvar_produto', {p_produto:dados}, old ? 'Atualizado em todos os caixas.' : (tipoProd === 'combo' ? 'Combo cadastrado!' : 'Produto cadastrado. Já aparece em todos os caixas!'));
  $('#psave').disabled = false;
  if (r) { resetForm(); $('#pnome').focus(); }
});
$('#plist').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  const id = b.dataset.ed || b.dataset.tg || b.dataset.dp, p = L.produtos[id]; if (!p) return;
  if (b.dataset.ed) {
    editing = id; $('#pnome').value = p.nome; $('#ppreco').value = String(p.preco).replace('.', ','); $('#pest').value = p.estoque ?? ''; $('#pcat').value = p.categoria || '';
    tipoProd = isCombo(p) ? 'combo' : 'simples'; etapasEd = etapas(p).map(e => ({nome:e.nome, qtd:e.qtd, opcoes:[...e.opcoes]}));
    fotoTmp = p.foto || ''; mostraFoto(); $('#ptit').textContent = isCombo(p) ? 'Editar combo' : 'Editar produto'; $('#psave').textContent = 'Salvar'; $('#pcancel').hidden = false; renderComboEditor();
    $('#pform').scrollIntoView({behavior:'smooth'}); $('#pnome').focus({preventScroll:true});
  } else if (b.dataset.tg) acaoGestor('tcc_salvar_produto', {p_produto:{...p, ativo:p.ativo === false}}, p.ativo === false ? 'Produto ativado.' : 'Produto pausado: sai do mural de todos.');
  else {
    const usado = produtos().filter(x => isCombo(x) && x.componentes.some(c => c && (c.id === id || (Array.isArray(c.opcoes) && c.opcoes.includes(id)))));
    if (usado.length) { toast(`Não dá para excluir: faz parte de ${usado.map(x => x.nome).join(', ')}. Edite ou exclua o combo antes.`); return; }
    arm(b, () => acaoGestor('tcc_remover_produto', {p_id:id}, 'Produto excluído. As vendas antigas continuam no relatório.'), 'Excluir mesmo?');
  }
});
$('#tform').addEventListener('submit', async e => {
  e.preventDefault();
  const nomes = [...new Set($('#tnome').value.split(/[,;\n]/).map(s => s.trim()).filter(Boolean))];
  if (!nomes.length) { toast('Escreva as turmas, separadas por vírgula.'); return; }
  const r = await acaoGestor('tcc_adicionar_turmas', {p_nomes:nomes});
  if (r) { $('#tnome').value = ''; toast(r.novas ? (r.novas > 1 ? r.novas + ' turmas cadastradas.' : 'Turma cadastrada.') : 'Essas turmas já existiam.'); }
});
$('#tlist').addEventListener('click', e => { const b = e.target.closest('[data-dt]'); if (b) arm(b, () => acaoGestor('tcc_remover_turma', {p_id:b.dataset.dt}, 'Turma removida. As vendas dela continuam no relatório.'), 'apagar?'); });

/* ---------- relatório ---------- */
$('#escopo').addEventListener('click', e => { const b = e.target.closest('[data-e]'); if (b) { filtroCx = b.dataset.e; limite = 60; renderRelatorio(); } if (e.target.closest('#bXls')) exportarExcel(); });
$('#fq').addEventListener('input', () => { limite = 60; renderRelatorio(); });
$('#ft').addEventListener('change', () => { limite = 60; renderRelatorio(); });
$('#maisBtn').addEventListener('click', () => { limite += 100; renderRelatorio(); });
$('#tb').addEventListener('click', e => { const b = e.target.closest('[data-dv]'); if (b) arm(b, () => cancelarVenda(b.dataset.dv) && toast('Venda cancelada.'), 'Confirmar?'); });

/* ---------- ajustes ---------- */
$('#fAparelho').addEventListener('submit', e => {
  e.preventDefault(); const n = $('#cxNome').value.trim().slice(0, 30);
  if (!n) { toast('O caixa precisa de um nome.'); return; }
  L.sessao.caixa = n; L.som = $('#som').checked; salvar(); render(); toast('Ajustes deste aparelho salvos.');
});
$('#som').addEventListener('change', () => { L.som = $('#som').checked; salvar(); if (L.som) plim(); });
$('#bSync').addEventListener('click', async () => { await ciclo(true); toast(estado === 'ok' ? 'Tudo atualizado.' : 'Não deu para atualizar agora.'); });
$('#fFeira').addEventListener('submit', e => {
  e.preventDefault(); const m = num($('#emeta').value);
  acaoGestor('tcc_salvar_config', {p_dados:{titulo:$('#etit').value.trim().slice(0, 40) || 'Feira do TCC', sub:$('#esub').value.trim().slice(0, 70), meta:isFinite(m) && m > 0 ? m : null}}, 'Salvo para todos os caixas.');
});
$('#fPix').addEventListener('submit', e => {
  e.preventDefault();
  const d = {pixTipo:$('#pxTipo').value, pixChave:$('#pxChave').value.trim().slice(0, 77), pixNome:$('#pxNome').value.trim().slice(0, 25), pixCidade:$('#pxCid').value.trim().slice(0, 15) || 'Cotia'};
  if (d.pixChave && (!pixChaveFmt(d) || !asc(d.pixNome))) { toast('Confira a chave e o nome de quem recebe.'); return; }
  acaoGestor('tcc_salvar_config', {p_dados:d}, 'Pix salvo para todos. Faça um teste de R$ 0,01!');
});
$('#pxTipo').addEventListener('change', () => { $('#pxChave').placeholder = {cel:'(11) 91234-5678', cpf:'só números', email:'nome@email.com', aleat:'chave aleatória do banco'}[$('#pxTipo').value]; });

/* ---------- Excel (gestor) ---------- */
function carregarXLSX() {
  if (window.XLSX) return Promise.resolve();
  return new Promise((res, rej) => { const s = document.createElement('script'); s.src = 'vendor/xlsx.full.min.js'; s.onload = res; s.onerror = rej; document.head.append(s); });
}
async function exportarExcel() {
  const todas = filtroCx ? vendasL().filter(v => v.caixa === filtroCx) : vendasL();
  if (!todas.length) { toast('Ainda não há vendas para exportar.'); return; }
  toast('Montando a planilha…');
  try { await carregarXLSX(); } catch (e) { toast('Não consegui carregar o gerador de Excel.'); return; }
  const X = window.XLSX, vs = ativas(todas).sort((a, b) => ms(a) - ms(b)), canc = todas.filter(v => v.cancelada);
  const linha = v => ({'Nº':v.num || '', 'Caixa':v.caixa || '', 'Data':fD(ms(v)), 'Hora':fH(ms(v)), 'Comprador':v.cliente, 'Turma(s)':turmasDe(v).join(' + '), 'Observação':v.obs || '', 'Itens':(v.itens || []).map(txtItem).join(', '), 'Qtd. itens':(v.itens || []).reduce((a, x) => a + (+x.qtd || 0), 0), 'Pagamento':v.pagamento, 'Total (R$)':+v.total || 0, 'Recebido (R$)':v.recebido == null ? '' : +v.recebido});
  const s1 = vs.map(linha), s2 = [];
  vs.forEach(v => (v.itens || []).forEach(x => s2.push({'Nº venda':v.num || '', 'Caixa':v.caixa || '', 'Data':fD(ms(v)), 'Hora':fH(ms(v)), 'Comprador':v.cliente, 'Turma(s)':turmasDe(v).join(' + '), 'Produto':x.nome, 'Combo de':x.escolha || (Array.isArray(x.componentes) && x.componentes.length ? x.componentes.map(c => c.qtd + 'x ' + nomeDe(c.id)).join(' + ') : ''), 'Qtd.':+x.qtd || 0, 'Preço unit. (R$)':+x.preco || 0, 'Subtotal (R$)':(+x.qtd || 0) * (+x.preco || 0), 'Pagamento':v.pagamento})));
  const tot = soma(vs);
  const bloco = (titulo, arr) => [[], [titulo, 'Vendas', 'Valor (R$)'], ...arr.map(([k, x]) => [k, x.c, x.v])];
  const r3 = [[(L.config.titulo || 'Feira do TCC') + ' · Etec de Cotia'], ['Gerado em', fD(Date.now()) + ' ' + fH(Date.now())], [], ['Total arrecadado', '', tot], ['Número de vendas', vs.length], ['Itens vendidos', s2.reduce((a, r) => a + r['Qtd.'], 0)], ['Vendas canceladas', canc.length],
    [], ['Por produto', 'Qtd.', 'Valor (R$)'], ...porProduto(vs).map(([k, x]) => [k, x.q, x.v]),
    ...bloco('Por turma (compras em grupo divididas igualmente)', porTurma(vs)), ...bloco('Por pagamento', agrupar(vs, v => v.pagamento)), ...bloco('Por caixa', agrupar(vs, v => v.caixa || 'sem nome'))];
  const s5 = fechamento(vs).map(([k, x]) => ({'Caixa':k, 'Vendas':x.n, 'Dinheiro (R$)':r2(x.Dinheiro), 'Pix (R$)':r2(x.Pix), 'Cartão (R$)':r2(x['Cartão']), 'Total (R$)':r2(x.total)}));
  const s6 = produtos().filter(p => !isCombo(p)).sort(byName).map(p => ({'Produto':p.nome, 'Estoque inicial':temEstoque(p) ? +p.estoque : 'sem controle', 'Saíram (inclui combos)':sold[p.id] || 0, 'Restam':temEstoque(p) ? Math.max(p.estoque - (sold[p.id] || 0), 0) : ''}));
  const money = (ws, cols) => { const R = X.utils.decode_range(ws['!ref']); for (let c = R.s.c; c <= R.e.c; c++) { const h = ws[X.utils.encode_cell({r:0, c})]; if (cols ? cols.includes(c) : (h && /R\$/.test(h.v))) for (let r = 1; r <= R.e.r; r++) { const cl = ws[X.utils.encode_cell({r, c})]; if (cl && cl.t === 'n') cl.z = '"R$" #,##0.00'; } } };
  const w1 = X.utils.json_to_sheet(s1), w2 = X.utils.json_to_sheet(s2), w3 = X.utils.aoa_to_sheet(r3), w4 = X.utils.json_to_sheet(canc.length ? canc.map(linha) : [{'Situação':'Nenhuma venda cancelada'}]);
  const w5 = X.utils.json_to_sheet(s5.length ? s5 : [{'Situação':'Sem vendas'}]), w6 = X.utils.json_to_sheet(s6.length ? s6 : [{'Situação':'Sem produtos'}]);
  money(w1); money(w2); money(w3, [2]); if (canc.length) money(w4); if (s5.length) money(w5);
  w1['!cols'] = [{wch:5}, {wch:16}, {wch:11}, {wch:7}, {wch:26}, {wch:18}, {wch:22}, {wch:44}, {wch:10}, {wch:11}, {wch:12}, {wch:13}];
  w2['!cols'] = [{wch:9}, {wch:16}, {wch:11}, {wch:7}, {wch:26}, {wch:18}, {wch:26}, {wch:34}, {wch:6}, {wch:15}, {wch:13}, {wch:11}];
  w3['!cols'] = [{wch:46}, {wch:12}, {wch:14}]; w4['!cols'] = w1['!cols'];
  w5['!cols'] = [{wch:20}, {wch:8}, {wch:14}, {wch:12}, {wch:13}, {wch:13}]; w6['!cols'] = [{wch:26}, {wch:15}, {wch:22}, {wch:10}];
  const wb = X.utils.book_new();
  X.utils.book_append_sheet(wb, w1, 'Vendas'); X.utils.book_append_sheet(wb, w2, 'Itens vendidos'); X.utils.book_append_sheet(wb, w3, 'Resumo');
  X.utils.book_append_sheet(wb, w5, 'Fechamento'); X.utils.book_append_sheet(wb, w6, 'Estoque'); X.utils.book_append_sheet(wb, w4, 'Canceladas');
  baixar(`vendas-tcc-etec-cotia-${hojeISO()}.xlsx`, new Blob([X.write(wb, {bookType:'xlsx', type:'array'})], {type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'}));
  toast('Planilha do Excel baixada.');
}

/* ---------- começo ---------- */
if (!configurado()) $('#lgErro').textContent = 'Falta colocar os dados do Supabase no arquivo config.js.';
if (L.sessao) $('#lgCx').value = L.sessao.caixa;
rota(); render();
if (L.sessao) { ciclo(); agendar(); }
// Quando sair uma versão nova do site, recarrega sozinho (uma vez) para usar a nova
if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol) && !/localhost|127\.0\.0\.1/.test(location.hostname)) {
  const tinhaVersao = !!navigator.serviceWorker.controller;
  let recarregou = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (tinhaVersao && !recarregou && !L.fila.length) { recarregou = true; location.reload(); } });
  navigator.serviceWorker.register('sw.js').then(r => r.update()).catch(() => {});
}
try { navigator.storage && navigator.storage.persist && navigator.storage.persist(); } catch (e) {}
})();
