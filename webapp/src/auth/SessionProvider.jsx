import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { apiRequest } from '../api/client';

const SessionContext = createContext({
  status: 'loading',
  session: null,
  refresh: async () => {},
});

export function SessionProvider({ children }) {
  const [state, setState] = useState({ status: 'loading', session: null });

  const refresh = useCallback(async () => {
    try {
      const data = await apiRequest('/api/session', { responseType: 'json' });
      setState({ status: 'authenticated', session: data.session || data });
    } catch (_) {
      setState({ status: 'unauthenticated', session: null });
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  return (
    <SessionContext.Provider value={{ ...state, refresh }}>
      {children}
    </SessionContext.Provider>
  );
}

export const useSession = () => useContext(SessionContext);
