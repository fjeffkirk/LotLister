'use client';

import { createContext, useCallback, useContext, useEffect, useState, ReactNode } from 'react';

interface UserContextType {
  /** eBay username of the signed-in user, or null when signed out. */
  username: string | null;
  isLoading: boolean;
  signOut: () => Promise<void>;
}

const UserContext = createContext<UserContextType | undefined>(undefined);

export function UserProvider({
  children,
  initialUsername,
}: {
  children: ReactNode;
  initialUsername?: string | null;
}) {
  const hasInitial = initialUsername !== undefined;
  const [username, setUsername] = useState<string | null>(hasInitial ? initialUsername : null);
  const [isLoading, setIsLoading] = useState(!hasInitial);

  useEffect(() => {
    if (hasInitial) return;
    fetch('/api/auth/me')
      .then((res) => res.json())
      .then((data) => {
        if (data.success) setUsername(data.data.username);
      })
      .catch(() => setUsername(null))
      .finally(() => setIsLoading(false));
  }, [hasInitial]);

  const signOut = useCallback(async () => {
    await fetch('/api/auth/logout', { method: 'POST' }).catch(() => undefined);
    setUsername(null);
    window.location.href = '/';
  }, []);

  return (
    <UserContext.Provider value={{ username, isLoading, signOut }}>
      {children}
    </UserContext.Provider>
  );
}

export function useUser() {
  const context = useContext(UserContext);
  if (context === undefined) {
    throw new Error('useUser must be used within a UserProvider');
  }
  return context;
}
