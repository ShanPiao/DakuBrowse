import { createSignal } from 'solid-js';
import { getControlPlane, type ContainerSummary, type InstanceSummary } from '../services';
import type { Endpoint } from './endpoints';

export type { InstanceSummary, ContainerSummary };

const [instances, setInstances] = createSignal<InstanceSummary[]>([]);
const [containers, setContainers] = createSignal<ContainerSummary[]>([]);
const [selectedInstanceId, setSelectedInstanceId] = createSignal('');
const [selectedContainerId, setSelectedContainerId] = createSignal('');
const [runtimeError, setRuntimeError] = createSignal('');
const [stageMode, setStageMode] = createSignal<'screencast' | 'pty'>('screencast');
const [stageAttachTick, setStageAttachTick] = createSignal(0);

export {
  instances, containers, selectedInstanceId, setSelectedInstanceId,
  selectedContainerId, setSelectedContainerId, runtimeError,
  stageMode, setStageMode, stageAttachTick
};

export function openStage(instanceId: string): void {
  setSelectedInstanceId(instanceId);
  setStageMode('screencast');
  setStageAttachTick(value => value + 1);
}

export async function refreshRuntime(endpoint: Endpoint | undefined): Promise<void> {
  if (!endpoint) { setInstances([]); setContainers([]); return; }
  try {
    const result = await getControlPlane().getRuntime(endpoint);
    setInstances(result.instances);
    setContainers(result.containers);
    setRuntimeError('');
    if (!instances().some(item => item.id === selectedInstanceId())) setSelectedInstanceId(instances()[0]?.id ?? '');
    if (!containers().some(item => item.id === selectedContainerId())) setSelectedContainerId(containers()[0]?.id ?? '');
  } catch (error) {
    setRuntimeError(error instanceof Error ? error.message : String(error));
  }
}
