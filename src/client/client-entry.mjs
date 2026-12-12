import { inject as dependencies } from './client-contract.mjs';
export const inject = dependencies;
export { name } from './client-contract.mjs';

// Load only after DSH has published its native CU service. The ES
// graph shares one REA renderer and loads Office/PDF engines only on demand.
let runtime, loading;
function loadRuntime() {
  if (runtime) return Promise.resolve(runtime);
  if (loading) return loading;
  const pending = import(__OPENCU_RUNTIME_URL__).then(value => {
    value.bindHostReact(require('react-host'));
    return runtime = value;
  });
  loading = pending;
  // apply() delivers failures; the next activation may retry a failed fetch.
  pending.catch(() => { if (loading === pending) loading = undefined; });
  return pending;
}
export function OverviewSlot(props) { return runtime.OverviewSlot(props); }
export function getOverviewSlot(ctx) { return runtime.getOverviewSlot(ctx); }
export function apply(ctx) {
  ctx.inject(['remote.cuaAccess'], scope => applyBrowser(scope));
}
export async function applyBrowser(ctx) {
  const module = await loadRuntime();
  if (ctx.fiber.uid === null) return;
  await module.apply(ctx);
}
