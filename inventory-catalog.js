const codeKey = value => String(value ?? '').trim().toUpperCase();

export function createInventoryCatalog(request, onProducts = () => {}) {
  let master, fromKardex = new Map(), source, pendingMaster, pendingSource;
  let lastMasterRead = 0, lastSourceRead = 0, masterRequest = 0;

  function currentProducts() {
    return [...new Map([...fromKardex, ...(master || [])]).values()];
  }

  function masterSnapshot(force = false) {
    if (pendingMaster && (!force || pendingMaster.force)) return pendingMaster.promise;
    if (!force && lastMasterRead && Date.now() - lastMasterRead.at < 15000) return Promise.resolve(lastMasterRead.data);
    const sequence = ++masterRequest;
    const promise = request('master.snapshot', force ? {refresh:true} : {}).then(data => {
      const rows = data?.sections?.find(section => section.key === 'productos')?.rows;
      if (!Array.isArray(rows) || !rows.length) throw Error('Data Maestra no devolvió el catálogo.');
      const products = new Map(), ambiguous = new Set();
      for (const {cells} of rows) {
        if (!Array.isArray(cells)) continue;
        const [id, code, desc, um, type] = cells.map(value => String(value ?? '').trim());
        const key = codeKey(code);
        if (!key || !desc) continue;
        if (products.has(key)) ambiguous.add(key);
        products.set(key, {id, code, desc, um, type});
      }
      for (const key of ambiguous) products.delete(key);
      if (!products.size) throw Error('Data Maestra no devolvió códigos únicos.');
      if (sequence === masterRequest) {
        master = products;
        lastMasterRead = {data, at:Date.now()};
        onProducts(currentProducts());
      }
      return data;
    }).finally(() => {
      if (pendingMaster?.promise === promise) pendingMaster = null;
    });
    pendingMaster = {force, promise};
    return promise;
  }

  function sourceSnapshot(data) {
    const read = async () => {
      const result = await request('qr.catalog', {...data, revision: source?.revision || ''});
      if (result?.ok && result.source === 'PRODUCTOS') {
        if (Array.isArray(result.products)) source = result;
        if (result.unchanged && source?.revision === result.revision) {
          source = {...result, unchanged: false, products: source.products};
        }
        lastSourceRead = Date.now();
      }
      return result;
    };
    if (data.operation) return read();
    if (pendingSource) return pendingSource;
    if (!data.refresh && source && Date.now() - lastSourceRead < 8000) return Promise.resolve(source);
    pendingSource = read().finally(() => { pendingSource = null; });
    return pendingSource;
  }

  async function qrSnapshot(data) {
    if (data.catalog === 'manual') return request('qr.catalog', data);
    const readingMaster = masterSnapshot().catch(() => undefined);
    const [reply] = await Promise.all([sourceSnapshot(data), readingMaster]);
    const products = new Map(currentProducts().map(p => [codeKey(p.code), p]));
    if (!reply?.ok || reply.source !== 'PRODUCTOS') return reply;
    const base = Array.isArray(reply.products) ? reply : source;
    if (!base || !products.size) return base ? {...reply, products: base.products, unchanged: false} : reply;

    // Conservar los IDs del catálogo QR y los códigos anteriores de las etiquetas impresas.
    const joined = new Map(base.products.map(item => {
      const key = codeKey(item.code);
      const current = products.get(key);
      return [key, current ? {...item, desc: current.desc, um: current.um, type: current.type} : item];
    }));
    for (const [key, current] of products) if (!joined.has(key)) joined.set(key, current);
    const items = [...joined.values()];
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([base.revision, items])));
    const revision = Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
    const unchanged = revision === data.revision;
    return {...reply, manualRevision: reply.manualRevision || base.revision,
      revision, count: items.length, unchanged, products: unchanged ? undefined : items};
  }

  async function kardexSnapshot(data) {
    const masterRead = masterSnapshot().catch(() => undefined);
    const snapshot = await request('kardex.snapshot', data);
    if (!Array.isArray(snapshot?.movements)) return snapshot;
    fromKardex = new Map((snapshot.products || []).filter(p => p.code && p.description).map(p =>
      [codeKey(p.code), {code: p.code, desc: p.description, um: p.unit || '', type: p.type || ''}]));
    onProducts(currentProducts());
    await masterRead;
    const joined = new Map((snapshot.products || []).map(p => [codeKey(p.code), p]));
    for (const current of currentProducts()) {
      const key = codeKey(current.code);
      joined.set(key, {...joined.get(key), code: current.code, description: current.desc, unit: current.um, type: current.type});
    }
    return {...snapshot, products: [...joined.values()]};
  }

  function invalidate() {
    lastMasterRead = 0;
    lastSourceRead = 0;
  }

  return {qrSnapshot, kardexSnapshot, masterSnapshot, currentProducts, invalidate};
}
