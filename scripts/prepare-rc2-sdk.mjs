import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { hostTargets } from '../host/compatibility.mjs';
import { prepareSdk as prepareHostSdk } from './prepare-host-sdk.mjs';

export const { commit } = hostTargets['022rc2'];
export const cacheName = 'dsh-sdk-' + commit.slice(0, 8);
export const prepareSdk = project => prepareHostSdk(project, '022rc2');

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) console.log(prepareSdk());
