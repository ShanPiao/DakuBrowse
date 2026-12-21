/**
 * Public node-registry facade. The implementation lives in containers.ts so
 * Chromium-only deployments can treat the Docker backend as an optional module.
 */
export {
  ContainerRegistry as NodeRegistry,
  containerRoot,
  type ContainerInfo,
  type ContainerRegistryOptions,
  type ContainerSnapshotInfo,
  type ContainerSpec
} from './containers.js';
