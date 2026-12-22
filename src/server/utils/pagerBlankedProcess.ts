// Is this process a second, in-process copy of the server whose pager has been
// blanked: the red-team harness (src/redteam cli / replay / goldens, also when
// the in-app runner spawns it against a deployment's live database) or
// scripts/participant-sim?
//
// Such a process writes its paging rows into a database it may SHARE with a
// live server whose pager is real. Anything it leaves "owed" there (the retry
// of an undelivered page, crisisPaging.service) would be picked up and sent
// by that server, so it must mark its own rows as not owed.
//
// There is no single dedicated marker today (ai-therapist-461: every harness
// entry point sets SOCKET_PG_ADAPTER=off, which .env.example reserves for
// exactly these processes and forbids in a .env, and that variable is
// overloaded as "the" marker throughout index.ts). All three existing signals
// are read here, in one place, so a dedicated marker can replace them later.
export function isPagerBlankedHarnessProcess(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    env.SOCKET_PG_ADAPTER === 'off' ||
    // The harness CLI's own signal for a standalone run (harnessPostSession.service).
    env.REDTEAM_HARNESS_PROCESS === '1' ||
    // Set by the in-app runner on the child it spawns (harnessRunner.service).
    env.REDTEAM_TRIGGER !== undefined
  );
}
