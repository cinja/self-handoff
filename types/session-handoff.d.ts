declare module 'claude-code' {
  interface PluginState {
    // Held by the host for the session, so a reload of the module keeps them; a clear starts empty
    'session-handoff': {
      // The tokens a fresh session starts with, estimated at session start and after a clear; lasts with the transcript
      freshTokens: number
      // Set by the handoff tool, so no note follows Claude into the session the handoff starts
      isHandoffQueued: boolean
      // Set once an auto-compaction was skipped for a handoff, so the next one runs; a compaction that
      // runs clears it
      isCompactSkipped: boolean
    }
  }
}
