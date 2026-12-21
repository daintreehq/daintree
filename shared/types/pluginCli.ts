/**
 * What the plugin CLI socket answers about one agent's settings (#18547): the
 * user's own presets and the env vars every launch gets. Env vars are named,
 * never valued, because the values are often secrets.
 */
export interface CliAgentSettings {
  agentId: string;
  customPresets: Array<{
    id: string;
    name: string;
    color?: string;
    displayTitle?: string;
    envNames: string[];
  }>;
  globalEnvNames: string[];
}
