/* ════════════════════════════════════════════════════════════════
   bi_data.js — carregador único do JSON do BI Einstein
   ────────────────────────────────────────────────────────────────
   • Fonte única: Web App do Apps Script (proxies públicos removidos)
   • Timeout de 45 s + 1 nova tentativa
   • Cache local (IndexedDB): a página abre NA HORA com a cópia local
     e, em segundo plano, confere o "geradoEm" no servidor (meta=1).
     Se o JSON mudou, baixa a versão nova e mostra a barra
     "Dados novos disponíveis → Recarregar" (sem esperar TTL).
   • ?fresh=1 na URL → ignora o cache e baixa direto do servidor
   • Se o Apps Script falhar, exibe o último JSON bom
   • BIData.meta(): lê só "geradoEm" (polling leve)
   • BIData.regenerar(): disparo + acompanhamento do reprocessamento
     (lê status do servidor: agendado / rodando / ok / erro)
   • Regras compartilhadas: empréstimo e pares débito/estorno (ver abaixo)
   • load({ porAno: 'caixa' | 'receitas' }): entrega só o ano escolhido e
     cria o seletor "Ano" na página (ver FILTRO DE ANO). Sem porAno, vem tudo.
   ════════════════════════════════════════════════════════════════ */
(function () {
  const AS_EXEC  = 'https://script.google.com/macros/s/AKfycbxb6AWl5weYzZjR9uveLtUG8HhLYIIw3GasBSZZpGbcUnv6vKK792GD4nDBDqk3yF43/exec';
  const TIMEOUT  = 45000;           // ms por tentativa
  const RETRY_MS = 3000;            // espera antes da 2ª tentativa
  const META_MS  = 10000;           // timeout da conferência leve (geradoEm)
  const DB = 'bi_einstein', STORE = 'json', KEY = 'payload';

  // ── IndexedDB (sem limite prático de tamanho, ao contrário do localStorage)
  function idb() {
    return new Promise((res, rej) => {
      const r = indexedDB.open(DB, 1);
      r.onupgradeneeded = () => r.result.createObjectStore(STORE);
      r.onsuccess = () => res(r.result);
      r.onerror   = () => rej(r.error);
    });
  }
  async function cacheGet() {
    try {
      const db = await idb();
      return await new Promise(res => {
        const q = db.transaction(STORE).objectStore(STORE).get(KEY);
        q.onsuccess = () => res(q.result || null);
        q.onerror   = () => res(null);
      });
    } catch (_) { return null; }
  }
  async function cacheSet(data) {
    try {
      const db = await idb();
      db.transaction(STORE, 'readwrite').objectStore(STORE).put({ salvoEm: Date.now(), data }, KEY);
    } catch (_) {}
  }
  async function cacheClear() {
    try {
      const db = await idb();
      await new Promise(res => {
        const t = db.transaction(STORE, 'readwrite');
        t.objectStore(STORE).delete(KEY);
        t.oncomplete = res; t.onerror = res;
      });
    } catch (_) {}
  }

  // ── fetch com timeout cobrindo resposta + leitura do corpo
  async function getJSON(url, ms) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), ms);
    try {
      const r = await fetch(url, { signal: ctrl.signal });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.json();
    } catch (e) {
      throw new Error(e.name === 'AbortError' ? 'Timeout (' + ms / 1000 + ' s)' : e.message);
    } finally { clearTimeout(t); }
  }

  async function fetchRemoto() {
    let ultimoErro;
    for (let tentativa = 1; tentativa <= 2; tentativa++) {
      try {
        const d = await getJSON(AS_EXEC + '?action=json&_=' + Date.now(), TIMEOUT);
        if (d && d.mesesDisponiveis) return d;
        throw new Error(d && d.erro ? d.erro : 'JSON sem mesesDisponiveis');
      } catch (e) {
        ultimoErro = e;
        console.warn('[BIData] tentativa ' + tentativa + ' falhou: ' + e.message);
        if (tentativa === 1) await new Promise(r => setTimeout(r, RETRY_MS));
      }
    }
    throw ultimoErro;
  }

  function avisoCache(geradoEm, motivo) {
    const div = document.createElement('div');
    const dt  = geradoEm ? new Date(geradoEm).toLocaleString('pt-BR') : 'data desconhecida';
    div.textContent = '⚠ Exibindo cópia local dos dados (gerados em ' + dt + '). Servidor indisponível: ' + motivo;
    div.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:9999;padding:8px 16px;' +
      'background:#3a2a08;color:#f5c26b;font:12px/1.4 system-ui,sans-serif;border-top:1px solid #6b4e12';
    (document.body || document.documentElement).appendChild(div);
  }

  // Barra fixa avisando que há dados novos (a página atual continua com os antigos)
  function avisoNovos(geradoEm) {
    if (document.getElementById('biNovosDados')) return;
    const div = document.createElement('div');
    div.id = 'biNovosDados';
    const dt = geradoEm ? new Date(geradoEm).toLocaleString('pt-BR') : '';
    div.innerHTML = '↻ Dados novos disponíveis' + (dt ? ' (gerados em ' + dt + ')' : '') +
      ' <button type="button" style="margin-left:10px;background:#00e5a0;color:#0a0c10;border:0;' +
      'border-radius:5px;padding:4px 12px;font:600 12px system-ui,sans-serif;cursor:pointer">Recarregar</button>';
    div.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:9999;padding:8px 16px;' +
      'background:#0b2a20;color:#00e5a0;font:12px/1.4 system-ui,sans-serif;border-top:1px solid #00e5a0;' +
      'display:flex;align-items:center;justify-content:center;flex-wrap:wrap;gap:4px';
    div.querySelector('button').onclick = () => location.reload();
    (document.body || document.documentElement).appendChild(div);
  }

  // Confere em segundo plano se o servidor tem JSON mais novo que o cache
  let revalidando = false;
  async function revalidar(geradoEmCache) {
    if (revalidando) return;
    revalidando = true;
    try {
      const g = await meta(META_MS);
      if (!g || g === geradoEmCache) return;           // nada mudou
      const d = await fetchRemoto();                     // baixa a versão nova
      await cacheSet(d);
      if (d.geradoEm !== geradoEmCache) avisoNovos(d.geradoEm);
    } catch (e) {
      console.warn('[BIData] revalidação em segundo plano falhou: ' + e.message);
    } finally { revalidando = false; }
  }

  const FRESH_URL = /[?&]fresh=1\b/.test(location.search);
  let emVoo = null; // evita buscas duplicadas na mesma página

  async function carregar(opts) {
    const force = (opts && opts.force) || FRESH_URL;
    if (emVoo && !force) return emVoo;
    emVoo = (async () => {
      const cache = await cacheGet();
      if (!force && cache) {
        // Abre na hora com a cópia local e confere o servidor em segundo plano
        revalidar(cache.data.geradoEm);
        return cache.data;
      }
      try {
        const d = await fetchRemoto();
        await cacheSet(d);
        return d;
      } catch (e) {
        if (cache) { avisoCache(cache.data.geradoEm, e.message); return cache.data; }
        throw new Error('Apps Script indisponível (' + e.message + ') e sem cópia local');
      }
    })();
    try { return await emVoo; } finally { emVoo = null; }
  }

  /* ── FILTRO DE ANO ───────────────────────────────────────────────────────
     As páginas somam "todos os meses" que recebem. Aqui elas recebem só os
     meses do ano escolhido, então nenhum total mistura dois anos.
     • Anos oferecidos: os que têm extrato ('caixa') ou parcelas ('receitas')
     • Abre no ano atual; se ele ainda não tem dados, no último que tem
     • A escolha vale para todas as páginas até fechar a aba do navegador   */
  const ANO_KEY = 'bi_einstein_ano';

  function anosDe(d, base) {
    const meses = base === 'receitas' ? Object.keys(d.receitas || {}) : (d.mesesDisponiveis || []);
    return [...new Set(meses.map(m => m.slice(0, 4)))].sort();
  }
  function anoEscolhido(anos) {
    let salvo = null;
    try { salvo = sessionStorage.getItem(ANO_KEY); } catch (_) {}
    if (anos.includes(salvo)) return salvo;
    const atual = String(new Date().getFullYear());
    return anos.filter(a => a <= atual).pop() || anos[0];
  }

  // Cópia do JSON só com o ano: corta todo mapa 'AAAA-MM' e as listas de lançamentos
  function recortarAno(d, ano) {
    const r = Object.assign({}, d);
    for (const k of Object.keys(d)) {
      const v = d[k];
      if (k === 'agendaFutura') continue;            // agenda não é resultado do ano
      if (k === 'mesesDisponiveis') r[k] = v.filter(m => m.startsWith(ano));
      else if (k === '_lancamentosCaixa') {
        // Estorno em janeiro de um débito de dezembro: acha o par antes de cortar
        marcarEstornos(v);
        const anosPar = {};
        v.forEach(l => { if (l._estornoPar) (anosPar[l._estornoPar] = anosPar[l._estornoPar] || new Set()).add((l.data || '').slice(0, 4)); });
        r[k] = v.filter(l => (l.data || '').startsWith(ano)).map(l =>
          l._estornoPar && anosPar[l._estornoPar].size > 1 ? Object.assign({}, l, { _estornoPar: 'V' + l._estornoPar, _estornoVirada: true }) : l);
      }
      else if (k === '_lancamentosProesc') r[k] = v.filter(l => (l.anoMes || l.data || '').startsWith(ano));
      else if (v && typeof v === 'object' && !Array.isArray(v)) {
        const ks = Object.keys(v);
        if (ks.length && ks.every(m => /^\d{4}-\d{2}$/.test(m)))
          r[k] = Object.fromEntries(ks.filter(m => m.startsWith(ano)).map(m => [m, v[m]]));
      }
    }
    return r;
  }

  function seletorAno(anos, ano) {
    if (document.getElementById('biAno')) return;
    const barra = document.querySelector('.filters, .toolbar');
    if (!barra) return;
    const w = document.createElement('div');
    w.style.cssText = 'display:flex;flex-direction:column;flex:0 0 auto;gap:.3rem';
    if (barra.classList.contains('toolbar')) w.style.cssText = 'display:flex;align-items:center;gap:10px';
    w.innerHTML = '<label for="biAno" style="font-size:.62rem;text-transform:uppercase;letter-spacing:.1em;color:var(--muted)">Ano</label>' +
      '<select id="biAno" style="background:var(--surface2);border:1px solid var(--accent);color:var(--text);' +
      'font:600 .85rem inherit;font-family:inherit;padding:.45rem .7rem;border-radius:7px;cursor:pointer">' +
      anos.map(a => '<option' + (a === ano ? ' selected' : '') + '>' + a + '</option>').join('') + '</select>';
    w.querySelector('select').onchange = e => {
      try { sessionStorage.setItem(ANO_KEY, e.target.value); } catch (_) {}
      location.reload();
    };
    barra.prepend(w);
    if (getComputedStyle(barra).display === 'grid') {     // telas largas: uma coluna estreita a mais
      const st = document.createElement('style');
      barra.classList.add('bi-com-ano');
      st.textContent = '@media (min-width:901px){.filters.bi-com-ano{grid-template-columns:100px repeat(' +
        (barra.children.length - 1) + ',minmax(150px,1fr))}}';
      document.head.appendChild(st);
    }
  }

  async function load(opts) {
    const d = await carregar(opts);
    if (!opts || !opts.porAno) return d;
    const anos = anosDe(d, opts.porAno);
    if (!anos.length) return d;
    const ano = anoEscolhido(anos);
    seletorAno(anos, ano);
    return recortarAno(d, ano);
  }

  // Só o carimbo "geradoEm" — backend novo responde com payload mínimo;
  // backend antigo ignora "meta=1" e devolve o JSON completo (também funciona).
  async function metaStatus(ms) {
    const d = await getJSON(AS_EXEC + '?action=json&meta=1&_=' + Date.now(), ms || TIMEOUT);
    return { geradoEm: (d && d.geradoEm) || null, status: (d && d.status) || '', info: (d && d.info) || '' };
  }
  async function meta(ms) { return (await metaStatus(ms)).geradoEm; }

  // ── Reprocessamento completo (botão "Atualizar dados" e fallback do Ajustes)
  //   onProgresso({ segundos, status }) é chamado a cada consulta.
  //   Resolve com { geradoEm } ou lança Error com a mensagem do servidor.
  const esperar = ms => new Promise(r => setTimeout(r, ms));
  async function regenerar(onProgresso) {
    let antes = null;
    try { antes = await meta(10000); } catch (_) {}

    // Disparo com CORS (o Web App já responde CORS — é assim que load() funciona)
    const disparo = await getJSON(AS_EXEC + '?_=' + Date.now(), 30000);
    if (disparo && disparo.ok === false) throw new Error(disparo.erro || 'Falha ao disparar o processamento');

    const inicio = Date.now(), LIMITE = 8 * 60 * 1000, PASSO = 10000;
    while (Date.now() - inicio < LIMITE) {
      await esperar(PASSO);
      let m = null;
      try { m = await metaStatus(10000); } catch (_) { continue; }      // erro de rede pontual: tenta de novo
      if (onProgresso) onProgresso({ segundos: Math.round((Date.now() - inicio) / 1000), status: m.status });
      if (m.status === 'erro') throw new Error(m.info || 'Erro no processamento');
      if (m.geradoEm && m.geradoEm !== antes && m.status !== 'rodando' && m.status !== 'agendado') {
        await cacheClear();
        return { geradoEm: m.geradoEm };
      }
    }
    throw new Error('Tempo esgotado (8 min) — verifique as execuções do Apps Script');
  }

  /* ── REGRAS DE NEGÓCIO COMPARTILHADAS (Painel, Fluxo, Ajustes) ──────────
     Uma única fonte para as regras abaixo — alterar aqui vale para todas
     as páginas.

     1) EMPRÉSTIMO: entrada Operacional (valor > 0) cujo histórico é
        EXATAMENTE um dos itens de HIST_EMPRESTIMO. A comparação ignora
        acentos, maiúsculas e espaços extras.

     2) PAR DÉBITO/ESTORNO: crédito cujo histórico é "ESTORNO <X>" anula um
        débito "<X>" da mesma empresa, banco e tipo, com o mesmo valor, até
        ESTORNO_JANELA_DIAS dias antes. Os dois lados recebem _estornoPar e
        saem dos totais de entradas/saídas (o líquido não muda).        */
  const HIST_EMPRESTIMO = [
    'CREDITO EMPRESTIMO SIEMP',   // Caixa
    'CRED.EMPRESTIMO'             // Sicoob (no extrato: "CRÉD.EMPRÉSTIMO")
  ];
  const ESTORNO_JANELA_DIAS = 5;

  const normHist = h => String(h || '').normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/\s+/g, ' ').trim().toUpperCase();
  const _empSet = new Set(HIST_EMPRESTIMO.map(normHist));
  const ehHistEmprestimo   = h => _empSet.has(normHist(h));
  const ehEntradaEmprestimo = l => l.tipo === 'Operacional' && l.valor > 0 && ehHistEmprestimo(l.historico);

  const _chaveHist = h => normHist(h).replace(/[^A-Z0-9]/g, '');
  const _cent = v => Math.round(Math.abs(Number(v) || 0) * 100);
  const _dias = (a, b) => Math.round((new Date(a + 'T00:00:00') - new Date(b + 'T00:00:00')) / 86400000);

  // Marca os pares no próprio array (idempotente). Retorna a quantidade de pares.
  function marcarEstornos(lancs) {
    if (!Array.isArray(lancs)) return 0;
    lancs.forEach(l => { if (!l._estornoVirada) delete l._estornoPar; });   // par com o outro ano já vem marcado
    const debitos = {};   // chave → débitos candidatos
    lancs.forEach(l => {
      if (!(l.valor < 0) || l._estornoPar) return;
      const k = [l.empresa, l.banco, l.tipo, _cent(l.valor), _chaveHist(l.historico)].join('|');
      (debitos[k] = debitos[k] || []).push(l);
    });
    const creditos = lancs
      .filter(l => l.valor > 0 && !l._estornoPar && _chaveHist(l.historico).startsWith('ESTORNO'))
      .sort((a, b) => (a.data || '').localeCompare(b.data || ''));
    let n = 0;
    for (const c of creditos) {
      const base = _chaveHist(c.historico).slice('ESTORNO'.length);
      if (!base) continue;
      const k = [c.empresa, c.banco, c.tipo, _cent(c.valor), base].join('|');
      const cands = (debitos[k] || []).filter(d => !d._estornoPar && d.data && c.data &&
        d.data <= c.data && _dias(c.data, d.data) <= ESTORNO_JANELA_DIAS);
      if (!cands.length) continue;
      cands.sort((a, b) => (b.data || '').localeCompare(a.data || ''));   // débito mais próximo
      const d = cands[0];
      n++;
      const id = 'E' + n;
      c._estornoPar = id; d._estornoPar = id;
    }
    return n;
  }

  // Soma os lados dos pares que passam no filtro. Valores sempre positivos.
  function somarEstornos(lancs, pred) {
    const r = { pares: 0, cred: 0, deb: 0, credOp: 0, debOp: 0 };
    for (const l of (lancs || [])) {
      if (!l._estornoPar || (pred && !pred(l))) continue;
      const v = Math.abs(l.valor || 0), op = l.tipo === 'Operacional';
      if (l.valor > 0) { r.pares++; r.cred += v; if (op) r.credOp += v; }
      else             { r.deb += v; if (op) r.debOp += v; }
    }
    ['cred', 'deb', 'credOp', 'debOp'].forEach(k => r[k] = Math.round(r[k] * 100) / 100);
    return r;
  }

  window.BIData = { load, meta, metaStatus, regenerar, clear: cacheClear, AS_EXEC,
    HIST_EMPRESTIMO, ehHistEmprestimo, ehEntradaEmprestimo, normHist,
    ESTORNO_JANELA_DIAS, marcarEstornos, somarEstornos };
})();
