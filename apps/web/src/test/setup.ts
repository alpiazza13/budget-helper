// Runs before every web test file (vitest.config.ts): DOM matchers, the fake API, and the browser APIs jsdom lacks.
import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { toast } from 'sonner';
import { afterAll, afterEach, beforeAll } from 'vitest';
import { server } from './server';

// Radix Select and Dialog, and the email box's resize bar, use these; jsdom doesn't implement them (the DOM types say
// they always exist).
const elementStubs = {
  hasPointerCapture: () => false,
  setPointerCapture: () => undefined,
  releasePointerCapture: () => undefined,
  scrollIntoView: () => undefined,
};
for (const [name, value] of Object.entries(elementStubs)) {
  if (!(name in Element.prototype)) Object.defineProperty(Element.prototype, name, { value, configurable: true });
}
if (!('ResizeObserver' in globalThis)) {
  class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  Object.defineProperty(globalThis, 'ResizeObserver', { value: ResizeObserverStub, configurable: true });
}

// A request with no handler is a test bug: fail loudly instead of reaching the network.
beforeAll(() => {
  server.listen({ onUnhandledFrame: 'error' });
});
afterEach(() => {
  cleanup();
  // Sonner keeps toasts in a module-level store: without this, one test's toasts reappear in the next.
  toast.dismiss();
  server.resetHandlers();
  // The email box remembers its height in localStorage: start every test from the default.
  localStorage.clear();
});
afterAll(() => {
  server.close();
});
