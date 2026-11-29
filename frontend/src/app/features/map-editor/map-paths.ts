import { workspaceLink } from '../workspaces/workspace-paths';

/** Router commands for the editor of one map: `/workspaces/:slug/maps/:mapId`. */
export function mapLink(slug: string, mapId: string): string[] {
  return [...workspaceLink(slug), 'maps', mapId];
}
