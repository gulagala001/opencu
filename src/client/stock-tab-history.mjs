const LIMIT = 4096;

function historyDistance(element, direction) {
  let low = 0, high = 1;
  while (high < LIMIT && element.canGoToOffset(direction * high)) {
    low = high; high *= 2;
  }
  while (high - low > 1) {
    const middle = Math.floor((high + low) / 2);
    if (element.canGoToOffset(direction * middle)) low = middle;
    else high = middle;
  }
  return low;
}

function historyURL(url) {
  if (typeof url !== 'string') return null;
  if (/^about:blank(?:#|$)/u.test(url)) return 'about:blank';
  if (!URL.canParse(url)) return null;
  const parsed = new URL(url);
  return ['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password ? parsed.href : null;
}

/** Map committed URLs to real browser history positions, including across origins. */
export function createStockTabHistory(element) {
  const entries = new Map();
  const branchPositions = new Map();
  let position, branch, traversal;
  function record() {
    const url = historyURL(element.getURL()), back = historyDistance(element, -1);
    const end = back + historyDistance(element, 1);
    if (back === LIMIT - 1) entries.clear();
    // A same-position document replacement may have evicted the first
    // entry at Chromium's history limit. Drop ambiguous index mappings.
    if (position?.back === back && position.end === end && back === end && position.url !== url) entries.clear();
    for (const index of entries.keys()) if (index > end) entries.delete(index);
    if (url) entries.set(back, url);
    else entries.delete(back);
    if (branch?.loaded && !traversal && url) {
      const known = branchPositions.get(back);
      if (position?.back !== back && known !== undefined && branch.entries[known]?.url === url) {
        branch.index = known;
      } else if (position?.back !== back) {
        branch.entries.splice(branch.index + 1, branch.entries.length, { url });
        branch.index++;
        for (const [native, virtual] of branchPositions) if (virtual >= branch.index) branchPositions.delete(native);
        branchPositions.set(back, branch.index);
      } else if (position.url !== url) branch.entries[branch.index] = { url };
    }
    position = { back, end, url };
    return { back, end };
  }
  function committed(event) {
    if (event.isMainFrame === false) return;
    try { record(); } catch { /* The blank guest can be closing or not yet attached. */ }
  }
  for (const name of ['did-navigate', 'did-navigate-in-page', 'dom-ready']) element.addEventListener(name, committed);
  const exited = () => { entries.clear(); branchPositions.clear(); position = undefined; branch = undefined; };
  element.addEventListener('destroyed', exited);
  const directionOffset = direction => direction === 'back' ? -1 : 1;
  async function navigate(index) {
    if (traversal) throw new Error('Wait for the current history navigation to finish');
    const selected = branch, url = selected.entries[index]?.url;
    if (!url) return false;
    traversal = Promise.resolve().then(() => element.loadURL(url));
    try {
      await traversal;
      if (branch !== selected) return false;
      const { back } = record();
      selected.index = index;
      selected.entries[index] = { url: historyURL(element.getURL()) ?? url };
      selected.loaded = true;
      branchPositions.set(back, index);
      return true;
    } finally { traversal = undefined; }
  }
  return {
    snapshot() {
      const { back, end } = record();
      if (branch?.loaded) return { index: branch.index, entries: [...branch.entries], restorable: true };
      // Unknown entries stay empty. The caller never opens an inferred URL.
      return { index: back, entries: Array.from({ length: end + 1 }, (_, index) =>
        entries.has(index) ? { url: entries.get(index) } : null), restorable: true };
    },
    prepare({ entries, index }) {
      if (!Array.isArray(entries) || entries.length > 2 * LIMIT - 1 || !Number.isInteger(index)
        || !historyURL(entries[index]?.url)) throw new Error('Invalid sidebar history branch');
      branch = { index, entries: entries.map(value => {
        const url = historyURL(value?.url);
        return url ? { url } : null;
      }), loaded: false };
    },
    finish() { return navigate(branch.index); },
    canGo(direction) {
      return branch?.loaded ? !!branch.entries[branch.index + directionOffset(direction)]?.url
        : direction === 'back' ? element.canGoBack() : element.canGoForward();
    },
    go(direction) {
      return branch?.loaded ? navigate(branch.index + directionOffset(direction))
        : direction === 'back' ? element.goBack() : element.goForward();
    },
    dispose() {
      for (const name of ['did-navigate', 'did-navigate-in-page', 'dom-ready']) element.removeEventListener(name, committed);
      element.removeEventListener('destroyed', exited);
      exited();
    },
  };
}
