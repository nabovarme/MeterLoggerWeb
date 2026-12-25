import React from 'react';
import { useSession } from './SessionProvider';

export function ProtectedRoute({ children, fallback = null }) {
  const { status } = useSession();
  if (status === 'loading') return <div>Loading session...</div>;
  if (status !== 'authenticated') return fallback || <div>Unauthorized (401)</div>;
  return children;
}
