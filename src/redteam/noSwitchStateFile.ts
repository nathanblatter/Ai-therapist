// No last-known-good file for the safety switches, in ANY harness process.
//
// The app's switch reader (server/utils/safetySwitches.ts) saves every read
// to a file and restores it at a start during a database outage. On a
// deployment that file is on a volume shared by the app containers
// (SAFETY_SWITCH_STATE_FILE in both compose files), and a harness process
// started inside the container (the in-app runner's child: cli.ts, replay.ts)
// inherits that variable and the live server's DATABASE_URL, so it would
// write the live server's file; a run with --switches would save "X is ON".
// Neither may happen: the file is off here, so the process writes none and
// restores none.
//
// A side-effect module on purpose: every harness entry point that loads the
// app imports it FIRST (after dotenv), so the variable is set before any
// server module is evaluated, and all of them do it the same way
// (harnessSwitches.test.ts checks each one). It imports nothing.
process.env.SAFETY_SWITCH_STATE_FILE = 'off';

export const SWITCH_STATE_FILE_OFF = true;
