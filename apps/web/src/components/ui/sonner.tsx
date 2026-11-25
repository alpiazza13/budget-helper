// shadcn/ui's toast is Sonner (ADR-0021). One <Toaster /> at the app root; call `toast(...)` anywhere.
import type { ComponentProps } from 'react';
import { Toaster as Sonner } from 'sonner';

function Toaster(props: ComponentProps<typeof Sonner>) {
  return <Sonner position="bottom-right" richColors closeButton {...props} />;
}

export { Toaster };
