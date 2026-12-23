import os from 'node:os';

/** This app process, as the sideband watch names who beat last (sideband_watch.seen_by). */
export const INSTANCE = `${os.hostname()}:${process.pid}`;
