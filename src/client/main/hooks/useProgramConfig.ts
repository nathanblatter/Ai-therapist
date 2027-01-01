import { useEffect, useState } from 'react';
import { defaultProgramClientConfig, type ProgramClientConfig } from '../../../shared/programProfiles';

export function useProgramConfig(refreshKey?: unknown): ProgramClientConfig {
  const [config, setConfig] = useState<ProgramClientConfig>(() => defaultProgramClientConfig('therapy', 'research'));

  useEffect(() => {
    let cancelled = false;
    const params = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
    const orgSlug = params?.get('org');
    const url = orgSlug ? `/api/config/program?org=${encodeURIComponent(orgSlug)}` : '/api/config/program';

    fetch(url, { credentials: 'include' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: ProgramClientConfig | null) => {
        if (!cancelled && data && typeof data.programType === 'string') {
          setConfig(data);
        }
      })
      .catch(() => {
        /* keep default */
      });

    return () => {
      cancelled = true;
    };
  }, [refreshKey]);

  return config;
}
