/** Transport the existing monitoring frame protocol to the plugin-owned OS window. */
export function createStockPresentation(client, rendererId, platform) {
  if (!['darwin', 'win32'].includes(platform)) return undefined;
  const ask = (operation, ...args) => client.request('nativePresentation', { rendererId: rendererId(), operation, args: args[0] });
  let active = false, ownerSessions = [];
  return {
    stockPresentation: true,
    async presentation(operation, payload) {
      if (operation === 'sessions') { ownerSessions = payload.sessionIds; return { updated: true }; }
      if (operation === 'cursor') return active ? ask('cursor', payload) : { visible: false };
      if (operation === 'update') {
        const frames = payload.frames.filter(frame => ownerSessions.includes(frame.threadID));
        if (!frames.length && !active) return { visible: false };
        const result = await ask('update', { ...payload, frames });
        active = result.visible === true;
        return result;
      }
      if (!active && (operation === 'hide' || operation === 'close')) return { visible: false };
      const result = await ask(operation, payload);
      if (operation === 'hide' || operation === 'close') active = false;
      return result;
    },
    onPresentationEvent(listener) {
      let disposed = false, timer;
      const poll = async () => {
        try {
          if (active) for (const event of (await ask('events')).events) {
            if (disposed) break;
            listener(event);
          }
        } catch (error) { if (!disposed && active) console.error('OpenCU native monitoring', error); }
        if (!disposed) timer = setTimeout(poll, 600);
      };
      timer = setTimeout(poll, 600);
      return () => { disposed = true; clearTimeout(timer); };
    },
  };
}
