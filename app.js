/* =====================================================================
   Caixa AO VIVO da Feira do TCC — Etec de Cotia
   - Todos os aparelhos falam com o mesmo banco (Supabase).
   - A cada 3 segundos o caixa busca o que mudou: vendas, produtos, turmas.
   - Se a internet cair, as vendas ficam numa "fila" no aparelho e sobem
     sozinhas quando ela voltar (sem duplicar).
   - Código de VENDEDOR: vende e vê o relatório.
     Código de GESTOR: também cadastra, cancela qualquer venda, ajusta Pix e meta.
   ===================================================================== */
'use strict';
(() => {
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
function aplicarSync(r) {
  if (!r) return;
  let mudou = false;
  if (r.config) { L.config = r.config; mudou = true; }
  for (const p of r.produtos || []) { if (p.removido) delete L.produtos[p.id]; else L.produtos[p.id] = {...p, preco:+p.preco || 0}; mudou = true; }
  for (const t of r.turmas || []) { if (t.removido) delete L.turmas[t.id]; else L.turmas[t.id] = t; mudou = true; }
  const naFila = new Set(L.fila.filter(o => o.tipo === 'cancelar').map(o => o.id));
  for (const v of r.vendas || []) { if (naFila.has(v.id)) continue; L.vendas[v.id] = {...v, total:+v.total || 0}; mudou = true; }
  if (r.papel && L.sessao && r.papel !== L.sessao.papel) { L.sessao.papel = r.papel; mudou = true; }
  L.cursor = r.agora; L.ultimaSync = Date.now();
  return mudou;
}
async function enviarFila() {
  while (L.fila.length) {
    const op = L.fila[0];
    try {
      if (op.tipo === 'venda') { const v = await api('tcc_registrar_venda', {p_codigo:L.sessao.codigo, p_venda:op.venda}); if (v) L.vendas[v.id] = {...v, total:+v.total || 0}; }
      else if (op.tipo === 'cancelar') { const v = await api('tcc_cancelar_venda', {p_codigo:L.sessao.codigo, p_id:op.id, p_caixa:op.caixa}); if (v) L.vendas[v.id] = {...v, total:+v.total || 0}; }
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
const soma = vs => Math.round(vs.reduce((s, v) => s + (+v.total || 0), 0) * 100) / 100;
const gestor = () => L.sessao && L.sessao.papel === 'gestor';
let cart = {}, turma = '', pag = 'Pix', cat = '', editing = null, fotoTmp = '', filtroCx = '', limite = 60, popId = null, sold = {};
function vendidos() { const m = {}; for (const v of ativas(vendasL())) for (const x of v.itens || []) m[x.id] = (m[x.id] || 0) + (+x.qtd || 0); return m; }
function restam(p) { if (p.estoque === null || p.estoque === undefined || p.estoque === '') return null; return p.estoque - (sold[p.id] || 0); }
function cartItems() { return Object.entries(cart).map(([id, q]) => { const p = L.produtos[id]; return p && q > 0 ? {p, q} : null; }).filter(Boolean); }
function cartTotal() { return Math.round(cartItems().reduce((s, {p, q}) => s + p.preco * q, 0) * 100) / 100; }
const tagT = t => `<span class="tg${t === FORA ? ' f' : ''}">${esc(t)}</span>`;
function podeCancelar(v) { if (v.cancelada || !L.sessao) return false; if (gestor()) return true; return v.caixa === L.sessao.caixa && (v.pendente || Date.now() - ms(v) < 9 * 60000); }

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
  const q = norm($('#busca').value);
  const list = ativosP.filter(p => (!q || norm(p.nome).includes(q)) && (!cat || norm(p.categoria) === norm(cat))).sort(byName);
  g.innerHTML = list.map((p, i) => {
    const r = restam(p), n = cart[p.id] || 0, off = r !== null && r <= 0 && !n;
    return `<button type="button" class="tag${n ? ' on' : ''}${popId === p.id ? ' pop' : ''}" data-id="${esc(p.id)}" style="--tb:${TAGBG[hash(p.id) % TAGBG.length]};--r:${ROT[i % ROT.length]}deg" ${off ? 'disabled' : ''} aria-label="${esc(p.nome)}, ${brl(p.preco)}">`
      + (imgOk(p.foto) ? `<span class="foto"><img src="${p.foto}" alt=""></span>` : '')
      + `<span class="nm">${esc(p.nome)}</span>${r !== null && !off ? `<span class="stq">restam ${Math.max(r - n, 0)}</span>` : ''}<span class="pr">${brl(p.preco)}</span>`
      + (off ? '<span class="esg">ESGOTADO</span>' : '') + (n ? `<span class="qty">${n}</span>` : '') + '</button>';
  }).join('') || '<div class="vazio"><b>Nada encontrado</b><p>Tente outro nome ou categoria.</p></div>';
  popId = null;
}

function renderTurmasChips() {
  const ts = turmasL(), box = $('#turmas'), many = ts.length > 8; $('#tbusca').hidden = !many;
  if (turma && turma !== FORA && !ts.some(t => t.nome === turma)) turma = '';
  const q = many ? norm($('#tbusca').value) : '';
  const list = [...ts].sort(byName).filter(t => !q || norm(t.nome).includes(q) || t.nome === turma);
  box.innerHTML = list.map(t => `<button type="button" data-t="${esc(t.nome)}" class="${turma === t.nome ? 'sel' : ''}">${esc(t.nome)}</button>`).join('')
    + `<button type="button" data-t="${FORA}" class="fora${turma === FORA ? ' sel' : ''}">De fora / visitante</button>`
    + (!ts.length && gestor() ? '<span class="none">Nenhuma turma ainda. <a href="#cadastros">Cadastrar turmas</a></span>' : '');
}

function renderCart() {
  for (const id in cart) if (!L.produtos[id]) delete cart[id];
  const it = cartItems(), tot = cartTotal();
  $('#fdata').textContent = `nº ${L.contador + 1} · ${L.sessao ? L.sessao.caixa : ''} · ${new Date().toLocaleDateString('pt-BR', {weekday:'short', day:'2-digit', month:'2-digit'})}`;
  $('#itens').innerHTML = it.length ? it.map(({p, q}) => `<div class="li"><span class="ln">${esc(p.nome)}<small>${brl(p.preco)} cada</small></span><span class="qc"><button type="button" data-m="${esc(p.id)}" aria-label="Tirar um ${esc(p.nome)}">−</button><b>${q}</b><button type="button" data-a="${esc(p.id)}" aria-label="Mais um ${esc(p.nome)}">+</button></span><span class="sub">${brl(p.preco * q)}</span></div>`).join('') : '<p class="emptyc">toque nas etiquetas do mural…</p>';
  $('#total').textContent = brl(tot);
  renderTurmasChips();
  $$('#pag button').forEach(b => b.classList.toggle('sel', b.dataset.p === pag));
  const pb = $('#pixBox'); pb.hidden = pag !== 'Pix';
  if (pag === 'Pix') {
    if (!pixChaveFmt() || !asc(L.config.pixNome)) pb.innerHTML = gestor() ? '<p class="pixcfg">Cadastre a chave Pix em <a href="#ajustes">Ajustes</a> para mostrar o QR Code com o valor da compra.</p>' : '<p class="pixcfg">O QR Code aparece quando o gestor cadastrar a chave Pix.</p>';
    else if (!tot) pb.innerHTML = '<p class="pixcfg">O QR Code do Pix aparece aqui quando houver produtos na venda.</p>';
    else pb.innerHTML = `<div class="pixbox"><button type="button" class="qr" id="qrMini" aria-label="Ampliar QR Code">${qrSvg(pixPayload(tot))}</button><div><p>O cliente lê no app do banco e paga <b>${brl(tot)}</b>.</p><div class="row"><button type="button" class="ghost" id="qrAmp">Ampliar</button><button type="button" class="ghost" id="qrCop">Copia e cola</button></div></div></div>`;
  }
  $('#trocoBox').hidden = pag !== 'Dinheiro';
  if (pag === 'Dinheiro') {
    const notas = [2, 5, 10, 20, 50, 100].filter(n => n >= tot && tot > 0).slice(0, 4);
    $('#notas').innerHTML = tot > 0 ? `<button type="button" data-n="${tot}">Exato</button>` + notas.filter(n => n !== tot).map(n => `<button type="button" data-n="${n}">R$ ${n}</button>`).join('') : '';
    const rc = num($('#recebido').value);
    $('#troco').textContent = isFinite(rc) && tot ? (rc >= tot ? brl(rc - tot) : 'falta ' + brl(tot - rc)) : '—';
  }
  const falta = []; if (!$('#cliente').value.trim()) falta.push('nome'); if (!turma) falta.push('turma'); if (!it.length) falta.push('produtos');
  $('#hint').textContent = falta.length ? 'Falta: ' + falta.join(', ') : 'Tudo certo! Enter ou o botão registram.';
  $('#fin').disabled = !!falta.length;
  const n = it.reduce((s, x) => s + x.q, 0);
  $('#mbTxt').textContent = n ? `${n} ${n > 1 ? 'itens' : 'item'} · ver ficha` : 'Nenhum item'; $('#mbTot').textContent = brl(tot);
}

function renderCadastros() {
  const l = produtos().sort(byName);
  $('#plist').innerHTML = l.length ? l.map(p => { const r = restam(p); return `<div class="prow${p.ativo === false ? ' off' : ''}"><span class="th">${imgOk(p.foto) ? `<img src="${p.foto}" alt="">` : esc((p.nome || '?').trim()[0] || '?')}</span><div class="pinfo"><b>${esc(p.nome)}</b><small>${brl(p.preco)}${p.categoria ? ' · ' + esc(p.categoria) : ''} · ${sold[p.id] || 0} vendidos${r !== null ? ' · restam ' + Math.max(r, 0) + ' de ' + esc(p.estoque) : ''}${p.ativo === false ? ' · pausado' : ''}</small></div><div class="acts"><button type="button" class="ghost" data-ed="${esc(p.id)}">Editar</button><button type="button" class="ghost" data-tg="${esc(p.id)}">${p.ativo === false ? 'Ativar' : 'Pausar'}</button><button type="button" class="ghost" data-dp="${esc(p.id)}">Excluir</button></div></div>`; }).join('') : '<p class="note" style="padding-top:10px">Nenhum produto cadastrado ainda.</p>';
  $('#catlist').innerHTML = [...new Set(produtos().map(p => p.categoria).filter(Boolean))].map(c => `<option value="${esc(c)}">`).join('');
  const cnt = {}; for (const v of ativas(vendasL())) cnt[v.turma] = (cnt[v.turma] || 0) + 1;
  $('#tlist').innerHTML = turmasL().sort(byName).map((t, i) => `<div class="pt" style="--r:${ROT[(i + 3) % ROT.length]}deg"><b>${esc(t.nome)}</b><small>${nv(cnt[t.nome] || 0)}</small><button type="button" data-dt="${esc(t.id)}" aria-label="Remover ${esc(t.nome)}">×</button></div>`).join('')
    + `<div class="pt fx" style="--r:1deg"><b>De fora</b><small>${nv(cnt[FORA] || 0)} · visitantes</small></div>`;
}

function bars(el, rows, cls) {
  const mx = Math.max(1, ...rows.map(r => r.v));
  el.innerHTML = rows.length ? rows.map(r => `<div class="bar ${cls || ''}"><div class="bl"><span>${esc(r.k)} <span style="color:#666">· ${esc(r.s)}</span></span><b>${brl(r.v)}</b></div><div class="tr"><div class="fl2" style="width:${(r.v / mx * 100).toFixed(1)}%"></div></div></div>`).join('') : '<p class="note">Sem vendas ainda.</p>';
}
const agrupar = (vs, f) => { const m = {}; for (const v of vs) { const k = f(v); m[k] = m[k] || {v:0, c:0}; m[k].v += +v.total || 0; m[k].c++; } return Object.entries(m).sort((a, b) => b[1].v - a[1].v); };

function renderRelatorio() {
  const todasCx = vendasL(), caixas = [...new Set(todasCx.map(v => v.caixa).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'pt', {numeric:true}));
  if (filtroCx && !caixas.includes(filtroCx)) filtroCx = '';
  $('#escopo').innerHTML = '<span>Mostrar:</span>' + `<button type="button" data-e="" class="${filtroCx ? '' : 'sel'}">Todos os caixas${caixas.length ? ' (' + caixas.length + ')' : ''}</button>` + caixas.map(c => `<button type="button" data-e="${esc(c)}" class="${filtroCx === c ? 'sel' : ''}">${esc(c)}</button>`).join('') + '<button class="btn so-gestor" type="button" id="bXls">Exportar Excel</button>';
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
  const tr = agrupar(vs, v => v.turma || '—');
  if (!tr.length) $('#cT').innerHTML = '<p class="note">Sem vendas ainda.</p>';
  else {
    const top = [tr[1], tr[0], tr[2]], cls = ['p2', 'p1', 'p3'], pos = [2, 1, 3];
    $('#cT').innerHTML = '<div class="podio">' + top.map((x, i) => x ? `<div class="pd ${cls[i]}"><span class="md">${pos[i]}º</span><b>${esc(x[0])}</b><small>${brl(x[1].v)}</small><span class="bl3">${pos[i]}</span></div>` : '<div></div>').join('') + '</div><div id="cTr"></div>';
    if (tr.length > 3) bars($('#cTr'), tr.slice(3, 10).map(([k, x]) => ({k, v:x.v, s:nv(x.c)})));
  }
  const pm = {}; for (const v of vs) for (const x of v.itens || []) { pm[x.nome] = pm[x.nome] || {q:0, v:0}; pm[x.nome].q += +x.qtd || 0; pm[x.nome].v += (+x.qtd || 0) * (+x.preco || 0); }
  bars($('#cP'), Object.entries(pm).sort((a, b) => b[1].q - a[1].q).slice(0, 8).map(([k, x]) => ({k, v:x.v, s:x.q + ' un.'})));
  bars($('#cG'), agrupar(vs, v => v.pagamento || '—').map(([k, x]) => ({k, v:x.v, s:nv(x.c)})), 'g');
  $('#cXwrap').hidden = !!filtroCx || caixas.length < 2;
  if (!filtroCx && caixas.length > 1) bars($('#cX'), agrupar(vs, v => v.caixa || 'sem nome').map(([k, x]) => ({k, v:x.v, s:nv(x.c)})), 'g');
  const sel = $('#ft'), cur = sel.value, opts = [...new Set([...turmasL().map(x => x.nome), ...todas.map(v => v.turma)].filter(Boolean))].sort((a, b) => a.localeCompare(b, 'pt', {numeric:true}));
  sel.innerHTML = '<option value="">Todas as turmas</option>' + opts.map(o => `<option${o === cur ? ' selected' : ''}>${esc(o)}</option>`).join('');
  const q = norm($('#fq').value), ft = sel.value;
  const l = [...todas].sort((a, b) => ms(b) - ms(a)).filter(v => (!ft || v.turma === ft) && (!q || norm(v.cliente + ' ' + (v.obs || '') + ' ' + (v.caixa || '') + ' ' + (v.itens || []).map(x => x.nome).join(' ')).includes(q)));
  $('#tb').innerHTML = l.length ? l.slice(0, limite).map(v => `<tr class="${v.cancelada ? 'canc' : ''}"><td class="h" data-l="Nº">${esc(v.num || '')}<small class="cx">${esc(v.caixa || '')}</small></td><td class="h" data-l="Hora">${fH(ms(v))}${v.pendente ? '<small class="cx" style="color:#b07a00">enviando…</small>' : ''}</td><td class="cl" data-l="Comprador"><b>${esc(v.cliente)}</b>${v.obs ? `<small>${esc(v.obs)}</small>` : ''}</td><td data-l="Turma">${tagT(v.turma)}</td><td data-l="Itens">${(v.itens || []).map(x => esc(x.qtd) + '× ' + esc(x.nome)).join(', ')}</td><td data-l="Pagamento">${esc(v.pagamento)}</td><td class="n" data-l="Total">${brl(v.total)}</td><td>${v.cancelada ? '<small>cancelada</small>' : podeCancelar(v) ? `<button type="button" class="ghost" data-dv="${esc(v.id)}">Cancelar</button>` : ''}</td></tr>`).join('') : `<tr><td colspan="8" class="h">${todas.length ? 'Nenhuma venda com esse filtro.' : 'Nenhuma venda registrada ainda.'}</td></tr>`;
  $('#maisBox').hidden = l.length <= limite;
}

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

function render() { sold = vendidos(); renderTopo(); renderStatus(); if (!L.sessao) return; renderGrid(); renderCart(); renderCadastros(); renderRelatorio(); renderAjustes(); }

/* ---------- abas ---------- */
function rota() {
  let h = location.hash.slice(1); const ok = ['vender', 'cadastros', 'relatorio', 'ajustes'];
  if (!ok.includes(h) || (h === 'cadastros' && !gestor())) h = 'vender';
  $$('.view').forEach(s => s.hidden = s.id !== 'v-' + h);
  $$('.fich a').forEach(a => a.classList.toggle('cur', a.getAttribute('href') === '#' + h));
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
  L.sessao = null; salvar(); clearTimeout(timer); render();
  $('#lgCx').value = cx; $('#lgCod').value = '';
  if (forcado) $('#lgErro').textContent = ultimoErro;
}
$('#bSair').addEventListener('click', () => {
  if (L.fila.length) { dialogo('Ainda há vendas na fila', `<p>${nv(L.fila.length)} deste aparelho ainda não subiram para a internet. Elas continuam guardadas e sobem quando alguém entrar de novo neste aparelho.</p>`, [{t:'Sair mesmo assim', fn:() => sair()}, {t:'Ficar', cls:'ghost'}]); return; }
  sair();
});

/* ---------- caixa ---------- */
$('#grid').addEventListener('click', e => {
  const b = e.target.closest('.tag'); if (!b) return;
  const p = L.produtos[b.dataset.id]; if (!p) return;
  const r = restam(p), n = cart[p.id] || 0;
  if (r !== null && n >= r) { toast('Acabou o estoque de ' + p.nome + '.'); return; }
  cart[p.id] = n + 1; popId = p.id; renderGrid(); renderCart();
});
$('#cats').addEventListener('click', e => { const b = e.target.closest('button'); if (b) { cat = b.dataset.c; renderGrid(); } });
$('#itens').addEventListener('click', e => {
  const a = e.target.closest('[data-a]'), m = e.target.closest('[data-m]');
  if (a) { const p = L.produtos[a.dataset.a], r = p && restam(p); if (r !== null && cart[a.dataset.a] >= r) { toast('Não há mais em estoque.'); return; } cart[a.dataset.a]++; }
  if (m) { cart[m.dataset.m]--; if (cart[m.dataset.m] <= 0) delete cart[m.dataset.m]; }
  renderGrid(); renderCart();
});
$('#turmas').addEventListener('click', e => { const b = e.target.closest('button'); if (b) { turma = turma === b.dataset.t ? '' : b.dataset.t; renderCart(); } });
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
function limpa() { cart = {}; turma = ''; ['#cliente', '#recebido', '#obs', '#tbusca'].forEach(s => $(s).value = ''); }
$('#limpar').addEventListener('click', () => { limpa(); render(); });
$('#mbar').addEventListener('click', () => $('#rec').scrollIntoView({behavior:'smooth'}));
$('#fin').addEventListener('click', finalizar);
addEventListener('keydown', e => {
  if (e.key === 'Escape') { $('#qrOv').hidden = true; if (!$('#ov').hidden) fecha(); else $('#dlg').hidden = true; }
  if (e.key === '/' && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName) && !$('#v-vender').hidden) { e.preventDefault(); $('#busca').focus(); }
});

let ultima = null;
function finalizar() {
  const it = cartItems(), tot = cartTotal(), cli = $('#cliente').value.trim();
  if (!it.length || !turma || !cli || !L.sessao) return;
  const antes = soma(ativas(vendasL())), meta = +(L.config.meta) || 0;
  const rc = num($('#recebido').value);
  L.contador++;
  const v = {id:uid('v'), num:L.contador, caixa:L.sessao.caixa, cliente:cli.slice(0, 120), turma, obs:$('#obs').value.trim().slice(0, 140), pagamento:pag,
    itens:it.map(({p, q}) => ({id:p.id, nome:p.nome, preco:p.preco, qtd:q})), total:tot,
    recebido:pag === 'Dinheiro' && isFinite(rc) ? rc : null, em:new Date().toISOString(), cancelada:false};
  L.vendas[v.id] = {...v, pendente:true}; L.fila.push({tipo:'venda', venda:v}); salvar(); plim(); ultima = v.id;
  const bateu = meta && antes < meta && antes + tot >= meta;
  $('#tkN').textContent = v.num;
  $('#tkS').textContent = `${fD(Date.now())} às ${fH(Date.now())} · ${v.caixa}`;
  $('#tkB').innerHTML = `<hr><div class="quem"><span class="cli">${esc(v.cliente)}</span>${tagT(v.turma)}</div>${v.obs ? `<div style="font-size:14px;color:#555">${esc(v.obs)}</div>` : ''}<hr>`
    + v.itens.map(x => `<div class="ln2"><span>${x.qtd}× ${esc(x.nome)}</span><span>${brl(x.qtd * x.preco)}</span></div>`).join('')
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
function resetForm() { editing = null; fotoTmp = ''; ['#pnome', '#ppreco', '#pest', '#pcat'].forEach(s => $(s).value = ''); mostraFoto(); $('#ptit').textContent = 'Cadastrar produto'; $('#psave').textContent = 'Cadastrar'; $('#pcancel').hidden = true; }
$('#pcancel').addEventListener('click', resetForm);
$('#pform').addEventListener('submit', async e => {
  e.preventDefault();
  const nome = $('#pnome').value.trim(), preco = num($('#ppreco').value), es = $('#pest').value.trim(), est = es === '' ? null : parseInt(es, 10);
  if (!nome) { toast('Escreva o nome do produto.'); return; }
  if (!isFinite(preco) || preco < 0) { toast('Preço inválido. Use algo como 5,00.'); return; }
  if (es !== '' && !(est >= 0)) { toast('Estoque precisa ser um número inteiro.'); return; }
  const old = editing && L.produtos[editing];
  const dados = {id:old ? old.id : uid('p'), nome:nome.slice(0, 60), preco, estoque:est, categoria:$('#pcat').value.trim().slice(0, 24), foto:imgOk(fotoTmp) ? fotoTmp : '', ativo:old ? old.ativo !== false : true};
  $('#psave').disabled = true;
  const r = await acaoGestor('tcc_salvar_produto', {p_produto:dados}, old ? 'Produto atualizado em todos os caixas.' : 'Produto cadastrado. Já aparece em todos os caixas!');
  $('#psave').disabled = false;
  if (r) { resetForm(); $('#pnome').focus(); }
});
$('#plist').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  const id = b.dataset.ed || b.dataset.tg || b.dataset.dp, p = L.produtos[id]; if (!p) return;
  if (b.dataset.ed) {
    editing = id; $('#pnome').value = p.nome; $('#ppreco').value = String(p.preco).replace('.', ','); $('#pest').value = p.estoque ?? ''; $('#pcat').value = p.categoria || '';
    fotoTmp = p.foto || ''; mostraFoto(); $('#ptit').textContent = 'Editar produto'; $('#psave').textContent = 'Salvar'; $('#pcancel').hidden = false;
    $('#pform').scrollIntoView({behavior:'smooth'}); $('#pnome').focus({preventScroll:true});
  } else if (b.dataset.tg) acaoGestor('tcc_salvar_produto', {p_produto:{...p, ativo:p.ativo === false}}, p.ativo === false ? 'Produto ativado.' : 'Produto pausado: sai do mural de todos.');
  else arm(b, () => acaoGestor('tcc_remover_produto', {p_id:id}, 'Produto excluído. As vendas antigas continuam no relatório.'), 'Excluir mesmo?');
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
  const linha = v => ({'Nº':v.num || '', 'Caixa':v.caixa || '', 'Data':fD(ms(v)), 'Hora':fH(ms(v)), 'Comprador':v.cliente, 'Turma':v.turma, 'Observação':v.obs || '', 'Itens':(v.itens || []).map(x => x.qtd + 'x ' + x.nome).join(', '), 'Qtd. itens':(v.itens || []).reduce((a, x) => a + (+x.qtd || 0), 0), 'Pagamento':v.pagamento, 'Total (R$)':+v.total || 0, 'Recebido (R$)':v.recebido == null ? '' : +v.recebido});
  const s1 = vs.map(linha), s2 = [];
  vs.forEach(v => (v.itens || []).forEach(x => s2.push({'Nº venda':v.num || '', 'Caixa':v.caixa || '', 'Data':fD(ms(v)), 'Hora':fH(ms(v)), 'Comprador':v.cliente, 'Turma':v.turma, 'Produto':x.nome, 'Qtd.':+x.qtd || 0, 'Preço unit. (R$)':+x.preco || 0, 'Subtotal (R$)':(+x.qtd || 0) * (+x.preco || 0), 'Pagamento':v.pagamento})));
  const tot = soma(vs), pm = {};
  s2.forEach(r => { pm[r.Produto] = pm[r.Produto] || [0, 0]; pm[r.Produto][0] += r['Qtd.']; pm[r.Produto][1] += r['Subtotal (R$)']; });
  const bloco = (titulo, arr) => [[], [titulo, 'Vendas', 'Valor (R$)'], ...arr.map(([k, x]) => [k, x.c, x.v])];
  const r3 = [[(L.config.titulo || 'Feira do TCC') + ' · Etec de Cotia'], ['Gerado em', fD(Date.now()) + ' ' + fH(Date.now())], [], ['Total arrecadado', '', tot], ['Número de vendas', vs.length], ['Itens vendidos', s2.reduce((a, r) => a + r['Qtd.'], 0)], ['Vendas canceladas', canc.length],
    [], ['Por produto', 'Qtd.', 'Valor (R$)'], ...Object.entries(pm).sort((a, b) => b[1][0] - a[1][0]).map(([k, x]) => [k, x[0], x[1]]),
    ...bloco('Por turma', agrupar(vs, v => v.turma)), ...bloco('Por pagamento', agrupar(vs, v => v.pagamento)), ...bloco('Por caixa', agrupar(vs, v => v.caixa || 'sem nome'))];
  const money = (ws, cols) => { const R = X.utils.decode_range(ws['!ref']); for (let c = R.s.c; c <= R.e.c; c++) { const h = ws[X.utils.encode_cell({r:0, c})]; if (cols ? cols.includes(c) : (h && /R\$/.test(h.v))) for (let r = 1; r <= R.e.r; r++) { const cl = ws[X.utils.encode_cell({r, c})]; if (cl && cl.t === 'n') cl.z = '"R$" #,##0.00'; } } };
  const w1 = X.utils.json_to_sheet(s1), w2 = X.utils.json_to_sheet(s2), w3 = X.utils.aoa_to_sheet(r3), w4 = X.utils.json_to_sheet(canc.length ? canc.map(linha) : [{'Situação':'Nenhuma venda cancelada'}]);
  money(w1); money(w2); money(w3, [2]); if (canc.length) money(w4);
  w1['!cols'] = [{wch:5}, {wch:16}, {wch:11}, {wch:7}, {wch:26}, {wch:14}, {wch:22}, {wch:44}, {wch:10}, {wch:11}, {wch:12}, {wch:13}];
  w2['!cols'] = [{wch:9}, {wch:16}, {wch:11}, {wch:7}, {wch:26}, {wch:14}, {wch:26}, {wch:6}, {wch:15}, {wch:13}, {wch:11}];
  w3['!cols'] = [{wch:32}, {wch:12}, {wch:14}]; w4['!cols'] = w1['!cols'];
  const wb = X.utils.book_new();
  X.utils.book_append_sheet(wb, w1, 'Vendas'); X.utils.book_append_sheet(wb, w2, 'Itens vendidos'); X.utils.book_append_sheet(wb, w3, 'Resumo'); X.utils.book_append_sheet(wb, w4, 'Canceladas');
  baixar(`vendas-tcc-etec-cotia-${hojeISO()}.xlsx`, new Blob([X.write(wb, {bookType:'xlsx', type:'array'})], {type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'}));
  toast('Planilha do Excel baixada.');
}

/* ---------- começo ---------- */
if (!configurado()) $('#lgErro').textContent = 'Falta colocar os dados do Supabase no arquivo config.js.';
if (L.sessao) $('#lgCx').value = L.sessao.caixa;
rota(); render();
if (L.sessao) { ciclo(); agendar(); }
if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol) && !/localhost|127\.0\.0\.1/.test(location.hostname)) navigator.serviceWorker.register('sw.js').catch(() => {});
try { navigator.storage && navigator.storage.persist && navigator.storage.persist(); } catch (e) {}
})();
