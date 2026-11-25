import { createContext, useContext } from 'react';
import type { Me } from '../../api/queries';

/** The signed-in user, for components that depend on permissions. Provided by App once `/api/me` answered. */
export const MeContext = createContext<Me | null>(null);

/** True when the signed-in user may approve, edit, reject and sync. The API checks again on every request. */
export function useCanWrite(): boolean {
  return useContext(MeContext)?.permissions.includes('write') ?? false;
}
