export const services = {};

export function installReaServices(value) {
  const entries = Object.entries(value);
  for (const [key] of entries) {
    if (services[key]) throw new Error(`REA host service ${key} is already installed`);
  }
  for (const [key, instance] of entries) services[key] = instance;
  let retired = false;
  return () => {
    if (retired) return;
    retired = true;
    for (const [key, instance] of entries) if (services[key] === instance) delete services[key];
  };
}
