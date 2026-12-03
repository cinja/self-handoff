declare module 'claude-code' {
  interface PluginState {
    // Held by the host for the session, so a reload of the module keeps them
    'session-handoff': {
      // The settings as loaded from the store at session.start
      settings: { offset: number; interval: number; recommendAt: number; forceAt: number; minTokens: number }
      // The tokens a fresh session starts with, estimated once at the first session.start
      freshTokens: number
      // Set by the handoff tool, so no note follows Claude into the session the handoff starts
      isHandoffQueued: boolean
      // The settings pane's last validation error
      paneError: string | null
    }
  }
}
