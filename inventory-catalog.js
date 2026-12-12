const codeKey = value => String(value ?? '').trim().toUpperCase();

export function createInventoryCatalog(request, onProducts = () => {}) {
  let master, source, pendingMaster, pendingSource;
  let lastMasterRead = 0, lastSourceRead = 0, masterRequest = 0;

  function currentProducts() {
    return master ? [...master.values()] : null;
  }

  function masterSnapshot(force = false) {
    if (pendingMaster && (!force || pendingMaster.force)) return pendingMaster.promise;
    if (!force && lastMasterRead && Date.now() - lastMasterRead.at < 15000) return Promise.resolve(lastMasterRead.data);
    const sequence = ++masterRequest;
    const promise = request('master.snapshot', force ? {refresh:true} : {}).then(data => {
      const rows = data?.sections?.find(section => section.key === 'productos')?.rows;
      if (!Array.isArray(rows) || !rows.length) throw Error('Data Maestra no devolvió el catálogo.');
      const products = new Map(), seen = new Set(), ambiguous = new Set();
      for (const {cells} of rows) {
        if (!Array.isArray(cells)) continue;
        const [id, code, desc, um, type, , state] = cells.map(value => String(value ?? '').trim());
        const key = codeKey(code);
        if (!key || !desc) continue;
        if (seen.has(key)) ambiguous.add(key);
        seen.add(key);
        if (codeKey(state) === 'ACTIVO') products.set(key, {id, code, desc, um, type});
      }
      for (const key of ambiguous) products.delete(key);
      if (!seen.size) throw Error('Data Maestra no devolvió códigos de producto.');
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

  async function ensureCatalog() {
    try {
      await masterSnapshot();
      if (!master && pendingMaster) await pendingMaster.promise;
      if (!master) throw Error('No se pudo consultar el catálogo activo.');
    } catch (error) {
      if (!master) throw error;
    }
  }

  async function qrSnapshot(data) {
    const [reply] = await Promise.all([sourceSnapshot(data), ensureCatalog()]);
    if (!reply?.ok || reply.source !== 'PRODUCTOS') return reply;
    const base = Array.isArray(reply.products) ? reply : source;
    if (!base) return reply;

    // Conservar el ID y los alias de las etiquetas emitidas para cada código activo.
    const previous = new Map(base.products.map(item => [codeKey(item.code), item]));
    const items = currentProducts().map(current => {
      const old = previous.get(codeKey(current.code));
      return old ? {...current, ...old, desc: current.desc, um: current.um, type: current.type} : current;
    });
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([base.revision, items])));
    const revision = Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
    const unchanged = revision === data.revision;
    return {...reply, manualRevision: reply.manualRevision || base.revision,
      revision, count: items.length, unchanged, products: unchanged ? undefined : items};
  }

  async function kardexSnapshot(data) {
    const [snapshot] = await Promise.all([request('kardex.snapshot', data), ensureCatalog()]);
    if (!Array.isArray(snapshot?.movements)) return snapshot;
    const previous = new Map((snapshot.products || []).map(p => [codeKey(p.code), p]));
    const products = currentProducts().map(p => ({
      ...previous.get(codeKey(p.code)), code: p.code, description: p.desc, unit: p.um, type: p.type
    }));
    const activeRows = rows => (rows || []).filter(row => master.has(codeKey(row.code)));
    return {...snapshot, products, registered: activeRows(snapshot.registered), stock: activeRows(snapshot.stock),
      lots: activeRows(snapshot.lots), movements: activeRows(snapshot.movements)};
  }

  async function stockLookup(method, data) {
    await ensureCatalog();
    const key = codeKey(data.code);
    const product = master.get(key);
    if (!product) throw Error('El código no figura en el catálogo activo.');
    const detail = await request(method, {...data, code: product.code});
    if (!master.has(key)) throw Error('El código no figura en el catálogo activo.');
    return detail;
  }

  function invalidate() {
    lastMasterRead = 0;
    lastSourceRead = 0;
  }

  return {qrSnapshot, kardexSnapshot, stockLookup, masterSnapshot, currentProducts, invalidate};
}
