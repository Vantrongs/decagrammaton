import type { SafeSelectElement } from "ark-of-atrahasis";
import { onDispose, watchEffect } from "../reactivity.ts";
import { afterOptionChanges } from "./lifecycle.ts";

export function toModelNumber(raw: string): string | number {
  const n = parseFloat(raw);
  return isNaN(n) ? raw : n;
}

export function modelArrayHas(model: unknown, value: string): boolean {
  if (model == null) return false;
  if (!Array.isArray(model)) {
    throw new Error(
      "v-model on a checkbox with a `value` expects an array model.",
    );
  }
  return model.includes(value);
}

export function modelArrayToggle(
  model: unknown,
  value: string,
  checked: boolean,
): Array<unknown> {
  const base = Array.isArray(model) ? model : [];
  if (checked) {
    return base.includes(value) ? base.slice() : [...base, value];
  }
  return base.filter((v) => v !== value);
}

interface Selection {
  apply?: () => void;
}

interface Owner {
  parent?: Owner;
  model?: Selection;
}
const owners = new WeakMap<object, Owner>();

function track(node: object): Owner {
  let owner = owners.get(node);
  if (!owner) {
    owner = {};
    owners.set(node, owner);
  }
  return owner;
}

function selection(owner?: Owner): Selection | undefined {
  while (owner && !owner.model) owner = owner.parent;
  return owner?.model;
}

export function prepareSelect(select: SafeSelectElement) {
  track(select).model = {};
}

function isOptionOrGroup(node: object) {
  return "setLabel" in node && "appendChild" in node;
}

export function moveSelectOwner(node: object, parent: object, previous?: object) {
  const existing = owners.get(node);
  let target = owners.get(parent);
  if (!target) {
    // Preserve the chain when a subtree containing options moves between selects.
    if (!existing && !isOptionOrGroup(node) && !isOptionOrGroup(parent)) return;
    target = track(parent);
  }
  const owner = existing ?? track(node);
  const old = parent !== previous ? selection(owner) : undefined;
  owner.parent = target;
  const next = selection(owner);
  if (old?.apply && old !== next) afterOptionChanges(old.apply);
  if (next?.apply) afterOptionChanges(next.apply);
}

export function releaseSelectOwner(node: object) {
  const owner = owners.get(node);
  if (!owner) return;
  const update = selection(owner)?.apply;
  if (update) afterOptionChanges(update);
  owner.parent = undefined;
  owners.delete(node);
}

export function optionsChanged(node: object) {
  const update = selection(owners.get(node))?.apply;
  if (update) afterOptionChanges(update);
}
export function bindSelect(select: SafeSelectElement, read: () => unknown) {
  const owner = owners.get(select)!.model!;
  let value = "";
  owner.apply = () => {
    if (owner.apply) select.setValue(value);
  };
  onDispose(() => {
    owner.apply = undefined;
  });
  watchEffect(
    () => {
      value = String(read() ?? "");
      owner.apply!();
    },
    { flush: "sync" },
  );
}
