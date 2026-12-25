import React from 'react';
import { useSession } from './SessionProvider';

export function AdminRoute({ children, fallback = null }) {
  const { status, session } = useSession();
  if (status === 'loading') return <div>Loading session...</div>;
  if (status !== 'authenticated') return fallback || <div>Unauthorized (401)</div>;
  const isAdmin = Boolean(session?.is_admin || (Array.isArray(session?.admin_groups) && session.admin_groups.length > 0));
  if (!isAdmin) return fallback || <div>Access denied (403)</div>;
  return children;
}
