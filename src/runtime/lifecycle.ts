import {
  watch,
  untracked,
  getCurrentScope,
  runWithScope,
  onDispose,
  type Scope,
} from "../reactivity.ts";
import { runWithInstance } from "./instance.ts";

export function isScopeDisposed(scope: Scope | undefined): boolean {
  while (scope) {
    if (scope.isDisposed) return true;
    scope = scope.parentScope;
  }
  return false;
}

export function isRenderDisposed(): boolean {
  return isScopeDisposed(getCurrentScope());
}

interface Batch {
  registered: (() => void)[];
  mounted: (() => void)[];
  selections: Set<() => void>;
}
let currentBatch: Batch | null = null;
export function afterOptionChanges(update: () => void) {
  if (currentBatch) currentBatch.selections.add(update);
  else update();
}
export function withMountBatch<T>(mount: () => T, detached = false): T {
  const parent = currentBatch;
  const batch = (!detached && parent) || {
    registered: [],
    mounted: [],
    selections: new Set<() => void>(),
  };
  const registrationStart = batch.registered.length;
  currentBatch = batch;
  const start = batch.mounted.length;
  try {
    const result = mount();
    for (let i = registrationStart; i < batch.registered.length; i++)
      batch.mounted.push(batch.registered[i]);
    if (batch !== parent) {
      currentBatch = null;
      for (const update of batch.selections) update();
      runWithInstance(null, () => {
        for (const hook of batch.mounted) hook();
      });
    }
    return result;
  } catch (error) {
    batch.mounted.length = start;
    throw error;
  } finally {
    currentBatch = parent;
    batch.registered.length = registrationStart;
  }
}
export function onMounted(cb: () => void): void {
  if (currentBatch === null) {
    throw new Error(
      "onMounted() can only be called synchronously during setup().",
    );
  }
  const scope: Scope | undefined = getCurrentScope();
  currentBatch.registered.push(() => {
    if (isScopeDisposed(scope)) return;
    if (scope) runWithScope(scope, cb);
    else cb();
  });
}

export function onUnmounted(cb: () => void): void {
  const scope: Scope | undefined = getCurrentScope();
  if (currentBatch === null || scope === undefined) {
    throw new Error(
      "onUnmounted() can only be called synchronously during setup().",
    );
  }
  onDispose(cb, scope);
}

// A watch callback runs after dependency collection. Mounted hooks can invalidate
// its source synchronously, including while another row is still being built.
export function watchStructure<T>(
  read: () => T,
  reconcile: (value: T) => void,
) {
  const scope = getCurrentScope();
  let active = false;
  let pending: { value: T } | undefined;
  watch(
    () => isScopeDisposed(scope) ? undefined : { value: read() },
    (snapshot) => {
      pending = snapshot;
      if (!snapshot || active) return;
      active = true;
      try {
        while (pending && !isScopeDisposed(scope)) {
          const { value } = pending;
          pending = undefined;
          untracked(() => reconcile(value));
        }
      } finally {
        active = false;
        pending = undefined;
      }
    },
    { immediate: true, flush: "sync" },
  );
}
