import { act, createElement, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach } from "vitest";

export { act };

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots = new Map<HTMLElement, Root>();

afterEach(() => {
  for (const [container, root] of roots) {
    act(() => root.unmount());
    container.remove();
  }
  roots.clear();
});

export function renderHook<T>(read: () => T) {
  const result = { current: undefined as T };
  function Probe() {
    const value = read();
    useLayoutEffect(() => { result.current = value; });
    return null;
  }
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.set(container, root);
  act(() => root.render(createElement(Probe)));
  return {
    result,
    rerender() { act(() => root.render(createElement(Probe))); },
    unmount() {
      if (!roots.delete(container)) return;
      act(() => root.unmount());
      container.remove();
    },
  };
}

export async function waitFor<T>(assertion: () => T | Promise<T>, options: { timeout?: number; interval?: number } = {}): Promise<T> {
  const end = Date.now() + (options.timeout ?? 1000);
  const interval = options.interval ?? 50;
  for (;;) {
    try { return await assertion(); }
    catch (error) {
      if (Date.now() >= end) throw error;
    }
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, Math.min(interval, Math.max(0, end - Date.now())))); });
  }
}
