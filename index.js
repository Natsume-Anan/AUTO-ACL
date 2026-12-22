import { mountWorkspacePreparation } from './lib/workspace-preparation.js';

export const name = 'auto-acl';
export const inject = ['sandboxPolicy', 'tools'];

export function apply(ctx) {
    mountWorkspacePreparation(ctx);
}
