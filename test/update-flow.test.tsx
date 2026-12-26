import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { renderHook, act, waitFor } from "./react-dom";

import {
  activateWaitingWorker,
  registerFancyPwa,
  getServiceWorkerSnapshot,
  __resetServiceWorkerState,
} from "../src/service-worker";

/** A tiny EventTarget-backed fake of a ServiceWorkerRegistration. */
class FakeWorker extends EventTarget {
  state = "installing";
  postMessage = vi.fn();
  setState(s: string) {
    this.state = s;
    this.dispatchEvent(new Event("statechange"));
  }
}

class FakeRegistration extends EventTarget {
  installing: FakeWorker | null = null;
  waiting: FakeWorker | null = null;
  update = vi.fn(async () => {});
}

function installFakeSW() {
  const reg = new FakeRegistration();
  const controller = {}; // a truthy controller → installs become "updates" that wait
  const swContainer = new EventTarget() as EventTarget & {
    controller: unknown;
    register: ReturnType<typeof vi.fn>;
  };
  swContainer.controller = controller;
  swContainer.register = vi.fn(async () => reg);
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: swContainer,
  });
  return { reg, swContainer };
}

describe("SW update flow → usePwaUpdate check", () => {
  beforeEach(() => {
    __resetServiceWorkerState();
  });

  it("a newly installed worker (with an existing controller) becomes `waiting`", async () => {
    const { reg } = installFakeSW();

    await act(async () => {
      await registerFancyPwa({ immediate: true });
    });
    expect(getServiceWorkerSnapshot().registered).toBe(true);

    // Simulate an update being found and installing.
    const worker = new FakeWorker();
    reg.installing = worker;
    act(() => {
      reg.dispatchEvent(new Event("updatefound"));
    });
    act(() => {
      worker.setState("installed");
    });

    await waitFor(() => {
      expect(getServiceWorkerSnapshot().waiting).toBe(worker);
    });
  });

  it("usePwaUpdate.check resolves true when a worker is waiting", async () => {
    const { reg } = installFakeSW();
    await act(async () => {
      await registerFancyPwa({ immediate: true });
    });

    // Lazy import so the hook composes the live module state.
    const { usePwaUpdate } = await import("../src/update");
    const { result } = renderHook(() => usePwaUpdate({ enabled: false }));
    expect(result.current.updateAvailable).toBe(false);

    const worker = new FakeWorker();
    reg.installing = worker;
    act(() => {
      reg.dispatchEvent(new Event("updatefound"));
    });
    act(() => {
      worker.setState("installed");
    });

    await waitFor(() => {
      expect(result.current.updateAvailable).toBe(true);
    });
  });
});

describe("reloading when a worker takes control", () => {
  const reload = vi.fn();

  beforeEach(() => {
    __resetServiceWorkerState();
    reload.mockClear();
    vi.stubGlobal("window", Object.create(window, { location: { value: { reload } } }));
  });
  afterEach(() => vi.unstubAllGlobals());

  /** What a browser does when a worker takes the page over. */
  function takeControl(sw: EventTarget & { controller: unknown }, worker: unknown) {
    sw.controller = worker;
    sw.dispatchEvent(new Event("controllerchange"));
  }

  it("does not reload on a first visit, when the first worker claims the page", async () => {
    const { swContainer } = installFakeSW();
    swContainer.controller = null;
    await registerFancyPwa();
    takeControl(swContainer, {});
    expect(reload).not.toHaveBeenCalled();
  });

  it("does not reload when that first claim happens before register() settles", async () => {
    const { reg, swContainer } = installFakeSW();
    swContainer.controller = null;
    swContainer.register = vi.fn(async () => {
      takeControl(swContainer, {});
      return reg;
    });
    await registerFancyPwa();
    expect(reload).not.toHaveBeenCalled();
    // An update later in the same visit is still an update.
    takeControl(swContainer, {});
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("reloads once when a new version replaces the one in control", async () => {
    const { swContainer } = installFakeSW();
    await registerFancyPwa();
    takeControl(swContainer, {});
    takeControl(swContainer, {});
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("reloads once after the person accepts an update found in the first visit", async () => {
    const { reg, swContainer } = installFakeSW();
    swContainer.controller = null;
    await registerFancyPwa();
    takeControl(swContainer, {});
    const worker = new FakeWorker();
    reg.installing = worker;
    reg.dispatchEvent(new Event("updatefound"));
    worker.setState("installed");
    activateWaitingWorker();
    expect(worker.postMessage).toHaveBeenCalledWith({ type: "SKIP_WAITING" });
    expect(reload).not.toHaveBeenCalled();
    takeControl(swContainer, worker);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
