/* Adaptador (versão Supabase): oferece à página a mesma interface que ela usava dentro do Claude
   (window.claude.use('db' | 'user' | 'sample')), ligada ao Supabase do site. */
(() => {
  const CFG = window.NEXTT_CFG;
  const sb = window.supabase.createClient(CFG.url, CFG.key, { auth: { persistSession: true, autoRefreshToken: true, storageKey: 'nextt-auth' } });
  window.NEXTT_SB = sb;
  const toLogin = (q = '') => { location.href = 'login.html' + q; };
  const fn = name => CFG.url + '/functions/v1/' + name;
  const token = async () => (await sb.auth.getSession()).data.session?.access_token || '';

  const mePromise = (async () => {
    const { data } = await sb.auth.getSession();
    const s = data.session;
    if (!s) { toLogin(); return null; }
    const { data: m, error } = await sb.from('membros').select('user_id, login, nome, role, ativo, trocar_senha, expira').eq('user_id', s.user.id).maybeSingle();
    if (!error && m?.ativo && m.expira && Date.parse(m.expira) <= Date.now()) { await sb.auth.signOut(); toLogin('?e=expirado'); return null; }
    if (error || !m || !m.ativo) { await sb.auth.signOut(); toLogin('?e=sem_acesso'); return null; }
    let iaAtiva = false;
    try { const r = await Promise.race([fetch(fn('ia'), { headers: { apikey: CFG.key } }), new Promise((_, j) => setTimeout(j, 4000))]); iaAtiva = !!(await r.json()).ativa; } catch {}
    return { id: m.user_id, login: m.login, name: m.nome, role: m.role, trocarSenha: !!m.trocar_senha, iaAtiva };
  })();
  sb.auth.onAuthStateChange(ev => { if (ev === 'SIGNED_OUT') toLogin(); });

  const falha = (error, padrao = 'upstream_error') => {
    if (!error) return null;
    if (error.code === '42501' || /row-level security/i.test(error.message || '')) return { code: 'not_granted', message: 'Sem permissão para alterar isto.' };
    if (error.status === 401 || /JWT/i.test(error.message || '')) { toLogin(); return { code: 'session_expired' }; }
    return { code: padrao, message: error.message };
  };

  /* ---------------- Banco de dados ---------------- */
  const listeners = [];
  const vers = {};
  const snapDoc = (id, data) => ({ id, exists: data !== undefined && data !== null, data: () => (data == null ? undefined : structuredClone(data)) });
  const collOf = l => (l.kind === 'doc' ? l.path.split('/').slice(0, -1).join('/') : l.path);
  async function deliver(l) {
    try {
      if (l.kind === 'doc') {
        const { data, error } = await sb.from('docs').select('data').eq('path', l.path).maybeSingle();
        if (error) throw falha(error);
        l.cb(snapDoc(l.path.split('/').pop(), data ? data.data : null));
      } else {
        const { data, error } = await sb.from('docs').select('id, data').eq('coll', l.path).limit(5000);
        if (error) throw falha(error);
        let docs = data || [];
        if (l.opts.order) {
          const { f, dir } = l.opts.order;
          docs = docs.slice().sort((a, b) => { const x = a.data?.[f], y = b.data?.[f]; const c = x === y ? 0 : x === undefined ? 1 : y === undefined ? -1 : x < y ? -1 : 1; return dir === 'desc' ? -c : c; });
        }
        if (l.opts.limit) docs = docs.slice(0, l.opts.limit);
        const list = docs.map(d => snapDoc(d.id, d.data));
        l.cb({ docs: list, size: list.length, empty: !list.length, metadata: { fromCache: false }, forEach: f => list.forEach(f) });
      }
    } catch (e) { l.err?.(e); }
  }
  const refresh = colls => { for (const l of listeners) if (!colls || colls.includes(collOf(l))) deliver(l); };
  setInterval(async () => {
    if (!listeners.length || document.hidden) return;
    const colls = [...new Set(listeners.map(collOf))];
    const { data } = await sb.from('colls').select('coll, ver').in('coll', colls);
    const now = Object.fromEntries((data || []).map(r => [r.coll, r.ver]));
    const changed = colls.filter(c => (now[c] || 0) !== (vers[c] || 0));
    changed.forEach(c => { vers[c] = now[c] || 0; });
    if (changed.length) refresh(changed);
  }, 20000);

  async function write(op, path, data) {
    let r;
    if (op === 'delete') r = await sb.from('docs').delete().eq('path', path);
    else {
      let next = data;
      if (op === 'update') {
        const cur = await sb.from('docs').select('data').eq('path', path).maybeSingle();
        if (cur.error) throw falha(cur.error);
        if (!cur.data) throw { code: 'not_found' };
        next = { ...cur.data.data, ...data };
      }
      const s = path.split('/');
      r = await sb.from('docs').upsert({ path, coll: s.slice(0, -1).join('/'), id: s[s.length - 1], data: next });
    }
    if (r.error) throw falha(r.error);
    refresh([path.split('/').slice(0, -1).join('/')]);
  }
  function docRef(path) {
    return {
      id: path.split('/').pop(), path,
      collection: name => collRef(path + '/' + name),
      get: async () => { const { data, error } = await sb.from('docs').select('data').eq('path', path).maybeSingle(); if (error) throw falha(error); return snapDoc(path.split('/').pop(), data ? data.data : null); },
      set: d => write('set', path, d),
      update: d => write('update', path, d),
      delete: () => write('delete', path),
      onSnapshot: (cb, err) => { const l = { kind: 'doc', path, opts: {}, cb, err }; listeners.push(l); deliver(l); return () => listeners.splice(listeners.indexOf(l), 1); },
    };
  }
  function collRef(path, opts = {}) {
    return {
      path,
      doc: id => docRef(path + '/' + id),
      orderBy: (f, dir = 'asc') => collRef(path, { ...opts, order: { f, dir } }),
      limit: n => collRef(path, { ...opts, limit: n }),
      onSnapshot: (cb, err) => { const l = { kind: 'coll', path, opts, cb, err }; listeners.push(l); deliver(l); return () => listeners.splice(listeners.indexOf(l), 1); },
    };
  }
  const db = { doc: docRef, collection: p => collRef(p) };

  /* ---------------- Usuário ---------------- */
  const user = {
    id: async () => (await mePromise)?.id || null,
    isOwner: async () => (await mePromise)?.role === 'admin',
    canEdit: async () => (await mePromise)?.role === 'admin',
    me: async () => { const m = await mePromise; return { id: m?.id, name: m?.name || '' }; },
    profiles: async ids => {
      const { data } = await sb.from('membros').select('user_id, nome, login').in('user_id', ids);
      return Object.fromEntries((data || []).map(r => [r.user_id, { name: r.nome || r.login }]));
    },
  };

  /* ---------------- Assistente com IA (opcional) ---------------- */
  const blobToB64 = b => new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(String(fr.result).split(',')[1]); fr.onerror = rej; fr.readAsDataURL(b); });
  async function sample(input, opts = {}) {
    const images = [];
    for (const b of opts.images || []) images.push({ media_type: b.type || 'image/png', data: await blobToB64(b) });
    let r;
    try {
      r = await fetch(fn('ia'), { method: 'POST', headers: { 'content-type': 'application/json', apikey: CFG.key, authorization: 'Bearer ' + (await token()) }, body: JSON.stringify({ input, images, tier: opts.modelTier || 'default' }), signal: opts.signal });
    } catch (e) { throw e?.name === 'AbortError' ? { code: 'cancelled' } : { code: 'upstream_error' }; }
    if (r.status === 401) { toLogin(); throw { code: 'session_expired' }; }
    if (!r.ok) { const j = await r.json().catch(() => ({})); throw { code: j.code || 'upstream_error', reason: j.reason }; }
    const reader = r.body.getReader(); const dec = new TextDecoder(); let text = '';
    try { for (;;) { const { value, done } = await reader.read(); if (done) break; const delta = dec.decode(value, { stream: true }); if (!delta) continue; text += delta; opts.onText?.({ text, delta }); } }
    catch (e) { throw e?.name === 'AbortError' ? { code: 'cancelled', text } : { code: 'upstream_error', text }; }
    const k = text.indexOf('\u0000ERRO:');
    if (k >= 0) throw { code: text.slice(k + 6).trim() || 'upstream_error', text: text.slice(0, k) };
    if (!text.trim()) throw { code: 'empty_completion' };
    return { text, truncated: false };
  }
  sample.json = async (input, opts = {}) => {
    const add = '\n\nResponda somente com JSON válido, sem nenhum texto antes ou depois e sem cercas de código.';
    const inp = typeof input === 'string' ? input + add : input.map((m, i) => (i === input.length - 1 ? { ...m, content: m.content + add } : m));
    const { text } = await sample(inp, opts);
    const s = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
    try { return JSON.parse(s); } catch { const a = s.indexOf('{'), b = s.lastIndexOf('}'); if (a >= 0 && b > a) return JSON.parse(s.slice(a, b + 1)); throw { code: 'invalid_json', text }; }
  };
  sample.limits = async () => ({ images: true, tools: false });

  /* ---------------- Rotas que a página chama (/api/...) ---------------- */
  const resp = (d, status = 200) => new Response(JSON.stringify(d), { status, headers: { 'content-type': 'application/json' } });
  const realFetch = window.fetch.bind(window);
  window.fetch = async (url, init = {}) => {
    const u = typeof url === 'string' ? url : url?.url || '';
    if (!u.startsWith('/api/')) return realFetch(url, init);
    const body = init.body ? JSON.parse(init.body) : null;
    if (u === '/api/logout') { await sb.auth.signOut(); return resp({ ok: true }); }
    if (u === '/api/users') {
      const r = await realFetch(fn('equipe'), { method: 'POST', headers: { 'content-type': 'application/json', apikey: CFG.key, authorization: 'Bearer ' + (await token()) }, body: JSON.stringify(body || { op: 'list' }) });
      return r;
    }
    if (u === '/api/me' && body) {
      const me = await mePromise;
      const { data: s } = await sb.auth.getSession();
      if (String(body.nova || '').length < 8) return resp({ message: 'A nova senha precisa ter pelo menos 8 caracteres.' }, 400);
      const chk = await sb.auth.signInWithPassword({ email: s.session.user.email, password: String(body.atual || '') });
      if (chk.error) return resp({ message: 'A senha atual não confere.' }, 400);
      const up = await sb.auth.updateUser({ password: body.nova });
      if (up.error) return resp({ message: /same|different/i.test(up.error.message) ? 'A nova senha precisa ser diferente da atual.' : 'Não foi possível trocar a senha: ' + up.error.message }, 400);
      await sb.rpc('senha_trocada');
      if (me) me.trocarSenha = false;
      return resp({ ok: true });
    }
    return resp({ code: 'invalid_request' }, 404);
  };

  const caps = { db, user, sample };
  window.claude = { use: async name => (name === 'db' || name === 'user' ? ((await mePromise) ? caps[name] : null) : name === 'sample' ? ((await mePromise)?.iaAtiva ? sample : null) : null) };
  window.NEXTT_ME = mePromise;
})();
