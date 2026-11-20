declare module 'claude-code' {
  interface PluginState {
    // The tokens a fresh session starts with, held by the host so a reload keeps them
    'session-handoff': { freshTokens: number }
  }
}
