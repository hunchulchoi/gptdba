// React Flow needs ResizeObserver and DOMMatrixReadOnly, which jsdom does not provide.
if (typeof window !== "undefined") {
  class FakeResizeObserver {
    constructor(private readonly cb: ResizeObserverCallback) {}
    observe(target: Element) {
      this.cb([{ target, contentRect: { width: 240, height: 120 } } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver);
    }
    unobserve() {}
    disconnect() {}
  }
  const g = globalThis as Record<string, unknown>;
  g.ResizeObserver ??= FakeResizeObserver;
  const proto = SVGElement.prototype as unknown as Record<string, unknown>;
  proto.getBBox ??= () => ({ x: 0, y: 0, width: 40, height: 12 });
  // user-event creates mouse events whose `view` is null; d3-drag (React Flow node dragging) dereferences it.
  const defineProperty = Object.defineProperty;
  Object.defineProperty = ((target: object, key: PropertyKey, descriptor: PropertyDescriptor) => {
    if (key === "view" && target instanceof UIEvent && descriptor.get) {
      const get = descriptor.get;
      return defineProperty(target, key, { ...descriptor, get: () => get.call(target) ?? window });
    }
    return defineProperty(target, key, descriptor);
  }) as typeof Object.defineProperty;
  g.DOMMatrixReadOnly ??= class {
    m22 = 1;
  };
}
